use super::{Candidate, release, sandbox};
use crate::{
    config::{FormatCommand, Spec},
    domain::valid_path,
    languages::{self, Adapter},
};
use anyhow::{Context as _, Result, bail, ensure};
use cadre::{Context, Info, Launch, Status};
use std::{collections::BTreeSet, path::Path};
use uuid::Uuid;

fn file_command(file: &str, evidence: Option<&str>) -> Result<Launch> {
    ensure!(valid_path(file), "invalid writeback path: {file}");
    let path = Path::new(file);
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .context("invalid filename")?;
    #[cfg(not(windows))]
    let mut launch = {
        let script = if evidence.is_some() {
            r#"[ -f "$1" ] && [ ! -L "$1" ] && cat "$CADRE_EVIDENCE/$2/stdout" > "$1""#
        } else {
            r#"[ -f "$1" ] && [ ! -L "$1" ] && cat "$1""#
        };
        let mut launch = Launch::new(sandbox::SHELL, ["-c", script, "raa", &format!("./{name}")]);
        if let Some(id) = evidence {
            launch.args.push(id.into());
        }
        launch
    };
    #[cfg(windows)]
    let mut launch = {
        let mut launch = sandbox::shell()?;
        let mut script = format!(
            r#"$ErrorActionPreference='Stop'
$path=[IO.Path]::Combine($env:CADRE_WORK,{})
if (![IO.File]::Exists($path) -or ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint)) {{ exit 1 }}
"#,
            sandbox::quote(name)
        );
        if let Some(id) = evidence {
            script.push_str(&format!(r#"[IO.File]::Copy([IO.Path]::Combine($env:CADRE_EVIDENCE,{},'stdout'),$path,$true)"#,sandbox::quote(id)));
        } else {
            script.push_str("$file=[IO.File]::OpenRead($path)\ntry { $file.CopyTo([Console]::OpenStandardOutput()) } finally { $file.Dispose() }");
        }
        launch.args.push(script);
        launch
    };
    launch.evidence.extend(evidence.map(str::to_owned));
    launch.directory = path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .map(Path::to_owned);
    launch.writable = Some(evidence.is_some());
    launch.network = Some(false);
    Ok(launch)
}

async fn writeback(
    ctx: &Context,
    work: &Info,
    lease: &Info,
    spec: &Spec,
    file: &str,
) -> Result<()> {
    let id = Uuid::new_v4().to_string();
    let mut read = file_command(file, None)?;
    read.log = Some(id.clone());
    let result = ctx.use_lease(work).exec(read).await?;
    ensure!(
        result.report.status == Status::Completed
            && result.report.exit_code == Some(0)
            && result
                .report
                .log
                .is_some_and(|log| log.id == id && log.complete),
        "cannot read formatted regular file: {file}"
    );
    let copy = file_command(file, Some(&id))?;
    let result = ctx.use_lease(lease).exec(copy).await;
    let cleanup =
        tokio::fs::remove_dir_all(sandbox::directory(spec).join(format!("{id}.command"))).await;
    let result = result?;
    cleanup?;
    ensure!(
        result.report.status == Status::Completed && result.report.exit_code == Some(0),
        "cannot write formatted regular file: {file}"
    );
    Ok(())
}

async fn apply(
    ctx: &Context,
    lease: &Info,
    spec: &Spec,
    adapter: &Adapter,
    allowed: BTreeSet<&str>,
    command: &str,
    name: &str,
) -> Result<()> {
    if allowed.is_empty() {
        return Ok(());
    }
    let candidate = Candidate::capture(ctx, lease, spec, adapter).await?;
    let work = ctx
        .workspace()
        .private_checkout(&candidate.revision, true)
        .await?;
    let result = async {
        let launch = sandbox::launch(spec, adapter, command, None, false, None)?;
        let check = sandbox::execute(ctx, &work, spec, launch, name, "hard").await?;
        if check["passed"] != true {
            bail!("{name} failed: {}", check["output"]);
        }
        let tree = ctx
            .use_lease(&work)
            .stage(&work.head)
            .await?
            .staged_tree
            .context("missing formatted tree")?;
        let changed =
            tokio::task::spawn_blocking(move || candidate.git.changed(&candidate.revision, &tree))
                .await??;
        for path in changed {
            if allowed.contains(path.as_str()) {
                writeback(ctx, &work, lease, spec, &path).await?;
            }
        }
        Ok(())
    }
    .await;
    release(ctx, &work, result).await
}

pub async fn format(ctx: &Context, lease: &Info, spec: &Spec, changed: &[String]) -> Result<()> {
    let adapter = languages::target(spec)?;
    let fix = match &adapter.commands.format {
        Some(FormatCommand::Command { fix, .. })
            if spec.checks.auto_format && !changed.is_empty() =>
        {
            fix.as_deref()
        }
        _ => None,
    };
    if fix.is_none() && adapter.reconcile.is_none() {
        return Ok(());
    }
    let candidate = Candidate::capture(ctx, lease, spec, &adapter).await?;
    if let Some(command) = fix {
        let paths: BTreeSet<_> = changed.iter().map(String::as_str).collect();
        let allowed = candidate
            .files
            .iter()
            .map(String::as_str)
            .filter(|file| paths.contains(".") || paths.contains(*file))
            .collect();
        apply(ctx, lease, spec, &adapter, allowed, command, "format").await?;
    }
    if let Some(reconcile) = adapter.reconcile {
        let mut allowed = BTreeSet::new();
        let mut commands = Vec::new();
        for file in &candidate.files {
            if let Some(command) = reconcile(file)? {
                allowed.insert(file.as_str());
                commands.push(command);
            }
        }
        apply(
            ctx,
            lease,
            spec,
            &adapter,
            allowed,
            &commands.join(if cfg!(windows) { " & " } else { "\n" }),
            "reconcile",
        )
        .await?;
    }
    Ok(())
}
