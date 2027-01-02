use anyhow::Result;
use raa::{config::Spec, observe, state::Store};
use serde_json::{Value, json};
use std::fs;
use tempfile::TempDir;

fn fixture() -> Result<(TempDir, Spec)> {
    let root = tempfile::tempdir_in(std::env::current_dir()?)?;
    fs::create_dir(root.path().join("source"))?;
    let mut spec = Spec::parse(
        json!({
            "name":"observer", "stateDir":"state",
            "source":{"path":"source","languages":["typescript"]},
            "target":{"path":"target","language":"javascript"}
        }),
        root.path(),
    )?;
    spec.agents
        .env
        .insert("EXAMPLE".into(), "private-value".into());
    fs::create_dir(&spec.state_dir)?;
    Ok((root, spec))
}

fn seed(spec: &Spec) -> Result<Store> {
    let store = Store::claim(spec, true)?;
    store.save_plan(&serde_json::from_value(json!({
        "architecture":"</script><script>unsafe</script>",
        "units":[
            {"id":"lib","root":"lib","contract":"exports","sources":["lib.ts"],
                "tasks":[{"id":"api","description":"API","sources":["lib.ts"],"paths":["lib/index.js"]}]},
            {"id":"app","root":"app","contract":"entry point","sources":["app.ts"],"dependsOn":["lib"]}
        ]
    }))?)?;
    let id = store.start("task", Some("worker"), Some("lib"), Some("api"), "base")?;
    store.end(
        id,
        "passed",
        &json!({"summary":"ready","usage":{"input":2,"output":3,"cost":0.25}}),
    )?;
    Ok(store)
}

#[test]
fn observers_do_not_initialize_missing_or_incompatible_ledgers() -> Result<()> {
    let (_root, spec) = fixture()?;
    assert_eq!(
        observe::inspect(&spec, None, None)?["availability"],
        "absent"
    );
    assert!(observe::report(&spec).is_err());
    assert!(!spec.database().exists());
    fs::write(spec.database(), [])?;
    assert_eq!(observe::summary(&spec)?["availability"], "uninitialized");
    assert_eq!(fs::metadata(spec.database())?.len(), 0);
    let db = rusqlite::Connection::open(spec.database())?;
    db.pragma_update(None, "user_version", 302)?;
    assert_eq!(
        observe::inspect(&spec, None, None)?["availability"],
        "unsupported"
    );
    assert!(observe::inspect(&spec, Some("cost"), None).is_err());
    drop(db);
    fs::write(spec.database(), b"not a ledger")?;
    assert_eq!(observe::summary(&spec)?["availability"], "unreadable");
    Ok(())
}

#[test]
fn independent_snapshot_and_reports_only_include_committed_work() -> Result<()> {
    let (_root, spec) = fixture()?;
    let store = seed(&spec)?;
    let before = observe::inspect(&spec, None, None)?;
    assert_eq!(before["units"][1]["jitPending"], true);
    assert_eq!(before["units"][1]["dependsOn"], json!(["lib"]));
    assert_eq!(before["units"][0]["cost"], 0.25);
    assert!(before["run"].get("owner").is_none());
    store.write(|tx| {
        tx.execute("UPDATE runs SET status = 'paused'", [])?;
        assert_eq!(observe::inspect(&spec, None, None)?, before);
        Ok(())
    })?;
    assert_eq!(
        observe::summary(&spec)?["summary"]["run"]["status"],
        "paused"
    );
    assert_eq!(
        observe::inspect(&spec, Some("cost"), None)?,
        before["totals"]
    );
    assert_eq!(
        observe::inspect(&spec, Some("attempt"), Some("1"))?,
        before["attempts"][0]
    );
    assert!(observe::inspect(&spec, Some("attempt"), Some("01")).is_err());
    assert_eq!(
        observe::task_context(&spec, "api")?.1["paths"],
        json!(["lib/index.js"])
    );
    store.finish("failed", Some("error\n```\ntext"))?;
    observe::write_reports(&spec, &store.session)?;
    let prefix = spec.state_dir.join("reports").join(&store.session);
    let report: Value = serde_json::from_slice(&fs::read(prefix.with_extension("json"))?)?;
    assert_eq!(report["totals"]["calls"], 1);
    let md = fs::read_to_string(prefix.with_extension("md"))?;
    assert_eq!(md, observe::markdown(&report));
    assert!(md.contains("````\nerror\n```\ntext\n````"));
    assert!(md.contains("$0.2500"));
    Ok(())
}

