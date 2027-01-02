use anyhow::{Context, Result};
use raa::{
    config::Spec,
    domain::{Plan, SkippedSource, Task},
    state::{self, Store},
};
use rusqlite::Connection;
use serde_json::json;
use std::{fs, thread};
use tempfile::TempDir;

fn fixture() -> Result<(TempDir, Spec)> {
    let root = tempfile::tempdir_in(std::env::current_dir()?)?;
    fs::create_dir(root.path().join("source"))?;
    let spec = Spec::parse(
        json!({
            "name": "ledger", "stateDir": "state",
            "source": {"path":"source","languages":["typescript"]},
            "target": {"path":"target","language":"javascript"}
        }),
        root.path(),
    )?;
    fs::create_dir(&spec.state_dir)?;
    Ok((root, spec))
}

fn plan() -> Result<Plan> {
    Ok(serde_json::from_value(json!({
        "architecture": "libraries",
        "units": [
            {"id":"lib","root":"lib","contract":"API","sources":["a.ts"],"sourceLines":8,
             "tasks":[{"id":"api","description":"exports","sources":["a.ts"],"paths":["lib/a.js"],
                "ranges":[{"path":"a.ts","start":1,"end":8}],"estimatedLines":6}]},
            {"id":"app","root":"app","contract":"CLI","sources":["b.ts"],"dependsOn":["lib"]}
        ]
    }))?)
}

fn revision(store: &Store) -> Result<i64> {
    store.read(|db| Ok(db.query_row("SELECT revision FROM runs", [], |r| r.get(0))?))
}

#[test]
fn incompatible_databases_and_identity_changes_are_not_claimed() -> Result<()> {
    let (_root, spec) = fixture()?;
    let path = spec.database();
    assert!(state::reader(&spec).is_err());
    assert!(Store::claim(&spec, false).is_err());
    assert!(!path.exists());
    let legacy = spec.state_dir.join("lore.db");
    fs::write(&legacy, b"old index")?;
    assert!(Store::claim(&spec, true).is_err());
    assert!(!path.exists());
    fs::remove_file(legacy)?;
    for version in [0, 302, 303, 304] {
        let db = Connection::open(&path)?;
        db.execute("CREATE TABLE runs(id TEXT) STRICT", [])?;
        db.pragma_update(None, "user_version", version)?;
        drop(db);
        let before = fs::read(&path)?;
        assert!(Store::claim(&spec, true).is_err());
        assert!(Store::claim(&spec, false).is_err());
        assert_eq!(before, fs::read(&path)?);
        fs::remove_file(&path)?;
    }
    fs::write(&path, b"corrupt ledger")?;
    assert!(Store::claim(&spec, true).is_err());
    assert_eq!(fs::read(&path)?, b"corrupt ledger");
    fs::write(&path, [])?;
    let store = Store::claim(&spec, true)?;
    let mut changed = spec.clone();
    changed.name.push_str("-other");
    assert!(Store::claim(&changed, false).is_err());
    assert!(Store::claim(&spec, true).is_err());
    assert!(state::reader(&changed).is_err());
    store.bind("hash", "manifest")?;
    assert!(store.bind("other", "manifest").is_err());
    assert_eq!(store.binding()?, Some(("hash".into(), "manifest".into())));
    drop(store);
    let db = Connection::open(&path)?;
    db.pragma_update(None, "foreign_keys", false)?;
    db.execute(
        "INSERT INTO unit_deps(unit_id, depends_on) VALUES(?, ?)",
        ["a", "b"],
    )?;
    assert!(Store::claim(&spec, false).is_err());
    assert!(state::validate(&db).is_err());
    Ok(())
}

