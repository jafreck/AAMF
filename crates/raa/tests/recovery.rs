use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

use anyhow::{Context, Result, bail};
use raa::{
    config::Spec,
    domain::{Plan, PlanPatch},
    recovery::{patch, preserved, preview, rewind, undo},
    state::Store,
    workspace::Git,
};
use serde_json::json;

struct Run {
    spec: Spec,
    store: Store,
    git: Git,
    base: String,
}

impl Run {
    fn new(root: &Path) -> Result<Self> {
        fs::create_dir(root.join("src"))?;
        let spec = Spec::parse(
            json!({
                "name":"recovery", "source":{"path":"src","languages":["rust"]},
                "target":{"path":"dst","language":"rust"}
            }),
            root,
        )?;
        fs::create_dir_all(&spec.state_dir)?;
        let store = Store::claim(&spec, true)?;
        let git = Git::open(&spec, &store.run_id)?;
        let base = git.initial()?;
        let tree = git.tree(&base)?;
        store.publish("init", &base, &tree)?;
        let plan: Plan = serde_json::from_value(json!({
            "architecture":"independent units",
            "units":[
                {"id":"a","root":"a","contract":"first","sources":["a.rs"]},
                {"id":"b","root":"b","contract":"second","sources":["b.rs"],"tasks":[
                    {"id":"drop","description":"first","sources":["b.rs"],"paths":["b/drop"]},
                    {"id":"keep","description":"second","sources":["b.rs"],"paths":["b/keep"]},
                    {"id":"empty","description":"empty","sources":["b.rs"],"paths":["b/empty"]},
                    {"id":"child","description":"third","sources":["b.rs"],"paths":["b/drop"],"dependsOn":["drop"]}
                ]},
                {"id":"app","root":"app","contract":"consumer","dependsOn":["b"]},
                {"id":"leaf","root":"leaf","contract":"consumer","dependsOn":["app"]},
                {"id":"idle","root":"idle","contract":"independent"}
            ],
            "skippedSources":[{"path":"notes/foo.rs","reason":"notes"}]
        }))?;
        store.save_plan(&plan)?;
        for name in ["plan", "skeleton"] {
            store.publish(name, &base, &tree)?;
        }
        Ok(Self {
            spec,
            store,
            git,
            base,
        })
    }

    fn commit(&self, parent: &str, path: &str, value: &str, trailers: &str) -> Result<String> {
        fs::write(self.spec.source.path.join("asset"), value)?;
        let files = BTreeMap::from([(path.to_owned(), "asset".to_owned())]);
        let changed = self.git.assets(parent, &self.spec.source.path, &files)?;
        let message = format!(
            "Change {path}\n\nRAA-Run: {}\nRAA-Attempt: 7\n{trailers}",
            self.store.run_id
        );
        self.git
            .commit_tree(&self.git.tree(&changed)?, parent, &message)
    }

    fn publish(&self, id: &str, base: &str, tip: &str) -> Result<()> {
        let tree = self.git.tree(tip)?;
        self.store
            .set_unit(id, "running", Some(base), Some((tip, &tree)))?;
        let merge = self.git.commit_tree(
            &tree,
            base,
            &format!("Integrate\n\nRAA-Unit: {id}\nRAA-Kind: merge"),
        )?;
        self.store.publish(&format!("unit:{id}"), &merge, &tree)
    }
}

async fn unexpected_conflict(_: String, paths: Vec<String>, _: String) -> Result<String> {
    bail!("Unexpected conflict: {paths:?}")
}

