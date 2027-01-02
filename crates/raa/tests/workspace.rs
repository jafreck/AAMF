use anyhow::{Result, ensure};
#[cfg(unix)]
use cadre::{Launch, Policy, Session};
use raa::config::Spec;
use raa::workspace::{Git, Locks, session_locked};
use serde_json::json;
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::process::Command;
use tempfile::TempDir;

fn fixture() -> Result<(TempDir, Spec)> {
    let root = tempfile::tempdir_in(std::env::current_dir()?)?;
    fs::create_dir(root.path().join("source"))?;
    let spec = Spec::parse(
        json!({
            "name": "workspace",
            "stateDir": "state",
            "source": {"path":"source","languages":["typescript"]},
            "target": {"path":"target","language":"javascript"}
        }),
        root.path(),
    )?;
    Ok((root, spec))
}

fn git(spec: &Spec, args: &[&str]) -> Result<String> {
    let out = Command::new("git")
        .current_dir(&spec.target.path)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .args(args)
        .output()?;
    ensure!(
        out.status.success(),
        "git {}: {}",
        args[0],
        String::from_utf8_lossy(&out.stderr)
    );
    Ok(String::from_utf8(out.stdout)?
        .trim_end_matches('\n')
        .to_owned())
}

fn asset(git: &Git, snapshot: &Path, parent: &str, name: &str, contents: &[u8]) -> Result<String> {
    fs::write(snapshot.join("asset"), contents)?;
    git.assets(
        parent,
        snapshot,
        &BTreeMap::from([(name.into(), "asset".into())]),
    )
}

#[cfg(unix)]
#[tokio::test]
async fn private_lease_exports_binary_and_mode_without_checkout_changes() -> Result<()> {
    let (root, mut spec) = fixture()?;
    assert_eq!(
        raa::workspace::preflight(&spec)?["initializationRequired"],
        true
    );
    assert!(!spec.target.path.exists() && !spec.state_dir.exists());
    let primary = Git::open(&spec, "private")?;
    let initial = primary.initial()?;
    let base = asset(
        &primary,
        &spec.source.path,
        &initial,
        "dist/tracked",
        b"preserved",
    )?;
    let linked = root.path().join("linked");
    git(
        &spec,
        &[
            "worktree",
            "add",
            "--detach",
            linked.to_str().unwrap(),
            &base,
        ],
    )?;
    spec.target.path = linked;
    let repo = Git::open(&spec, "private")?;
    let branches = root.path().join("branches");
    fs::create_dir(&branches)?;
    let session = Session::builder()
        .repository(repo.repository()?)
        .policy(Policy {
            root: branches.clone(),
            writable: true,
            ..Default::default()
        })
        .open()
        .await?;
    let lease = session.workspace().private_checkout(&base, true).await?;
    assert_eq!(
        repo.capture(&session, &lease, &base, "empty", &spec)
            .await?,
        base
    );
    let target = session.use_lease(&lease);
    let script = r#"printf '\377\000x' > 'file with spaces'
chmod +x 'file with spaces'
echo dirty > dist/tracked
echo build > dist/out"#;
    let edit = target.exec(Launch::new("/bin/sh", ["-ec", script])).await?;
    assert_eq!(edit.report.exit_code, Some(0));
    let result = repo
        .capture(&session, &lease, &base, "task\n\nRAA-Task: first", &spec)
        .await;
    target.release().await?;
    session.close().await?;
    let head = result?;
    assert_eq!(repo.read(&head, "file with spaces")?, b"\xff\0x");
    assert_eq!(repo.read(&head, "dist/tracked")?, b"preserved");
    assert_eq!(repo.changed(&base, &head)?, ["file with spaces"]);
    assert!(git(&spec, &["ls-tree", &head, "file with spaces"])?.starts_with("100755 blob "));
    assert!(git(&spec, &["for-each-ref", "refs/cadre/candidates"])?.is_empty());
    assert_eq!(fs::read_dir(branches)?.count(), 0);
    repo.export(&head, "refs/heads/delivery", None)?;
    assert_eq!(git(&spec, &["rev-parse", "refs/heads/delivery"])?, head);
    assert_eq!(git(&spec, &["status", "--porcelain"])?, "");
    assert_eq!(repo.initial()?, base);
    assert_eq!(primary.initial()?, initial);
    Ok(())
}

#[test]
fn normalization_rejects_links_and_gitlinks_in_sha256_targets() -> Result<()> {
    let (_root, spec) = fixture()?;
    fs::create_dir_all(&spec.target.path)?;
    git(
        &spec,
        &["init", "-q", "--object-format=sha256", "--template="],
    )?;
    let repo = Git::open(&spec, "modes")?;
    let initial = repo.initial()?;
    let base = asset(&repo, &spec.source.path, &initial, "entry", b"regular")?;
    let blob = git(&spec, &["rev-parse", &format!("{base}:entry")])?;
    for (mode, oid) in [("120000", &blob), ("160000", &base)] {
        git(
            &spec,
            &["update-index", "--add", "--cacheinfo", mode, oid, "entry"],
        )?;
        let tree = git(&spec, &["write-tree"])?;
        let candidate = repo.commit_tree(&tree, &base, "changed type")?;
        assert!(repo.normalize(&base, &candidate, "task", &spec).is_err());
    }
    assert_eq!(repo.read(&base, "entry")?, b"regular");
    Ok(())
}