#[test]
fn oracle_diagnostics_and_review_fix_triggers_are_separate() -> Result<()> {
    let (_root, spec) = fixture()?;
    let store = Store::claim(&spec, true)?;
    store.publish("skeleton", "base", "tree")?;
    let check = store.start("check", None, None, None, "base")?;
    store.end(check,"failed",&json!({"diagnostics":"oracle failed","checks":[
        {"name":"build","passed":true,"severity":"hard","exitCode":0,"durationMs":1300,"output":""},
        {"name":"oracle","passed":false,"severity":"hard","exitCode":2,"durationMs":400,"output":"missing"}
    ]}))?;
    let repair = store.start("repair", Some("worker"), None, None, "base")?;
    store.end(repair, "passed", &json!({"resultCommit":"abcdef123"}))?;
    let review = store.start("review", Some("reviewer"), None, None, "base")?;
    store.end(
        review,
        "failed",
        &json!({"findings":[{"id":"missing","message":"API","paths":["lib"],"severity":"major"}]}),
    )?;
    store.start("repair", Some("worker"), None, None, "base")?;
    let stage = &observe::inspect(&spec, None, None)?["finalization"];
    assert_eq!(stage["oracleStatus"], "failed");
    assert_eq!(stage["steps"][0]["status"], "done");
    assert!(stage["steps"][0]["diagnostics"].is_null());
    assert_eq!(stage["steps"][1]["checks"][0]["name"], "oracle");
    assert_eq!(stage["steps"][2]["trigger"], "oracle");
    assert_eq!(stage["steps"][4]["id"], "fin:fix:1");
    assert_eq!(stage["steps"][4]["trigger"], "1 finding");
    Ok(())
}

#[test]
fn live_requires_both_lock_and_matching_owner() -> Result<()> {
    let (_root, spec) = fixture()?;
    let store = Store::claim(&spec, true)?;
    let file = spec.state_dir.join("live.json");
    let mut status = json!({"runId":store.run_id,"session":store.session,"phase":"finalizing","check":"oracle",
        "started":1,"updated":1,"pid":1});
    fs::write(&file, status.to_string())?;
    assert_eq!(observe::summary(&spec)?["live"]["active"], false);
    let lock = rusqlite::Connection::open(spec.state_dir.join("session.lock"))?;
    lock.execute_batch("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE")?;
    let snapshot = observe::inspect(&spec, None, None)?;
    assert_eq!(snapshot["live"]["check"], "oracle");
    assert_eq!(snapshot["finalization"]["oracleStatus"], "running");
    status["session"] = json!("other");
    fs::write(file, status.to_string())?;
    let live = &observe::summary(&spec)?["live"];
    assert_eq!(live["active"], true);
    assert!(live["phase"].is_null());
    Ok(())
}

#[cfg(not(feature = "ui"))]
#[tokio::test]
async fn ui_is_explicitly_unavailable_without_bundle() -> Result<()> {
    let (_root, spec) = fixture()?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    assert!(
        observe::serve(
            listener,
            spec,
            true,
            tokio_util::sync::CancellationToken::new()
        )
        .await
        .is_err()
    );
    Ok(())
}

#[cfg(feature = "ui")]
mod http {
    use super::*;
    use anyhow::Context;
    use std::{net::SocketAddr, time::Duration};
    use tokio::{
        io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
        net::{TcpListener, TcpStream},
        time::timeout,
    };
    use tokio_util::sync::CancellationToken;

    struct Client(SocketAddr);

    impl Client {
        async fn connect(
            &self,
            method: &str,
            path: &str,
            headers: &str,
            body: &str,
        ) -> Result<TcpStream> {
            let mut stream = TcpStream::connect(self.0).await?;
            let request = format!(
                "{method} {path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{body}",
                self.0,
                body.len()
            );
            stream.write_all(request.as_bytes()).await?;
            Ok(stream)
        }
        async fn send(
            &self,
            method: &str,
            path: &str,
            headers: &str,
            body: &str,
            status: u16,
        ) -> Result<(String, String)> {
            let mut stream = self.connect(method, path, headers, body).await?;
            let mut response = String::new();
            timeout(Duration::from_secs(5), stream.read_to_string(&mut response)).await??;
            let (head, body) = response.split_once("\r\n\r\n").context("missing headers")?;
            assert!(
                head.starts_with(&format!("HTTP/1.1 {status} ")),
                "{path}: {head}"
            );
            Ok((head.into(), body.into()))
        }
        async fn get(&self, path: &str) -> Result<Value> {
            Ok(serde_json::from_str(
                &self.send("GET", path, "", "", 200).await?.1,
            )?)
        }
        async fn bootstrap(&self) -> Result<String> {
            let html = self.send("GET", "/", "", "", 200).await?.1;
            assert!(!html.contains("</script><script>unsafe"));
            let tag = html
                .split_once("id=\"control\">")
                .context("control bootstrap")?
                .1;
            let control: Value =
                serde_json::from_str(tag.split_once("</script>").context("control end")?.0)?;
            Ok(format!(
                "x-raa-token: {}\r\n",
                control["token"].as_str().context("missing token")?
            ))
        }
    }

