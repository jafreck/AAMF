use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, BufRead, Write},
    path::Path,
    process::Command,
};

fn task(name: &str) -> Value {
    json!({"id":format!("port-{name}"),"description":format!("Implement {name}"),
        "sources":[format!("{name}.ts")],"paths":[format!("{name}/answer.txt")]})
}

fn unit(name: &str) -> Value {
    json!({"id":name,"root":name,"contract":"Write the answer","sources":[format!("{name}.ts")]})
}

fn section(prompt: &str, name: &str) -> Result<Value> {
    let (_, value) = prompt
        .split_once(&format!("## {name}\n"))
        .with_context(|| format!("Missing {name}"))?;
    Ok(serde_json::from_str(
        value.lines().next().context("Missing payload")?,
    )?)
}

fn answer(prompt: &str) -> Result<Value> {
    let mut response = json!({"status":"pass","summary":"ok"});
    let job = section(prompt, "Assignment")?;
    match job["job"].as_str() {
        Some("plan") => {
            response["plan"] =
                json!({"architecture":"Independent modules","units":[unit("left"),unit("right")]});
        }
        Some("plan-unit") => {
            let u = section(prompt, "Unit")?;
            response["tasks"] = json!([task(u["id"].as_str().context("Missing unit")?)]);
        }
        Some("replan") => response["planPatch"] = json!({"architecture":"Revised modules"}),
        Some("scaffold") => {
            fs::write("base.txt", "base")?;
        }
        Some("task") => {
            let task = section(prompt, "Task")?;
            let path = Path::new(task["paths"][0].as_str().context("Missing target")?);
            fs::create_dir_all(path.parent().context("Missing directory")?)?;
            fs::write(path, "42")?;
        }
        Some("repair") => {
            let checks = section(prompt, "Check Diagnostics")?;
            ensure!(
                checks[0]["name"] == "oracle",
                "Unexpected failed gate: {checks}"
            );
            let evidence = Path::new(&env::var_os("CADRE_EVIDENCE").context("missing evidence")?)
                .join(
                    checks[0]["logDir"]
                        .as_str()
                        .context("missing log")?
                        .strip_prefix("$CADRE_EVIDENCE/")
                        .context("unmapped evidence")?,
                )
                .join("stderr");
            ensure!(
                fs::read_to_string(evidence)?.contains("missing proof"),
                "oracle stderr unavailable"
            );
            fs::write("proof.txt", "verified")?;
        }
        Some("review") => {}
        _ => bail!("Unexpected assignment: {job}"),
    }
    Ok(response)
}

fn peer() -> Result<()> {
    for line in io::stdin().lock().lines() {
        let req: Value = serde_json::from_str(&line?)?;
        let result = match req["method"].as_str() {
            Some("initialize") => {
                json!({"protocolVersion":1,"agentCapabilities":{"cadreFinalMessage":true}})
            }
            Some("session/new") => json!({"sessionId":"fixture"}),
            Some("session/prompt") => {
                let prompt = req["params"]["prompt"][0]["text"]
                    .as_str()
                    .context("Missing prompt")?;
                let response = answer(prompt)?;
                println!(
                    "{}",
                    json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture",
                    "update":{"sessionUpdate":"agent_message_chunk","messageId":"final",
                    "content":{"type":"text","text":response.to_string()}}}})
                );
                json!({"stopReason":"end_turn","usage":{"inputTokens":3,"outputTokens":2,"totalTokens":5}})
            }
            _ => bail!("Unexpected request"),
        };
        println!(
            "{}",
            json!({"jsonrpc":"2.0","id":req["id"],"result":result})
        );
        io::stdout().flush()?;
    }
    Ok(())
}