#[test]
fn first_parent_replay_preserves_siblings_trailers_and_empty_changes() -> Result<()> {
    let (_root, spec) = fixture()?;
    let repo = Git::open(&spec, "replay")?;
    let base = repo.initial()?;
    let first = asset(&repo, &spec.source.path, &base, "one", b"one\n")?;
    let second = asset(&repo, &spec.source.path, &first, "two", b"two\n")?;
    let message = "Siblings\n\nRAA-Unit: u\nRAA-Task: t\nRAA-Kind: task";
    let tip = repo.commit_tree(&repo.tree(&second)?, &first, message)?;
    let history = repo.commits(&base, &tip)?;
    assert_eq!(history.len(), 2);
    let sibling = &history[1];
    assert_eq!(sibling.unit.as_deref(), Some("u"));
    assert_eq!(sibling.task.as_deref(), Some("t"));
    assert_eq!(sibling.kind.as_deref(), Some("task"));
    let (replayed, conflicts) =
        repo.merge(&sibling.parent, &base, &sibling.oid, &sibling.message)?;
    assert!(conflicts.is_empty());
    assert_eq!(repo.files(&replayed)?, ["two"]);
    let (empty, conflicts) = repo.merge(&first, &replayed, &tip, message)?;
    assert!(conflicts.is_empty());
    assert_eq!(repo.parent(&empty)?, replayed);
    assert!(repo.changed(&replayed, &empty)?.is_empty());
    assert_eq!(
        repo.commits(&replayed, &empty)?[0].task.as_deref(),
        Some("t")
    );
    let divergent = asset(&repo, &spec.source.path, &base, "two", b"different\n")?;
    let (conflict, files) = repo.merge(&base, &replayed, &divergent, "conflict")?;
    assert_eq!(files, ["two"]);
    assert!(repo.diff_file(&base, &conflict, "two")?.contains("<<<<<<<"));
    Ok(())
}

#[test]
fn reconciliation_validates_all_objects_and_keeps_archives_and_other_runs() -> Result<()> {
    let (_root, spec) = fixture()?;
    let repo = Git::open(&spec, "repair")?;
    let old = repo.initial()?;
    let new = asset(&repo, &spec.source.path, &old, "one", b"new")?;
    repo.set_ref("head", &old)?;
    repo.set_ref("units/stale", &old)?;
    let archive = repo.archive("units/stale", "undo")?.unwrap();
    Git::open(&spec, "other")?.set_ref("head", &old)?;
    let mut desired = BTreeMap::from([
        ("head".into(), new.clone()),
        ("checkpoints/unit/id".into(), "1".repeat(old.len())),
    ]);
    assert!(repo.reconcile(&desired).is_err());
    assert_eq!(git(&spec, &["rev-parse", "refs/raa/repair/head"])?, old);
    desired.insert("checkpoints/unit/id".into(), new.clone());
    repo.reconcile(&desired)?;
    assert_eq!(git(&spec, &["rev-parse", "refs/raa/repair/head"])?, new);
    assert_eq!(
        git(&spec, &["rev-parse", "refs/raa/repair/checkpoints/unit/id"])?,
        new
    );
    assert_eq!(git(&spec, &["rev-parse", &archive])?, old);
    assert_eq!(git(&spec, &["rev-parse", "refs/raa/other/head"])?, old);
    assert!(repo.archive("units/stale", "missing")?.is_none());
    repo.export(&old, "refs/heads/delivery", None)?;
    assert!(
        repo.export(&new, "refs/heads/delivery", Some(&new))
            .is_err()
    );
    repo.export(&new, "refs/heads/delivery", Some(&old))?;
    git(
        &spec,
        &["symbolic-ref", "refs/heads/alias", "refs/heads/delivery"],
    )?;
    assert!(repo.export(&old, "refs/heads/alias", None).is_err());
    assert!(repo.export(&old, "refs/heads/main", None).is_err());
    Ok(())
}

#[test]
fn locks_cover_uninitialized_and_linked_targets_across_state_directories() -> Result<()> {
    let (root, spec) = fixture()?;
    let mut other = spec.clone();
    other.state_dir = root.path().join("second");
    assert!(!session_locked(&spec)?);
    let held = Locks::acquire(&spec)?;
    assert!(session_locked(&spec)?);
    assert!(Locks::acquire(&other).is_err());
    let repo = Git::open(&spec, "locks")?;
    let base = repo.initial()?;
    other.target.path = root.path().join("linked");
    git(
        &spec,
        &[
            "worktree",
            "add",
            "-b",
            "linked",
            other.target.path.to_str().unwrap(),
            &base,
        ],
    )?;
    assert!(Locks::acquire(&other).is_err());
    assert!(repo.export(&base, "refs/heads/linked", None).is_err());
    assert_eq!(Git::read_only(&other, "linked")?.initial()?, base);
    drop(held);
    assert!(!session_locked(&spec)?);
    let _next = Locks::acquire(&other)?;
    Ok(())
}