    async fn frame(stream: &mut BufReader<TcpStream>, event: &str) -> Result<Value> {
        timeout(Duration::from_secs(5), async {
            let mut line = String::new();
            let mut matched = false;
            loop {
                line.clear();
                anyhow::ensure!(stream.read_line(&mut line).await? > 0, "stream ended");
                if let Some(label) = line.strip_prefix("event:") {
                    matched = label.trim() == event;
                }
                if matched && let Some(data) = line.strip_prefix("data:") {
                    return Ok(serde_json::from_str(data)?);
                }
            }
        })
        .await?
    }

    #[tokio::test]
    async fn serves_client_bootstrap_pagination_and_read_only_controls() -> Result<()> {
        let (_root, spec) = fixture()?;
        let _store = seed(&spec)?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let client = Client(listener.local_addr()?);
        let shutdown = CancellationToken::new();
        let server = tokio::spawn(observe::serve(listener, spec, true, shutdown.clone()));
        let token = client.bootstrap().await?;
        let (head, _) = client.send("GET", "/app.js", "", "", 200).await?;
        let etag = head
            .lines()
            .find_map(|l| l.strip_prefix("etag: "))
            .context("missing ETag")?;
        assert!(
            client
                .send(
                    "GET",
                    "/app.js",
                    &format!("if-none-match: {etag}\r\n"),
                    "",
                    304
                )
                .await?
                .1
                .is_empty()
        );
        let config = client.get("/api/config").await?;
        assert_eq!(config["config"]["agents"]["env"]["EXAMPLE"], "[redacted]");
        assert!(!config.to_string().contains("private-value"));
        let mut control = client.get("/api/control").await?;
        control
            .as_object_mut()
            .context("control state")?
            .remove("config");
        assert_eq!(
            control,
            serde_json::from_str::<Value>(include_str!(
                "../../../web/tests/fixtures/control.json"
            ))?
        );
        client.send("POST", "/api/run", "", "{}", 403).await?;
        client
            .send(
                "GET",
                "/api/summary",
                "Origin: http://another.invalid\r\n",
                "",
                403,
            )
            .await?;
        let (_, body) = client.send("POST", "/api/run", &token, "{}", 501).await?;
        assert_eq!(
            serde_json::from_str::<Value>(&body)?,
            serde_json::from_str::<Value>(include_str!("../../../web/tests/fixtures/error.json"))?
        );
        let units = client
            .get("/api/units?limit=1&offset=1&status=pending")
            .await?;
        assert_eq!(units["items"][0]["dependsOn"], json!(["lib"]));
        assert_eq!(units["hasMore"], false);
        let page = client
            .get("/api/attempts?unit=lib&task=api&status=passed")
            .await?;
        assert_eq!(page["total"], 1);
        assert!(page["items"][0].get("diagnostics").is_none());
        assert_eq!(client.get("/api/attempt/1").await?["summary"], "ready");
        assert_eq!(client.get("/api/task/api/code").await?["taskId"], "api");
        let target = client
            .get("/api/task/api/file?side=target&path=lib%2Findex.js")
            .await?;
        assert_eq!(target["file"]["path"], "lib/index.js");
        assert_eq!(target["file"]["missing"], true);
        client
            .send(
                "GET",
                "/api/task/api/file?side=target&path=other.js",
                "",
                "",
                404,
            )
            .await?;
        client
            .send("GET", "/api/units?offset=01", "", "", 400)
            .await?;
        client.send("GET", "/api/attempt/2", "", "", 404).await?;
        shutdown.cancel();
        timeout(Duration::from_secs(5), server).await???;
        Ok(())
    }