#[test]
fn reclaim_interrupts_inflight_work_but_keeps_usage_and_revokes_old_writers() -> Result<()> {
    let (_root, spec) = fixture()?;
    let old = Store::claim(&spec, true)?;
    old.save_plan(&plan()?)?;
    old.set_unit("lib", "verifying", Some("base"), Some(("tip", "tree")))?;
    old.set_task("api", "running", Some("tip"), None)?;
    let id = old.start("task", Some("worker"), Some("lib"), Some("api"), "tip")?;
    old.settle(id, "model", "hash", &json!({"input": 5}))?;
    old.settle(
        id,
        "model",
        "hash",
        &json!({"input": 8,"output": 2,"cacheRead": 4}),
    )?;
    let new = Store::claim(&spec, false)?;
    assert_eq!(old.run_id, new.run_id);
    assert_ne!(old.session, new.session);
    assert!(old.set_head("late", "tree").is_err());
    assert!(new.end(id, "passed", &json!({})).is_err());
    assert_eq!(new.unit("lib")?["status"], "paused");
    assert_eq!(new.task("api")?["status"], "paused");
    assert_eq!(new.tokens()?, 10);
    let interrupted: bool = new.read(|db| {
        Ok(db.prepare("SELECT 1 FROM attempts WHERE id = ? AND status = 'interrupted' AND ended_at IS NOT NULL")?.exists([id])?)
    })?;
    assert!(interrupted);
    let done = new.start("review", Some("reviewer"), Some("lib"), None, "tip")?;
    new.settle(done, "model", "hash", &json!({"output": 3}))?;
    new.end(
        done,
        "passed",
        &json!({"summary":"ok","checks":[],"findings":[]}),
    )?;
    assert!(new.end(done, "failed", &json!({})).is_err());
    assert_eq!(new.tokens()?, 13);
    new.finish("completed", None)?;
    assert!(new.progress("lib", true).is_err());
    Ok(())
}

#[test]
fn checks_and_repairs_belong_to_setup_until_the_skeleton_is_published() -> Result<()> {
    let (_root, spec) = fixture()?;
    let store = Store::claim(&spec, true)?;
    for stage in ["setup", "finalization"] {
        if stage == "finalization" {
            store.publish("skeleton", "tip", "tree")?;
        }
        for kind in ["check", "repair"] {
            let id = store.start(kind, None, None, None, "tip")?;
            let scope: String = store.read(|db| {
                Ok(
                    db.query_row("SELECT scope FROM attempts WHERE id = ?", [id], |r| {
                        r.get(0)
                    })?,
                )
            })?;
            assert_eq!(scope, stage);
            store.end(id, "passed", &json!({}))?;
        }
    }
    Ok(())
}

#[test]
fn reader_sees_one_committed_revision_and_failed_publication_rolls_back() -> Result<()> {
    let (_root, spec) = fixture()?;
    let store = Store::claim(&spec, true)?;
    store.publish("init", "first", "one")?;
    let mut reader = state::reader(&spec)?;
    let journal: String = reader.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
    assert_eq!(journal, "wal");
    assert!(reader.execute("DELETE FROM runs", []).is_err());
    let snapshot = reader.transaction()?;
    let before = state::refs(&snapshot)?;
    let initial = revision(&store)?;
    store.publish("skeleton", "second", "two")?;
    assert_eq!(state::refs(&snapshot)?, before);
    snapshot.commit()?;
    assert_eq!(state::refs(&reader)?["head"], "second");
    assert!(store.publish("unit:missing", "third", "three").is_err());
    assert!(
        store
            .write::<()>(|tx| {
                tx.execute("DELETE FROM checkpoints", [])?;
                anyhow::bail!("failed transaction")
            })
            .is_err()
    );
    assert_eq!(revision(&store)?, initial + 1);
    assert_eq!(store.checkpoint("skeleton")?.as_deref(), Some("second"));
    assert_eq!(store.head()?.as_deref(), Some("second"));
    Ok(())
}

