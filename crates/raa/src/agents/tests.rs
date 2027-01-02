use super::*;
use crate::config::{Agents, Runtime};

#[test]
fn terminal_results_are_validated_against_the_job() {
    let work = Contract::for_job(Job::Task);
    let pass = r#"{"status":"pass","summary":"done } ```code```"}"#;
    for message in [
        pass.to_owned(),
        format!("Intro\n```json\n{pass}\n```\nMore text {{}}"),
        format!("{} {pass} {{}}", "{\"a\":".repeat(25)),
        format!("{{ stray \"quote\n{pass}"),
    ] {
        assert_eq!(work.parse(&message).unwrap()["findings"], json!([]));
    }
    for message in [
        r#"{"status":"pass","summary":"ok","plan":{}}"#,
        r#"{"status":"failed","summary":"blocked","replanReason":"  "}"#,
        r#"{"status":"failed","summary":"bad","findings":[{"id":"x","message":"bad","paths":["../example"]}]}"#,
        r#"{"unused":{"status":"pass","summary":"nested"}}"#,
    ] {
        assert!(work.parse(message).is_none());
    }
    let plan = Contract::for_job(Job::Plan);
    assert!(plan.parse(pass).is_none());
    let planned = plan.parse(r#"{"status":"pass","summary":"ok","plan":{"architecture":"A","units":[{"id":"u","root":"src","contract":"C"}]}}"#).unwrap();
    assert_eq!(planned["plan"]["units"][0]["tasks"], json!([]));
    let unit = Contract::for_job(Job::PlanUnit);
    assert!(
        unit.parse(r#"{"status":"pass","summary":"ok","tasks":[]}"#)
            .is_none()
    );
    let blocked = r#"{"status":"failed","summary":"blocked","replanReason":" reason "}"#;
    assert_eq!(unit.parse(blocked).unwrap()["replanReason"], "reason");
    assert!(Contract::for_job(Job::Review).parse(blocked).is_none());
}

#[test]
fn model_routes_merge_independent_fields_and_reset_context() -> Result<()> {
    let settings: Agents = serde_json::from_value(json!({
        "runtime":"copilot","models":{
            "default":{"model":"base","context":"long_context"},
            "planner":{"effort":"high","context":null},
            "escalate":{"onAttempt":2,"model":"larger"}
        }
    }))?;
    let plan = provider::prepare(&settings, Role::Planner, 2)?;
    assert_eq!(plan.model, "larger");
    assert!(
        plan.launch
            .args
            .windows(2)
            .any(|args| args == ["--reasoning-effort", "high"])
    );
    assert!(
        plan.launch
            .args
            .windows(2)
            .any(|args| args == ["--context", "default"])
    );
    let task = provider::prepare(&settings, Role::Worker, 1)?;
    assert_eq!(task.model, "base");
    assert!(
        task.launch
            .args
            .windows(2)
            .any(|args| args == ["--context", "long_context"])
    );
    assert!(
        provider::prepare(
            &Agents {
                runtime: Runtime::Antigravity,
                ..settings
            },
            Role::Worker,
            1
        )
        .is_err()
    );
    Ok(())
}

#[test]
fn partial_usage_keeps_unknown_counts_separate_from_zero() {
    let mut event = AgentSettlement {
        invocation: Some(1),
        status: Status::Cancelled,
        launched: Some(true),
        error_code: None,
        usage: cadre::Usage::default(),
        model: None,
        transcript: None,
        recording_error: false,
        cleanup_error: false,
    };
    let mut totals = Usage::default();
    totals.add(&event);
    assert_eq!(totals.value()["coverage"], "unknown");
    event.usage.input_tokens = Some(0);
    totals.add(&event);
    assert_eq!(totals.value()["input"], 0);
    assert_eq!(totals.value()["coverage"], "partial");
    assert!(totals.value()["output"].is_null());
    assert!(totals.value()["cacheRead"].is_null());
}

#[test]
fn sections_spill_by_utf8_bytes_without_substituting_payload_paths() -> Result<()> {
    let root = tempfile::tempdir_in(std::env::current_dir()?)?;
    let spec = Spec::parse(
        json!({
            "name":"attachment","source":{"path":"source","languages":["rust"]},
            "target":{"path":"out","language":"rust"}
        }),
        root.path(),
    )?;
    let schema = Contract::for_job(Job::Repair).schema;
    let content = "🚀".repeat(16_384);
    let prompt = |text: String| {
        Prompt::build(
            &spec,
            Job::Repair,
            1,
            json!({"sourceContext":"$CADRE_INPUTS/assignment","diagnostics":text}),
            &schema,
        )
    };
    let inline = prompt(content.clone())?;
    assert!(inline.render("one", None).contains(&content));
    let spilled = prompt(format!("{content}x"))?;
    let first = spilled.render("one", None);
    let second = spilled.render("two", None);
    assert!(!first.contains(&content));
    assert!(first.contains("$CADRE_INPUTS/assignment\n"));
    assert_eq!(first.replace("/one/bundle/", "/two/bundle/"), second);
    assert_ne!(
        spilled.digest(None),
        prompt(format!("{content}y"))?.digest(None)
    );
    let log = spec
        .state_dir
        .join("oracle-logs")
        .join("28fcdc0d-513b-4d64-988a-c68182725807.command");
    let repair = Prompt::build(
        &spec,
        Job::Repair,
        1,
        json!({"diagnostics":[{
            "logDir":log,"output":format!("Full logs: {}",log.display())
        }]}),
        &schema,
    )?;
    assert_eq!(repair.evidence, ["28fcdc0d-513b-4d64-988a-c68182725807"]);
    assert!(
        !repair
            .render("one", None)
            .contains(&log.display().to_string())
    );
    root.close()?;
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn confined_acp_roles_corrections_and_settlements() -> Result<()> {
    use crate::workspace::Git;
    use cadre::{Policy, Session};
    use std::{fs, os::unix::fs::PermissionsExt, sync::Mutex};

    let root = tempfile::tempdir_in(std::env::current_dir()?)?;
    let base = root.path();
    let peer = base.join("peer");
    fs::write(&peer, include_bytes!("tests/peer.pl"))?;
    fs::set_permissions(&peer, fs::Permissions::from_mode(0o700))?;
    let script = json!({
        "review":{"output":{"status":"pass","summary":"verified"}},
        "task":{"correct":true,"write":{"result":"ok"},"output":{"status":"pass","summary":"edited"}},
        "plan":{"rateLimit":true}
    });
    let mut spec = Spec::parse(
        json!({
            "name":"acp","source":{"path":"original","languages":["rust"]},
            "target":{"path":"repo","language":"javascript"},
            "agents":{"runtime":"copilot","cliCommand":peer,"timeoutMs":10000,"concurrency":1,
                "env":{"RAA_ACP_SCRIPT":script.to_string(),"RAA_ACP_PROBE":base}}
        }),
        base,
    )?;
    let snapshot = base.join("snapshot");
    let lore = base.join("lore.db");
    let work = base.join("work");
    for dir in [&snapshot, &work, &spec.source.path, &spec.state_dir] {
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
    policy.inputs.insert("source".into(), snapshot);
    policy.inputs.insert("lore".into(), lore);
    configure(&spec, &mut policy)?;
    crate::verification::configure(&spec, &mut policy)?;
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
        let recorder = Arc::clone(&records);
        let receipt = run(
            &spec,
            job,
            1,
            json!({"diagnostics":"🚀".repeat(16_385)}),
            move |r| {
                recorder.lock().unwrap().push(r);
                Ok(())
            },
            |call| {
                let checkout = Arc::clone(&lease);
                let session = &session;
                async move {
                    Ok(session
                        .run_slot(move |ctx| {
                            let call = Arc::clone(&call);
                            let lease = Arc::clone(&checkout);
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
        let status = session.use_lease(&lease).status().await?;
        assert_eq!(
            receipt.diagnostics.as_deref(),
            (job == "plan").then_some("RATE_LIMITED"),
            "{receipt:?}"
        );
        assert_eq!(status.clean, job != "task");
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