fn cli(root: &Path, args: &[&str]) -> Result<Value> {
    let binary = env::var_os("RAA_ARCHIVE_BIN").unwrap_or_else(|| env!("CARGO_BIN_EXE_raa").into());
    let output = Command::new(binary)
        .current_dir(root)
        .arg("--json")
        .args(args)
        .output()?;
    ensure!(
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(serde_json::from_slice(&output.stdout)?)
}

fn main() -> Result<()> {
    if env::args().nth(1).as_deref() == Some("acp") {
        return peer();
    }
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let source = root.join("source");
    fs::create_dir(&source)?;
    fs::write(
        source.join("package.json"),
        r#"{"name":"lifecycle","version":"1.0.0"}"#,
    )?;
    fs::write(
        source.join("tsconfig.json"),
        r#"{"include":["*.ts"],"compilerOptions":{"noEmit":true}}"#,
    )?;
    for name in ["left", "right"] {
        fs::write(
            source.join(format!("{name}.ts")),
            format!("export const {name} = 42;\n"),
        )?;
    }
    let cfg = json!({"name":"pipeline","stateDir":"state","source":{"path":"source","languages":["typescript"]},
        "target":{"path":"out","language":"javascript","commands":{"build":"test -f base.txt","test":"test -f base.txt"},
            "oracle":{"command":"test -f left/answer.txt && test -f right/answer.txt && test -f proof.txt || { echo 'missing proof' >&2; exit 2; }"}},
        "checks":{"lint":"off","offline":true,"review":"unit"},
        "agents":{"concurrency":2,"runtime":"antigravity","cliCommand":env::current_exe()?},
        "budgets":{"maxRepairAttempts":1}});
    fs::write(
        root.join("migration.config.json"),
        serde_json::to_vec(&cfg)?,
    )?;
    let run = |args: &[&str]| cli(&root, args);
    assert_eq!(run(&["run", "--dry-run"])?["selectedFiles"], 2);
    assert!(!root.join("state").exists());
    let initial = run(&["run", "--until", "init"])?;
    assert_eq!(initial, run(&["resume", "--until", "init"])?);
    assert_eq!(run(&["inspect", "attempts"])?, json!([]));
    assert_eq!(run(&["resume", "--until", "plan"])?["name"], "plan");
    assert_eq!(run(&["replan", "left"])?["architecture"], "Revised modules");
    let final_cp = run(&["resume"])?;
    assert_eq!(final_cp["name"], "final");
    let history = run(&["inspect", "attempts"])?;
    let events = history.as_array().context("Expected attempts")?;
    ensure!(
        events
            .iter()
            .any(|a| a["kind"] == "repair" && a["status"] == "passed"),
        "Missing final repair"
    );
    ensure!(
        events
            .iter()
            .any(|a| a["kind"] == "check" && a["status"] == "failed"),
        "Missing failed oracle"
    );
    ensure!(
        events
            .iter()
            .filter(|a| a["kind"] == "task" && a["status"] == "passed")
            .count()
            == 2,
        "Missing concurrent task work"
    );
    assert_eq!(run(&["resume"])?, final_cp);
    assert_eq!(history, run(&["inspect", "attempts"])?);
    let preview = run(&["undo", "task:port-left", "--dry-run"])?;
    assert_eq!(preview["preservedUnits"], json!(["right"]));
    let undone = run(&["undo", "task:port-left"])?;
    assert_eq!(undone["invalidatedTasks"], preview["invalidatedTasks"]);
    let retry = run(&["retry", "unit:left", "--guidance", "Keep numeric answers"])?;
    assert_eq!(retry["tree"], final_cp["tree"]);
    assert_eq!(
        run(&["export", "head", "--ref", "results"])?["commit"],
        retry["commit"]
    );
    assert!(!root.join("out/base.txt").exists());
    assert_eq!(run(&["rewind", "skeleton"])?["target"], "skeleton");
    assert_eq!(run(&["inspect"])?["run"]["status"], "scaffolded");
    assert_eq!(
        run(&["resume", "--until", "unit:left"])?["name"],
        "unit:left"
    );
    let units = run(&["inspect", "units"])?;
    ensure!(
        units
            .as_array()
            .context("Expected units")?
            .iter()
            .any(|u| u["id"] == "right" && u["status"] == "pending"),
        "Stop boundary ran an unrelated unit"
    );
    eprintln!(
        "Native migration passed: index reuse, JIT, repair, review, selective undo, retry, export, rewind, scoped stop"
    );
    Ok(())
}
