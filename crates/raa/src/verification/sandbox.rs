use super::{Adapter, Variables};
use crate::config::{OracleConfinement, OracleNetwork, OracleService, Spec};
use anyhow::{Context as _, Result, ensure};
use cadre::{Context, Info, Launch, Policy, Service, Status};
use serde_json::{Value, json};
use std::{
    fs,
    io::SeekFrom,
    path::{Path, PathBuf},
    time::Instant,
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use uuid::Uuid;

#[cfg(target_os = "macos")]
pub(super) const SHELL: &str = "/bin/sh";
#[cfg(not(any(target_os = "macos", windows)))]
pub(super) const SHELL: &str = "/usr/bin/sh";
const MAX_TIMEOUT: u32 = 3_600_000;
const MARKER: &str = "\n... [truncated] ...\n";

fn cache(spec: &Spec) -> PathBuf {
    spec.state_dir.join("sandbox/shared-cache")
}

pub(super) fn directory(spec: &Spec) -> PathBuf {
    spec.state_dir.join("oracle-logs")
}

pub fn validate(spec: &Spec) -> Result<()> {
    ensure!(
        spec.checks.timeout_ms <= MAX_TIMEOUT,
        "Cadre checks cannot exceed one hour"
    );
    if let Some(oracle) = &spec.target.oracle {
        ensure!(
            oracle.timeout_ms.is_none_or(|ms| ms <= MAX_TIMEOUT),
            "Cadre oracle deadline cannot exceed one hour"
        );
        ensure!(
            oracle.confinement == OracleConfinement::Confined,
            "Cadre does not support unconfined oracle execution"
        );
        let services = oracle.services.as_deref().unwrap_or_default();
        ensure!(
            services.len() <= 3,
            "Cadre supports at most three services per invocation"
        );
        ensure!(
            oracle.network != Some(OracleNetwork::Loopback) || !services.is_empty(),
            "Cadre cannot grant loopback-only TCP; use private Cadre Unix-socket services"
        );
        ensure!(
            services
                .iter()
                .all(|service| service.ready_timeout_ms.is_none()),
            "Cadre services share the oracle deadline and do not support readyTimeoutMs"
        );
        ensure!(
            !cfg!(target_os = "macos") || oracle.network != Some(OracleNetwork::UnixSocket),
            "Cadre on macOS only grants Unix sockets for registered services"
        );
    }

    Ok(())
}

pub(crate) fn toolchains(spec: &Spec) -> Result<Vec<PathBuf>> {
    let configured = if let Some(path) = std::env::var_os("RAA_TOOLCHAINS") {
        std::env::split_paths(&path).collect::<Vec<_>>()
    } else {
        crate::languages::target(spec)?
            .default_toolchain()?
            .into_iter()
            .collect()
    };
    let mut roots = Vec::new();
    for root in configured {
        ensure!(
            root.is_absolute(),
            "RAA_TOOLCHAINS entries must be absolute dedicated toolchain roots"
        );
        let root = root.canonicalize()?;
        ensure!(
            root.join("bin").is_dir()
                && [&spec.source.path, &spec.target.path, &spec.state_dir]
                    .iter()
                    .all(|dir| !dir.starts_with(&root) && !root.starts_with(dir)),
            "RAA_TOOLCHAINS requires separate roots containing bin/"
        );
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    Ok(roots)
}

pub fn configure(spec: &Spec, policy: &mut Policy) -> Result<()> {
    validate(spec)?;
    let logs = directory(spec);
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(&logs)?;
    ensure!(
        logs.symlink_metadata()?.is_dir() && logs.canonicalize()? == logs,
        "invalid verification log directory"
    );
    policy.command_directory = Some(logs);
    let adapter = crate::languages::target(spec)?;
    for (index, root) in toolchains(spec)?.into_iter().enumerate() {
        ensure!(
            policy
                .toolchains
                .insert(format!("raa{index}"), root)
                .is_none(),
            "duplicate toolchain grant"
        );
    }
    if !adapter.shared_cache.is_empty() && cache(spec).try_exists()? {
        let root = cache(spec);
        ensure!(
            root.symlink_metadata()?.is_dir() && root.canonicalize()? == root,
            "invalid shared cache"
        );
        ensure!(
            policy.inputs.insert("cache".into(), root).is_none(),
            "duplicate cache grant"
        );
    }
    if let Some(home) = adapter.host_toolchain()? {
        ensure!(
            policy.toolchains.insert("jdk".into(), home).is_none(),
            "duplicate JDK grant"
        );
    }
    if let Some(oracle) = &spec.target.oracle {
        for (index, path) in oracle.readable_paths.iter().flatten().enumerate() {
            let path = path.canonicalize()?;
            ensure!(
                !path.starts_with(&spec.state_dir) && !spec.state_dir.starts_with(&path),
                "oracle readable path overlaps state"
            );
            ensure!(
                policy
                    .inputs
                    .insert(format!("oracle{index}"), path)
                    .is_none(),
                "duplicate oracle input"
            );
        }
        for service in oracle.services.iter().flatten() {
            let mut shell = shell()?;
            let mut script = String::new();
            variable(&mut script, "RAA_TARGET_PATH", Some("CADRE_WORK"), "");
            invoke(&mut script, &service.command);
            shell.args.push(script);
            let launch = Service {
                program: shell.program,
                args: shell.args,
            };
            ensure!(
                policy
                    .services
                    .insert(service.name.clone(), launch)
                    .is_none(),
                "duplicate oracle service"
            );
        }
    }
    Ok(())
}

fn selected(service: &OracleService, filter: Option<&str>) -> bool {
    let Some(filter) = filter.map(str::trim).filter(|value| !value.is_empty()) else {
        return true;
    };
    service.match_filters.as_ref().is_none_or(|patterns| {
        patterns.iter().any(|pattern| {
            pattern
                .strip_suffix('*')
                .map_or(pattern == filter, |prefix| filter.starts_with(prefix))
        })
    })
}

pub(super) fn quote(value: &str) -> String {
    if cfg!(windows) {
        format!("'{}'", value.replace('\'', "''"))
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

#[cfg(windows)]
pub(super) fn shell() -> Result<Launch> {
    let system = PathBuf::from(std::env::var_os("SYSTEMROOT").context("missing SystemRoot")?)
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    Ok(Launch::new(
        system.to_str().context("invalid PowerShell path")?,
        ["-NoLogo", "-NonInteractive", "-NoProfile", "-Command"],
    ))
}

#[cfg(not(windows))]
fn shell() -> Result<Launch> {
    Ok(Launch::new(SHELL, ["-c"]))
}

fn variable(script: &mut String, key: &str, root: Option<&str>, value: &str) {
    let literal = quote(value);
    if cfg!(windows) {
        let expression = match root {
            Some(base) if value.is_empty() => format!("$env:{base}"),
            Some(base) => format!("([IO.Path]::Combine($env:{base},{literal}))"),
            None => literal,
        };
        script.push_str(&format!("$env:{key}={expression}\n"));
    } else {
        let expression = match root {
            Some(base) if value.is_empty() => format!("\"${base}\""),
            Some(base) => format!("\"${base}\"/{literal}"),
            None => literal,
        };
        script.push_str(&format!("export {key}={expression}\n"));
    }
}

fn invoke(script: &mut String, command: &str) {
    if cfg!(windows) {
        script.push_str(&format!(
            "& $env:COMSPEC /d /s /c {}\nexit $LASTEXITCODE",
            quote(command)
        ));
    } else {
        script.push_str(command);
    }
}

fn scratch_dir(script: &mut String, key: &str, dir: &str) {
    variable(script, key, Some("TMPDIR"), dir);
    if cfg!(windows) {
        script.push_str(&format!(
            "[void][IO.Directory]::CreateDirectory($env:{key})\n"
        ));
    } else {
        script.push_str(&format!("mkdir \"${key}\" || exit 1\n"));
    }
}

pub(super) fn launch(
    spec: &Spec,
    adapter: &Adapter,
    command: &str,
    vars: Option<&Variables<'_>>,
    oracle: bool,
    filter: Option<&str>,
) -> Result<Launch> {
    let mut launch = shell()?;
    launch.writable = Some(true);
    launch.network = Some(false);
    launch.timeout_ms = Some(spec.checks.timeout_ms);
    launch.toolchains = (0..toolchains(spec)?.len())
        .map(|index| format!("raa{index}"))
        .collect();
    let mut script = String::new();
    if cfg!(windows) {
        script.push_str("$ErrorActionPreference='Stop'\n");
    }
    variable(&mut script, "CI", None, "1");
    variable(&mut script, "RAA_TARGET_PATH", Some("CADRE_WORK"), "");
    if adapter.host_toolchain()?.is_some() {
        launch.toolchains.push("jdk".into());
        variable(&mut script, "JAVA_HOME", Some("CADRE_TOOLS"), "jdk");
    }
    for dir in &adapter.local_bins {
        if cfg!(windows) {
            script.push_str(&format!(
                "$env:PATH=[IO.Path]::Combine($env:CADRE_WORK,{})+';'+$env:PATH\n",
                quote(dir)
            ));
        } else {
            script.push_str(&format!(
                "export PATH=\"$CADRE_WORK\"/{}:\"$PATH\"\n",
                quote(dir)
            ));
        }
    }
    for (key, dir) in &adapter.cache {
        variable(&mut script, key, Some("TMPDIR"), dir);
    }
    if !adapter.shared_cache.is_empty() && cache(spec).try_exists()? {
        launch.inputs.push("cache".into());
        script.push_str(if cfg!(windows) {
            "Copy-Item -LiteralPath \"$env:CADRE_INPUTS/cache\" -Destination \"$env:TMPDIR/shared\" -Recurse\n"
        } else {"cp -R \"$CADRE_INPUTS/cache\" \"$TMPDIR/shared\" || exit 1\n"});
        for (key, dir) in &adapter.shared_cache {
            variable(&mut script, key, Some("TMPDIR"), &format!("shared/{dir}"));
        }
    }
    for (key, value) in &adapter.offline {
        variable(&mut script, key, None, value);
    }
    if let Some(vars) = vars {
        launch.inputs.push("source".into());
        variable(
            &mut script,
            "RAA_SOURCE_PATH",
            Some("CADRE_INPUTS"),
            "source",
        );
        variable(&mut script, "RAA_SCOPE", None, vars.scope);
        if let Some(unit) = vars.unit {
            variable(&mut script, "RAA_UNIT_ID", None, &unit.id);
            variable(&mut script, "RAA_UNIT_PATH", None, &unit.root);
            variable(&mut script, "RAA_UNIT_PACKAGE", None, vars.package);
        }
    }
    if oracle {
        let config = spec
            .target
            .oracle
            .as_ref()
            .context("missing oracle configuration")?;
        launch.timeout_ms = config.timeout_ms.or(launch.timeout_ms);
        scratch_dir(&mut script, "RAA_ORACLE_LOG_DIR", "oracle-logs");
        if let Some(filter) = filter {
            ensure!(
                (1..=128).contains(&filter.len())
                    && filter
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"_.:/-".contains(&c)),
                "invalid oracle filter"
            );
            variable(&mut script, "RAA_ORACLE_FILTER", None, filter);
        }
        if config.network == Some(OracleNetwork::UnixSocket) {
            scratch_dir(&mut script, "RAA_ORACLE_SOCKET_DIR", "sockets");
        }
        for (index, _) in config.readable_paths.iter().flatten().enumerate() {
            launch.inputs.push(format!("oracle{index}"));
            variable(
                &mut script,
                &format!("RAA_ORACLE_INPUT_{index}"),
                Some("CADRE_INPUTS"),
                &format!("oracle{index}"),
            );
        }
        for service in config
            .services
            .iter()
            .flatten()
            .filter(|service| selected(service, filter))
        {
            launch.services.push(service.name.clone());
        }
        if !launch.services.is_empty() {
            launch.writable = Some(false);
            launch.scratch = true;
        }
    }
    invoke(&mut script, command);
    launch.args.push(script);
    Ok(launch)
}

pub(super) fn trim(text: &str, limit: usize) -> String {
    let text = text.trim();
    if text.is_empty() {
        return "Exit 0".into();
    }
    if text.len() <= limit {
        return text.into();
    }
    let budget = limit.saturating_sub(MARKER.len());
    let head = text.floor_char_boundary(budget / 2);
    let tail = text.ceil_char_boundary(text.len() - budget.div_ceil(2));
    format!("{}{MARKER}{}", &text[..head], &text[tail..])
}

async fn stream(path: &Path, preview: &[u8], truncated: bool, limit: usize) -> Result<String> {
    if !truncated {
        return Ok(String::from_utf8_lossy(preview).into_owned());
    }
    let mut file = tokio::fs::File::open(path).await?;
    let bytes = i64::try_from(limit)?;
    file.seek(SeekFrom::End(-bytes)).await?;
    let mut tail = vec![0; limit];
    file.read_exact(&mut tail).await?;
    Ok(format!(
        "{}{MARKER}{}",
        String::from_utf8_lossy(preview),
        String::from_utf8_lossy(&tail)
    ))
}

pub(super) async fn execute(
    context: &Context,
    lease: &Info,
    spec: &Spec,
    mut launch: Launch,
    name: &str,
    severity: &str,
) -> Result<Value> {
    let id = Uuid::new_v4().to_string();
    launch.log = Some(id.clone());
    let started = Instant::now();
    let execution = context.use_lease(lease).exec(launch).await?;
    let elapsed = started.elapsed().as_millis();
    let report = execution.report;
    ensure!(report.status != Status::Cancelled, "verification cancelled");
    if report.log.is_none() {
        if let Some(code) = report.service_error {
            anyhow::bail!(
                "{code}: Cadre services must listen on CADRE_SERVICE_<name> and emit READY; host TCP forwarding and JSON readiness are unsupported"
            );
        }
        if report.status == Status::TimedOut {
            return Ok(json!({"name":name,"severity":severity,"passed":false,
                "exitCode":null,"durationMs":elapsed,"output":"Timed out before launch"}));
        }
    }
    ensure!(
        report
            .log
            .as_ref()
            .is_some_and(|log| log.complete && log.id == id),
        "incomplete Cadre {name} recording: {:?}",
        report.diagnostic
    );
    let log = directory(spec).join(format!("{id}.command"));
    let passed = report.status == Status::Completed
        && report.exit_code == Some(0)
        && report.service_error.is_none()
        && report.diagnostic.is_none();
    let keep = name == "oracle" && !passed;
    let limit = if keep { 4096 } else { 32768 };
    let stdout = stream(
        &log.join("stdout"),
        &execution.stdout,
        report.stdout_truncated,
        limit,
    )
    .await?;
    let stderr = stream(
        &log.join("stderr"),
        &execution.stderr,
        report.stderr_truncated,
        limit,
    )
    .await?;
    let prefix = match (report.status, report.exit_code) {
        (Status::TimedOut, _) => "Timed out".into(),
        (_, Some(exit)) if !passed => format!("Exit {exit}"),
        (_, None) => "Command did not return an exit code".into(),
        _ => String::new(),
    };
    let mut output = trim(
        &[
            prefix.as_str(),
            report.service_error.unwrap_or_default(),
            report.diagnostic.as_deref().unwrap_or_default(),
            stderr.trim(),
            stdout.trim(),
        ]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n"),
        limit,
    );
    let mut result = json!({"name":name,"severity":severity,"passed":passed,"exitCode":report.exit_code,"durationMs":elapsed});
    if keep {
        output.push_str(&format!("\nFull logs: {}", log.display()));
        result["logDir"] = json!(log);
    } else {
        tokio::fs::remove_dir_all(log).await?;
    }
    result["output"] = json!(output);
    Ok(result)
}