    #[tokio::test]
    async fn lore_community_matches_the_bound_generation_and_unit_ranges() -> Result<()> {
        let (root, mut spec) = fixture()?;
        spec.source.entry_points.push("main.ts".into());
        let store = Store::claim(&spec, true)?;
        let id = "a".repeat(64);
        store.bind(&id, "manifest")?;
        store.save_plan(&serde_json::from_value(json!({"architecture":"split","units":[
            {"id":"lib","root":"lib","contract":"A","sources":["main.ts"],"ranges":[{"path":"main.ts","start":1,"end":1}]}
        ]}))?)?;
        let generation = spec.state_dir.join("snapshots").join(id);
        let source = generation.join("source");
        fs::create_dir_all(&source)?;
        fs::write(source.join("main.ts"), "function a() {}\n")?;
        let fixture = root.path().join("fixture.scip");
        fs::write(
            &fixture,
            b"\x12\x20\n\x07main.ts\x12\x15\n\x03\x00\t\n\x12\x0cs m p v a().\x18\x01",
        )?;
        let mut options = lore::IndexOptions::new(source);
        options.db_path = Some(generation.join("lore.db"));
        options.run_indexers = false;
        options.scip_files.push(fixture);
        options.strict = true;
        lore::index_codebase(options)?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let client = Client(listener.local_addr()?);
        let shutdown = CancellationToken::new();
        let server = tokio::spawn(observe::serve(listener, spec, true, shutdown.clone()));
        let graph = client.get("/api/lore").await?;
        let node = &graph["nodes"][0];
        assert_eq!(node["unitIds"], json!(["lib"]));
        assert_eq!(node["hasEntryPoint"], true);
        assert_eq!(node["hasSplitFile"], true);
        let id = node["id"].as_str().context("expected Lore community id")?;
        let detail = client.get(&format!("/api/lore/community?id={id}")).await?;
        assert_eq!(
            detail["unitOwnership"][0]["partialFiles"][0],
            json!({"filePath":"main.ts","ranges":[{"start":1,"end":1}]})
        );
        client
            .send("GET", "/api/lore/community?id=missing", "", "", 404)
            .await?;
        client
            .send("GET", "/api/lore?parent=%2F", "", "", 400)
            .await?;
        shutdown.cancel();
        timeout(Duration::from_secs(5), server).await???;
        Ok(())
    }

    #[tokio::test]
    async fn launch_respects_external_locks_and_publishes_backend_failure() -> Result<()> {
        let (_root, spec) = fixture()?;
        let _store = seed(&spec)?;
        let lock = rusqlite::Connection::open(spec.state_dir.join("session.lock"))?;
        lock.execute_batch("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE")?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let client = Client(listener.local_addr()?);
        let shutdown = CancellationToken::new();
        let server = tokio::spawn(observe::serve(listener, spec, false, shutdown.clone()));
        let token = client.bootstrap().await?;
        client
            .send("POST", "/api/resume", &token, "{}", 409)
            .await?;
        drop(lock);
        let mut stream = BufReader::new(client.connect("GET", "/api/events", "", "").await?);
        frame(&mut stream, "invalidation").await?;
        let (_, body) = client
            .send("POST", "/api/run", &token, r#"{"until":"init"}"#, 202)
            .await?;
        let started: Value = serde_json::from_str(&body)?;
        assert_eq!(started["status"]["activeAction"], "run");
        let mut control = frame(&mut stream, "control").await?;
        if control["status"]["managedActive"] == true {
            control = frame(&mut stream, "control").await?;
        }
        assert!(control["status"]["lastError"].is_string());
        assert_eq!(control["status"]["managedActive"], false);
        drop(stream);
        client
            .send("POST", "/api/cancel", &token, "{}", 200)
            .await?;
        shutdown.cancel();
        timeout(Duration::from_secs(5), server).await???;
        Ok(())
    }

    #[tokio::test]
    async fn guidance_notifies_sse_and_shutdown_drains_open_streams() -> Result<()> {
        let (_root, spec) = fixture()?;
        let _store = seed(&spec)?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let client = Client(listener.local_addr()?);
        let shutdown = CancellationToken::new();
        let server = tokio::spawn(observe::serve(listener, spec, false, shutdown.clone()));
        let token = client.bootstrap().await?;
        let mut stream = BufReader::new(client.connect("GET", "/api/events", "", "").await?);
        let initial = frame(&mut stream, "invalidation").await?;
        assert_eq!(initial["availability"], "ready");
        client
            .send(
                "POST",
                "/api/retry",
                &token,
                r#"{"target":"api","model":"--invalid"}"#,
                400,
            )
            .await?;
        client
            .send(
                "POST",
                "/api/guidance",
                &token,
                r#"{"scope":"task","targetId":"api","body":"preserve API"}"#,
                201,
            )
            .await?;
        let notification = frame(&mut stream, "control").await?;
        assert_eq!(notification["status"]["writable"], true);
        assert!(notification.get("token").is_none());
        client
            .send(
                "POST",
                "/api/guidance/1/toggle",
                &token,
                r#"{"active":false}"#,
                200,
            )
            .await?;
        let updated = frame(&mut stream, "invalidation").await?;
        assert!(updated["revision"].as_i64() > initial["revision"].as_i64());
        assert_eq!(
            client.get("/api/snapshot").await?["guidance"][0]["active"],
            false
        );
        shutdown.cancel();
        timeout(Duration::from_secs(5), server).await???;
        Ok(())
    }
}
