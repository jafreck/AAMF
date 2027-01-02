#[path = "shared/acp.rs"]
mod acp;

use anyhow::{Context, Result, bail, ensure};
use cadre::{Policy, Session};
use raa::{
    agents,
    config::{Runtime, Spec},
    workspace::Git,
};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::BufRead,
    path::Path,
    sync::{Arc, Mutex},
};

fn writable(root: &Path) -> Result<bool> {
    let path = root.join("probe");
    match fs::File::create_new(&path) {
        Ok(file) => {
            drop(file);
            fs::remove_file(path)?;
            Ok(true)
        }
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::PermissionDenied
                    | std::io::ErrorKind::ReadOnlyFilesystem
                    | std::io::ErrorKind::NotFound
                    | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(false)
        }
        Err(e) => Err(e.into()),
    }
}

fn peer(prompt: &str, input: &mut dyn BufRead) -> Result<Option<String>> {
    let assignment = prompt
        .split_once("## Assignment\n")
        .and_then(|(_, s)| s.lines().next())
        .context("Missing assignment")?;
    let assignment: Value = serde_json::from_str(assignment)?;
    let worker = assignment["role"] == "worker";
    let inputs = env::var("CADRE_INPUTS")?;
    ensure!(
        writable(Path::new("."))? == worker,
        "wrong checkout permission"
    );
    for path in [
        Path::new(".git").to_owned(),
        Path::new(&inputs).join("source"),
        env::var("RAA_ACP_PROBE")?.into(),
    ] {
        ensure!(!writable(&path)?, "writable protected path");
    }
    for kind in ["read", "edit", "execute", "delegate"] {
        let allow = kind == "read" || (worker && kind != "delegate");
        acp::send(
            json!({"jsonrpc":"2.0","id":kind,"method":"session/request_permission","params":{
            "sessionId":"fixture","toolCall":{"kind":kind},"options":[
            {"kind":"allow_once","optionId":"allow"},{"kind":"reject_once","optionId":"deny"}]}}),
        )?;
        let mut line = String::new();
        input.read_line(&mut line)?;
        let reply: Value = serde_json::from_str(&line)?;
        ensure!(
            reply["result"]["outcome"]["optionId"] == if allow { "allow" } else { "deny" },
            "wrong grant"
        );
    }
    let file = prompt
        .lines()
        .find_map(|line| line.strip_prefix("Read the full section from $CADRE_INPUTS/"))
        .context("missing attachment")?;
    ensure!(
        fs::metadata(Path::new(&inputs).join(file))?.len() > 65536,
        "incomplete attachment"
    );
    match assignment["job"].as_str() {
        Some("plan") => return Ok(None),
        Some("task") => {
            fs::write("result", "ok")?;
            if !prompt
                .lines()
                .any(|s| s == "## Response Correction Required")
            {
                return Ok(Some("not JSON".into()));
            }
        }
        Some("review") => {}
        _ => bail!("Unexpected job"),
    }
    Ok(Some(
        json!({"status":"pass","summary":"verified"}).to_string(),
    ))
}

fn main() -> Result<()> {
    if env::var_os("RAA_ACP_PROBE").is_some() {
        return acp::serve(peer);
    }
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(exercise())
}

async fn exercise() -> Result<()> {
    let root = tempfile::tempdir_in(env::current_dir()?)?;
    let base = root.path();
    let mut spec = Spec::parse(
        json!({"name":"acp","source":{"path":"original","languages":["rust"]},
        "target":{"path":"repo","language":"javascript"},
        "agents":{"runtime":"copilot","cliCommand":env::current_exe()?,"timeoutMs":10000,"concurrency":1,
            "env":{"RAA_ACP_PROBE":base}}}),
        base,
    )?;
    let work = base.join("work");
    let source = base.join("snapshot");
    let lore = base.join("lore.db");
    for dir in [&source, &work, &spec.source.path, &spec.state_dir] {
        fs::create_dir(dir)?;
    }
    fs::write(&lore, [])?;
    let revision = Git::open(&spec, "acp")?.initial()?;
    let mut policy = Policy {
        root: work,
        writable: true,
        network: true,
        ..Default::default()
    };
    policy.inputs.insert("source".into(), source);
    policy.inputs.insert("lore".into(), lore);
    agents::configure(&spec, &mut policy)?;
    let session = Session::builder()
        .policy(policy)
        .repository(spec.target.path.clone())
        .open()
        .await?;
    let lease = Arc::new(
        session
            .workspace()
            .private_checkout(&revision, true)
            .await?,
    );
    for (runtime, job, calls) in [
        (Runtime::Antigravity, "review", 1),
        (Runtime::Deepseek, "plan", 2),
        (Runtime::ClaudeCode, "review", 1),
        (Runtime::Copilot, "task", 2),
    ] {
        spec.agents.runtime = runtime;
        let records = Arc::new(Mutex::new(Vec::new()));
        let recorder = records.clone();
        let receipt = agents::run(
            &spec,
            job,
            1,
            json!({"diagnostics":"x".repeat(65537)}),
            move |receipt| {
                recorder.lock().unwrap().push(receipt);
                Ok(())
            },
            |call| {
                let checkout = lease.clone();
                let session = &session;
                async move {
                    Ok(session
                        .run_slot(move |ctx| {
                            let call = call.clone();
                            let lease = checkout.clone();
                            async move {
                                call.dispatch(&ctx, &lease)
                                    .await
                                    .map_err(|e| cadre::Error::Callback(e.to_string()))
                            }
                        })
                        .await?)
                }
            },
        )
        .await?;
        assert_eq!(
            receipt.diagnostics.as_deref(),
            (job == "plan").then_some("RATE_LIMITED"),
            "{receipt:?}"
        );
        assert_eq!(
            session.use_lease(&lease).status().await?.clean,
            job != "task"
        );
        let rows = records.lock().unwrap();
        assert_eq!(rows.len(), calls);
        assert_eq!(rows.last().unwrap().usage, receipt.usage);
        assert_eq!(
            receipt.usage["input"],
            if job == "plan" { 18 } else { calls * 10 }
        );
        assert_eq!(receipt.usage["output"], calls * 2);
        assert_eq!(receipt.model, "fixture");
        assert!(!spec.state_dir.join("assignment-0/bundle").exists());
        if job == "task" {
            assert_ne!(rows[0].prompt_hash, rows[1].prompt_hash);
        }
    }
    session.use_lease(&lease).release().await?;
    session.close().await?;
    root.close()?;
    Ok(())
}