#[tokio::test]
async fn undo_remaps_siblings_and_empty_commits_across_subsequent_undos() -> Result<()> {
    let root = tempfile::tempdir_in(".")?;
    let run = Run::new(root.path())?;
    let (store, git) = (&run.store, &run.git);
    let a = run.commit(&run.base, "a/file", "a", "RAA-Unit: a\nRAA-Kind: task")?;
    run.publish("a", &run.base, &a)?;
    let base = store.head()?.context("head")?;
    let mut branch = base.clone();
    for (task, path, value) in [
        ("drop", "b/drop", "bad"),
        ("keep", "b/keep", "kept"),
        ("empty", "b/keep", "kept"),
    ] {
        let tip = run.commit(
            &branch,
            path,
            value,
            &format!("RAA-Kind: task\nRAA-Unit: b\nRAA-Task: {task}"),
        )?;
        store.set_task(task, "done", Some(&branch), Some(&tip))?;
        branch = tip;
    }
    run.publish("b", &base, &branch)?;
    let head = store.head()?.context("head")?;
    store.publish("unit:idle", &head, &git.tree(&head)?)?;
    let final_tip = run.commit(&head, "final", "repair", "RAA-Kind: finalize")?;
    store.publish("final", &final_tip, &git.tree(&final_tip)?)?;
    git.reconcile(&store.refs()?)?;
    let result = undo(store, git, "unit:a", unexpected_conflict).await?;
    assert!(
        result["archiveRef"]
            .as_str()
            .is_some_and(|r| r.contains("/archive/undo-"))
    );
    assert_eq!(store.checkpoint("final")?, None);
    assert_eq!(store.checkpoint("unit:idle")?, store.head()?);
    assert_eq!(store.checkpoint("unit:b")?, store.head()?);
    assert_eq!(store.unit("b")?["baseCommit"], run.base);
    assert_eq!(
        git.files(&store.head()?.context("head")?)?,
        ["b/drop", "b/keep"]
    );

    let before = store.refs()?;
    let impact = preview(&run.spec, "drop")?;
    assert_eq!(impact["invalidatedUnits"], json!(["b", "app", "leaf"]));
    assert_eq!(impact["invalidatedTasks"], json!(["drop", "child"]));
    assert_eq!(impact["preservedTasks"], json!(["keep", "empty"]));
    assert_eq!(store.refs()?, before);
    let result = undo(store, git, "task:drop", unexpected_conflict).await?;
    for (key, value) in impact.as_object().context("impact")? {
        assert_eq!(&result[key], value);
    }
    let refs = store.refs()?;
    let tip = &refs["units/b"];
    assert_eq!(refs["head"], run.base);
    assert_eq!(git.files(tip)?, ["b/keep"]);
    assert_eq!(store.task("drop")?["status"], "pending");
    let history = git.commits(&run.base, tip)?;
    assert_eq!(history.len(), 2);
    assert_eq!(history[1].task.as_deref(), Some("empty"));
    assert!(history[1].message.contains("RAA-Attempt: 7"));
    assert_eq!(git.tree(&history[0].oid)?, git.tree(tip)?);
    assert_eq!(store.task("keep")?["baseCommit"], run.base);
    assert_eq!(store.task("empty")?["baseCommit"], history[0].oid);
    assert_eq!(store.task("empty")?["commitSha"], *tip);
    Ok(())
}

#[tokio::test]
async fn conflict_failure_leaves_accepted_state_and_resolution_requires_reverification()
-> Result<()> {
    let root = tempfile::tempdir_in(".")?;
    let run = Run::new(root.path())?;
    let (store, git) = (&run.store, &run.git);
    let a = run.commit(&run.base, "shared", "a", "RAA-Unit: a\nRAA-Kind: task")?;
    run.publish("a", &run.base, &a)?;
    let base = store.head()?.context("head")?;
    let b = run.commit(
        &base,
        "shared",
        "b",
        "RAA-Unit: b\nRAA-Task: keep\nRAA-Kind: task",
    )?;
    run.publish("b", &base, &b)?;
    let before = store.refs()?;
    git.reconcile(&before)?;
    assert!(undo(store, git, "a", unexpected_conflict).await.is_err());
    assert_eq!(store.refs()?, before);
    let resolve = |candidate: String, paths: Vec<String>, id: String| {
        assert_eq!(paths, ["shared"]);
        assert_eq!(id, "b");
        std::future::ready(run.commit(&candidate, "shared", "resolved", "RAA-Kind: conflict"))
    };
    let result = undo(store, git, "a", resolve).await?;
    assert_eq!(result["conflictResolved"], json!(["b", "keep"]));
    assert_eq!(store.unit("b")?["needsReverify"], true);
    let refs = store.refs()?;
    for suffix in ["head", "units/b"] {
        assert_eq!(git.read(&refs[suffix], "shared")?, b"resolved");
        let commits = git.commits(&run.base, &refs[suffix])?;
        assert_eq!(commits.len(), 1);
        assert_eq!(commits[0].unit.as_deref(), Some("b"));
    }
    Ok(())
}

#[test]
fn rewind_uses_publication_order_and_replan_preserves_only_independent_work() -> Result<()> {
    let root = tempfile::tempdir_in(".")?;
    let run = Run::new(root.path())?;
    let (store, git) = (&run.store, &run.git);
    let tree = git.tree(&run.base)?;
    for name in ["unit:idle", "unit:a", "unit:b", "final"] {
        store.publish(name, &run.base, &tree)?;
    }
    git.reconcile(&store.refs()?)?;
    assert!(rewind(store, git, "final").is_err());
    let result = rewind(store, git, "unit:a")?;
    assert_eq!(result["discardedCheckpoints"], json!(["unit:b", "final"]));
    assert_eq!(store.unit("idle")?["status"], "done");
    assert_eq!(store.unit("b")?["status"], "pending");
    let plan = store.plan()?.context("plan")?;
    let mut update = PlanPatch {
        remove_units: vec!["a".into()],
        ..Default::default()
    };
    assert!(patch(store, &plan, update.clone()).is_err());
    update.remove_units.clear();
    let mut changed = plan.units[1].clone();
    changed.contract = "changed".into();
    update.units.push(changed);
    update.remove_skipped_sources.push("notes/*.rs".into());
    let next = patch(store, &plan, update)?;
    assert!(next.skipped_sources.is_empty());
    let done = BTreeSet::from(["a".to_owned(), "idle".to_owned()]);
    assert_eq!(preserved(&plan, &next, &done)?, done);
    assert_eq!(store.plan()?, Some(plan));
    rewind(store, git, "init")?;
    assert_eq!(store.plan()?, None);
    assert_eq!(store.checkpoint("plan")?, None);
    Ok(())
}