#[test]
fn plan_changes_preserve_unchanged_completed_work_and_scoped_guidance() -> Result<()> {
    let (_root, mut spec) = fixture()?;
    spec.guidance = vec!["first".into(), "second".into(), "first".into()];
    let store = Store::claim(&spec, true)?;
    let mut plan = plan()?;
    store.save_plan(&plan)?;
    assert_eq!(store.plan()?.as_ref(), Some(&plan));
    assert!(state::add_guidance(&spec, "unit", Some("missing"), "text").is_err());
    let entry = state::add_guidance(&spec, "task", Some("api"), "task hint")?;
    let id = entry["id"].as_i64().context("guidance id")?;
    assert_eq!(store.guidance(None, None)?, ["first", "second"]);
    assert_eq!(
        store.guidance(Some("lib"), Some("api"))?,
        ["first", "second", "task hint"]
    );
    store.set_task("api", "running", Some("initial"), None)?;
    store.set_task_tip("api", "tip", "tree")?;
    store.progress("lib", false)?;
    store.progress("lib", true)?;
    store.publish("unit:lib", "merged", "tree")?;
    plan.units[1].contract = "revised CLI".into();
    store.save_plan(&plan)?;
    let unit = store.unit("lib")?;
    assert_eq!(unit["status"], "done");
    assert_eq!(unit["reviewRounds"], 1);
    assert_eq!(unit["repairAttempts"], 1);
    assert_eq!(store.task("api")?["attempts"], 1);
    assert_eq!(store.task("api")?["commitSha"], "tip");
    let refs = store.refs()?;
    assert_eq!(refs["checkpoints/unit/lib"], "merged");
    assert_eq!(refs["units/lib"], "tip");
    store.write(|tx| {
        tx.execute("UPDATE units SET needs_reverify = 1 WHERE id = ?", ["lib"])?;
        Ok(())
    })?;
    store.set_head("other", "newer")?;
    store.publish("unit:lib", "other", "newer")?;
    assert_eq!(store.unit("lib")?["mergedCommit"], "merged");
    assert_eq!(store.unit("lib")?["needsReverify"], false);
    state::toggle(&spec, id, false)?;
    spec.guidance = vec!["second".into(), "new".into()];
    let resumed = Store::claim(&spec, false)?;
    assert_eq!(
        resumed.guidance(Some("lib"), Some("api"))?,
        ["second", "new"]
    );
    Ok(())
}

#[test]
fn concurrent_jit_reservations_commit_once_and_rollback_conflicting_skips() -> Result<()> {
    let (_root, spec) = fixture()?;
    let store = Store::claim(&spec, true)?;
    let mut plan = plan()?;
    store.save_plan(&plan)?;
    let before = revision(&store)?;
    let task: Task = serde_json::from_value(json!({
        "id":"shared","description":"work","sources":["b.ts"],"paths":["app/b.js"]
    }))?;
    let jobs: Vec<_> = plan
        .units
        .drain(..)
        .map(|mut unit| {
            let store = store.clone();
            unit.tasks.push(task.clone());
            thread::spawn(move || {
                let skip = SkippedSource {
                    path: format!("{}.ts", unit.id),
                    reason: "ignored".into(),
                };
                store.save_tasks_with_skips(&unit, &[skip])
            })
        })
        .collect();
    let results: Vec<_> = jobs
        .into_iter()
        .map(|job| job.join().expect("writer thread"))
        .collect();
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(revision(&store)?, before + 1);
    let loaded = store.plan()?.context("plan")?;
    let winner = store.task("shared")?;
    let id = winner["unitId"].as_str().context("unit id")?;
    assert_eq!(loaded.skipped_sources.len(), 1);
    assert_eq!(loaded.skipped_sources[0].path, format!("{id}.ts"));
    let mut invalid = loaded.units[0].clone();
    invalid.tasks[0].id = "app".into();
    assert!(store.save_tasks(&invalid).is_err());
    assert_eq!(store.plan()?.as_ref(), Some(&loaded));
    Ok(())
}
