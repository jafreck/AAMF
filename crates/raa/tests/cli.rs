use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::Write,
    path::Path,
    process::{Command, Output, Stdio},
};
use tempfile::TempDir;

fn cli(root: &Path) -> Command {
    let binary = env::var_os("RAA_ARCHIVE_BIN").unwrap_or_else(|| env!("CARGO_BIN_EXE_raa").into());
    let mut command = Command::new(binary);
    command.current_dir(root);
    command
}

fn success(root: &Path, args: &[&str]) -> Result<Output> {
    let out = cli(root).args(args).output()?;
    ensure!(
        out.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    Ok(out)
}

fn run(root: &Path, args: &[&str]) -> Result<Value> {
    let out = success(root, args)?;
    ensure!(
        out.stderr.is_empty(),
        "{args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    Ok(serde_json::from_slice(&out.stdout)?)
}

fn failure(root: &Path, args: &[&str]) -> Result<Value> {
    let out = cli(root).args(args).output()?;
    assert_eq!(out.status.code(), Some(1), "{args:?}");
    assert!(out.stdout.is_empty(), "{args:?}");
    let error: Value = serde_json::from_slice(&out.stderr)?;
    assert!(error["error"].is_string());
    Ok(error)
}

fn fixture() -> Result<TempDir> {
    let root = tempfile::tempdir_in(env::current_dir()?)?;
    fs::create_dir(root.path().join("source"))?;
    fs::write(
        root.path().join("source/src.ts"),
        "export const value = 42;\n",
    )?;
    fs::write(
        root.path().join("source/package.json"),
        r#"{"name":"cli","version":"1"}"#,
    )?;
    let python = if cfg!(windows) { "python" } else { "python3" };
    let scip = "EngKBnNyYy50cxIwCgMADRISJ3NjaXAtdHlwZXNjcmlwdCBucG0gY2xpIDEgc3JjLnRzL3ZhbHVlLhgBGjAKJ3NjaXAtdHlwZXNjcmlwdCBucG0gY2xpIDEgc3JjLnRzL3ZhbHVlLjIFdmFsdWUiCnR5cGVzY3JpcHQ=";
    let config = json!({
        "name":"cli", "stateDir":"state",
        "source":{"path":"source","languages":["typescript"],"indexing":{"indexers":{
            "typescript":{"command":python,"args":["-c","import base64,pathlib,sys; pathlib.Path(sys.argv[1]).write_bytes(base64.b64decode(sys.argv[2]))","{output}",scip]}
        }}},
        "target":{"path":"target","language":"rust","commands":{
            "build":false, "test":false, "lint":false, "format":false
        }},
        "agents":{"cliCommand":python}
    });
    fs::write(
        root.path().join("migration.config.json"),
        serde_json::to_vec(&config)?,
    )?;
    Ok(root)
}

#[test]
fn rejects_invalid_arguments_before_starting_dashboard_or_creating_state() -> Result<()> {
    let root = fixture()?;
    let version = success(root.path(), &["--version"])?;
    assert_eq!(
        String::from_utf8(version.stdout)?.trim(),
        env!("CARGO_PKG_VERSION")
    );
    let unknown = cli(root.path()).arg("status").output()?;
    assert_eq!(unknown.status.code(), Some(1));
    assert!(unknown.stdout.is_empty());
    assert!(!unknown.stderr.is_empty());
    for args in [
        &["run", "--ui", "--until", "unit:"][..],
        &["resume", "--ui", "--until", "unit:../bad"],
        &["retry", "task:test", "--ui-port", "65536"],
        &["guidance", "add", "text", "--unit", "a", "--task", "b"],
        &["guidance", "disable", "0"],
        &["inspect", "attempt"],
        &["inspect", "units", "1"],
        &["inspect", "overview"],
        &["export", "head"],
        &["export", "--ref", "out", "--tag", "v1"],
        &["export", "--ref", "refs/heads/"],
        &["export", "--tag", "refs/heads/main"],
    ] {
        failure(root.path(), args)?;
    }
    fs::write(root.path().join("invalid.json"), "{}")?;
    let error = failure(root.path(), &["inspect", "-c", "invalid.json", "--json"])?;
    assert_eq!(error["code"], "INVALID_CONFIGURATION");
    assert!(error["issues"][0]["path"].is_array());
    assert!(error["issues"][0]["message"].is_string());
    assert!(!root.path().join("state").exists());
    Ok(())
}

#[test]
fn dry_run_and_snapshot_are_read_only_even_with_attached_ui_requested() -> Result<()> {
    let root = fixture()?;
    let preview = run(
        root.path(),
        &["run", "--until", "unit:alpha", "--dry-run", "--ui"],
    )?;
    assert_eq!(preview["until"], "unit:alpha");
    assert_eq!(preview["selectedFiles"], 1);
    assert_eq!(preview["executed"], false);
    let snapshot = run(root.path(), &["inspect"])?;
    assert!(snapshot["run"].is_null());
    failure(root.path(), &["resume", "--dry-run"])?;
    assert!(!root.path().join("state").exists());
    assert!(!root.path().join("target").exists());
    Ok(())
}

#[test]
fn init_resume_guidance_reports_and_export_survive_process_boundaries() -> Result<()> {
    let fixture = fixture()?;
    let root = fixture.path();
    let preflight = run(root, &["preflight", "--skip-index"])?;
    assert_eq!(preflight["ok"], true);
    let mut args = vec!["run", "--until", "init"];
    if cfg!(feature = "ui") {
        args.push("--ui");
    }
    let init = success(root, &args)?;
    if cfg!(feature = "ui") {
        assert!(String::from_utf8(init.stderr)?.starts_with("Dashboard: http://127.0.0.1:"));
    }
    let init: Value = serde_json::from_slice(&init.stdout)?;
    assert_eq!(init["name"], "init");
    let commit = init["commit"].as_str().context("missing init commit")?;
    let resumed = run(root, &["resume", "--until", "init"])?;
    assert_eq!(resumed["commit"], commit);
    failure(root, &["run", "--until", "init"])?;
    let entry = run(root, &["guidance", "add", "Preserve input order"])?;
    let id = entry["id"]
        .as_i64()
        .context("missing guidance id")?
        .to_string();
    run(root, &["guidance", "disable", &id])?;
    assert_eq!(run(root, &["guidance", "list", "--active"])?, json!([]));
    run(root, &["guidance", "enable", &id])?;
    assert_eq!(run(root, &["inspect", "guidance"])?[0], entry);
    assert_eq!(run(root, &["inspect", "cost"])?["calls"], 0);
    let markdown = String::from_utf8(success(root, &["report"])?.stdout)?;
    assert!(markdown.starts_with("# Migration Report: cli"));
    assert_eq!(run(root, &["report", "--json"])?["headCommit"], commit);
    assert_eq!(run(root, &["--json", "report"])?["name"], "cli");
    for (flag, name, reference) in [
        ("--ref", "out", "refs/heads/out"),
        ("--tag", "v1", "refs/tags/v1"),
    ] {
        assert_eq!(run(root, &["export", flag, name])?["commit"], commit);
        let git = Command::new("git")
            .current_dir(root.join("target"))
            .args(["rev-parse", "--verify", reference])
            .output()?;
        assert!(git.status.success());
        assert_eq!(String::from_utf8(git.stdout)?.trim(), commit);
    }
    let generation = fs::read_dir(root.join("state/snapshots"))?
        .next()
        .context("missing snapshot")??;
    let mut mcp = cli(root)
        .arg("lore-mcp")
        .arg(generation.path().join("lore.db"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    writeln!(
        mcp.stdin.take().context("missing MCP stdin")?,
        "{}",
        json!({
            "jsonrpc":"2.0", "id":1, "method":"initialize", "params":{"protocolVersion":"2025-06-18"}
        })
    )?;
    let reply = mcp.wait_with_output()?;
    assert!(reply.status.success());
    let reply: Value = serde_json::from_slice(&reply.stdout)?;
    assert_eq!(reply["result"]["serverInfo"]["name"], "lore");
    Ok(())
}

#[cfg(all(unix, feature = "ui"))]
#[tokio::test]
async fn ui_prints_a_loopback_url_and_shuts_down_cleanly_on_sigterm() -> Result<()> {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let root = fixture()?;
    let mut child = tokio::process::Command::from(cli(root.path()))
        .args(["ui", "--port", "0", "--read-only"])
        .kill_on_drop(true)
        .stdout(Stdio::piped())
        .spawn()?;
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let stdout = child.stdout.take().context("missing UI output")?;
        let url = BufReader::new(stdout)
            .lines()
            .next_line()
            .await?
            .context("missing URL")?;
        let port: u16 = url
            .strip_prefix("http://127.0.0.1:")
            .context("expected a loopback URL")?
            .parse()?;
        assert_ne!(port, 0);
        let pid = child.id().context("missing UI pid")?;
        assert!(
            Command::new("kill")
                .arg("-TERM")
                .arg(pid.to_string())
                .status()?
                .success()
        );
        assert!(child.wait().await?.success());
        Ok(())
    })
    .await?
}
