use super::*;
#[cfg(unix)]
use crate::domain::{Plan, SourceRange};
use std::fs;

#[cfg(unix)]
fn flag() -> Arc<AtomicBool> {
    Arc::new(AtomicBool::new(false))
}

fn fixture() -> Result<(tempfile::TempDir, Spec)> {
    let dir = tempfile::Builder::new()
        .prefix(".knowledge-")
        .tempdir_in(".")?;
    let root = dir.path().join("input");
    fs::create_dir_all(root.join("assets/nested"))?;
    fs::write(root.join("assets/nested/icon.bin"), [255, 0])?;
    fs::write(root.join("assets/tools.ts"), "Read only")?;
    fs::write(
        root.join("main.ts"),
        "function a() {}\r\n\r\nfunction b() { a() }\r\n",
    )?;
    fs::write(root.join("extra.ts"), "function c() {}\n")?;
    fs::write(
        root.join("fixture.scip"),
        b"\x12N\n\x07main.ts\
        \x12\x15\n\x03\x00\t\n\x12\x0cs m p v a().\x18\x01\
        \x12\x15\n\x03\x02\t\n\x12\x0cs m p v b().\x18\x01\
        \x12\x15\n\x03\x02\x0f\x10\x12\x0cs m p v a().\x18\x08\
        \x12!\n\x08extra.ts\x12\x15\n\x03\x00\t\n\x12\x0cs m p v c().\x18\x01",
    )?;
    let spec = Spec::parse(
        json!({
            "name":"test","source":{"path":"input","languages":"typescript","entryPoints":["main.ts"],
                "assets":[{"path":"assets/**/*.bin","targetPath":"images"},{"path":"assets/tools.ts"}],
                "indexing":{"indexers":{"typescript":{"command":"cp","args":["fixture.scip","{output}"]}}}},
            "target":{"path":"output","language":"rust"}
        }),
        dir.path(),
    )?;
    Ok((dir, spec))
}

#[test]
fn selection_distinguishes_mirror_inputs_and_assets() -> Result<()> {
    let (dir, mut spec) = fixture()?;
    spec.source.exclude = vec!["extra.ts".into()];
    spec.source.indexing.exclude = vec!["internal/**".into()];
    spec.state_dir = spec.source.path.join("nested/state");
    spec.target.path = spec.source.path.join("nested/output");
    let input = &spec.source.path;
    fs::create_dir(input.join("internal"))?;
    fs::write(input.join("internal/test.ts"), "excluded")?;
    assert_eq!(probe(&spec, true)?["selectedFiles"], 1);
    assert!(!spec.state_dir.exists());
    for root in [&spec.state_dir, &spec.target.path] {
        fs::create_dir_all(root)?;
        fs::write(root.join("generated.ts"), "generated")?;
    }
    let cancel = lore::CancellationToken::new();
    let selected = selection::select(&spec, true, &cancel)?;
    assert_eq!(selected.files, ["main.ts"]);
    assert_eq!(
        selected.deliverables["images/nested/icon.bin"],
        "assets/nested/icon.bin"
    );
    let mirror = dir.path().join("mirror");
    let options = selected.prepare(&spec, input, &mirror, &cancel)?;
    assert!(options.strict && options.run_indexers && !options.respect_gitignore);
    assert!(mirror.join("extra.ts").exists());
    assert!(!mirror.join("internal/test.ts").exists());
    assert!(!mirror.join("nested").exists());
    spec.source.assets[0].path = "missing/**".into();
    assert!(probe(&spec, true).is_err());
    Ok(())
}

#[test]
fn custom_indexers_share_identical_invocations_and_keep_max_timeout() -> Result<()> {
    let (dir, mut spec) = fixture()?;
    let input = &spec.source.path;
    fs::write(input.join("sample.js"), "const a=1")?;
    spec.source.languages.push("javascript".into());
    spec.source.indexing.indexers = serde_json::from_value(json!({
        "typescript":{"command":"missing-indexer-for-probe","args":["{output}"],"timeoutMs":123},
        "javascript":{"command":"missing-indexer-for-probe","args":["{output}"],"timeoutMs":456}
    }))?;
    assert!(probe(&spec, false).is_err());
    let cancel = lore::CancellationToken::new();
    let selected = selection::select(&spec, true, &cancel)?;
    let options = selected.prepare(&spec, input, &dir.path().join("mirror"), &cancel)?;
    assert_eq!(options.indexers.len(), 1);
    assert_eq!(options.indexers[0].languages, ["javascript", "typescript"]);
    assert_eq!(options.timeout, Duration::from_millis(456));
    Ok(())
}

#[test]
fn inline_thresholds_and_literal_brackets() -> Result<()> {
    let mut source = Source {
        root: PathBuf::new(),
        db_path: PathBuf::new(),
        fingerprint: String::new(),
        manifest: String::new(),
        files: (0..20).map(|n| format!("src/[{n}].ts")).collect(),
        lines: BTreeMap::new(),
        deliverables: BTreeMap::new(),
    };
    source.lines = source.files.iter().map(|f| (f.clone(), 250)).collect();
    assert_eq!(expand("src/[1].ts", &source.files)?, ["src/[1].ts"]);
    assert!(source.can_inline_tasks());
    source.lines.insert(source.files[0].clone(), 251);
    assert!(!source.can_inline_tasks());
    source.lines.insert(source.files[0].clone(), 249);
    source.files.push("another.ts".into());
    source.lines.insert("another.ts".into(), 1);
    assert!(!source.can_inline_tasks());
    Ok(())
}

#[tokio::test]
async fn pre_cancelled_never_stages() -> Result<()> {
    let (_dir, spec) = fixture()?;
    let error = bind(&spec, None, Arc::new(AtomicBool::new(true)))
        .await
        .unwrap_err();
    assert!(matches!(
        error.downcast_ref::<lore::Error>(),
        Some(lore::Error::Cancelled)
    ));
    assert!(!spec.state_dir.exists());
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn immutable_reuse_and_drift_on_recapture() -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let (_dir, spec) = fixture()?;
    fs::set_permissions(
        spec.source.path.join("assets/nested/icon.bin"),
        fs::Permissions::from_mode(0o755),
    )?;
    let source = bind(&spec, None, flag()).await?;
    assert_eq!(
        source.read_file("assets/nested/icon.bin")?,
        (vec![255, 0], true)
    );
    assert_eq!(source.files, ["extra.ts", "main.ts"]);
    assert_eq!(source.lines["main.ts"], 3);
    let expected = Some((source.fingerprint.as_str(), source.manifest.as_str()));
    fs::remove_file(spec.source.path.join("fixture.scip"))?;
    fs::write(spec.source.path.join("main.ts"), "changed")?;
    let opened = open_bound(&spec, &source.fingerprint, &source.manifest)?;
    assert_eq!(opened.read_file("main.ts")?, source.read_file("main.ts")?);
    let mut separate = spec.clone();
    separate.state_dir = spec.state_dir.with_file_name("uninitialized");
    assert!(open_bound(&separate, &source.fingerprint, &source.manifest).is_err());
    assert!(!separate.state_dir.exists());
    let reused = bind(&spec, expected, flag()).await?;
    assert_eq!(reused.read_file("main.ts")?, source.read_file("main.ts")?);
    fs::remove_dir_all(&source.root)?;
    assert!(open_bound(&spec, &source.fingerprint, &source.manifest).is_err());
    assert!(!source.root.exists());
    assert!(bind(&spec, expected, flag()).await.is_err());
    assert!(!source.root.exists());
    fs::write(
        spec.source.path.join("main.ts"),
        "function a() {}\r\n\r\nfunction b() { a() }\r\n",
    )?;
    let recaptured = bind(&spec, expected, flag()).await?;
    assert_eq!(recaptured.fingerprint, source.fingerprint);
    fs::remove_file(source.root.join("main.ts"))?;
    fs::write(source.root.join("main.ts"), "tampered")?;
    assert!(source.context(&["main.ts".into()], &[]).is_err());
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn stale_generation_is_rebuilt_but_storage_failures_are_not_overwritten() -> Result<()> {
    let (_dir, spec) = fixture()?;
    let source = bind(&spec, None, flag()).await?;
    let expected = Some((source.fingerprint.as_str(), source.manifest.as_str()));
    let main = spec.source.path.join("main.ts");
    let original = fs::read(&main)?;
    fs::write(&main, [original.as_slice(), b"\n"].concat())?;
    let other = bind(&spec, None, flag()).await?;
    fs::rename(&other.db_path, &source.db_path)?;
    assert!(open_bound(&spec, &source.fingerprint, &source.manifest).is_err());
    assert!(bind(&spec, expected, flag()).await.is_err());
    fs::write(main, original)?;
    let rebuilt = bind(&spec, expected, flag()).await?;
    assert_eq!(rebuilt.fingerprint, source.fingerprint);
    fs::remove_file(&source.db_path)?;
    fs::write(&source.db_path, b"not a database")?;
    assert!(bind(&spec, expected, flag()).await.is_err());
    assert_eq!(fs::read(&source.db_path)?, b"not a database");
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn partition_derives_split_dependencies_and_preserves_jit_skips() -> Result<()> {
    let (_dir, spec) = fixture()?;
    let source = bind(&spec, None, flag()).await?;
    let mut plan: Plan = serde_json::from_value(json!({"architecture":"library","units":[
        {"id":"a","root":"a","contract":"A","ranges":[{"path":"main.ts","start":1,"end":1}]},
        {"id":"b","root":"b","contract":"B","sources":["*.ts"],"ranges":[{"path":"main.ts","start":3,"end":3}]}
    ]}))?;
    validate(&spec, &source, &mut plan)?;
    assert_eq!(plan.units[1].depends_on, ["a"]);
    assert_eq!(plan.units[1].source_lines, 2);
    let context = source.context(&plan.units[0].sources, &plan.units[0].ranges)?;
    assert_eq!(context["files"][0]["text"], "function a() {}\r\n");
    let mut large = plan.units[0].clone();
    large.source_lines = 4001;
    let structural = source.unit_context(&large)?;
    assert!(structural["files"][0].get("text").is_none());
    assert_eq!(
        structural["files"][0]["declarations"],
        context["files"][0]["declarations"]
    );
    assert_eq!(
        context["files"][0]["declarations"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let mut overlap = plan.clone();
    overlap.units[0].ranges[0].end = 3;
    assert!(validate(&spec, &source, &mut overlap).is_err());
    let mut gap = plan.clone();
    gap.units[1].ranges[0].end = 2;
    gap.units[1].ranges[0].start = 2;
    assert!(validate(&spec, &source, &mut gap).is_err());
    let tasks = serde_json::from_value(
        json!([{"id":"write-b","description":"B","sources":["main.ts"],
        "ranges":[{"path":"main.ts","start":3,"end":3}],"paths":["b/lib.rs"]}]),
    )?;
    let skipped = serde_json::from_value(json!([{"path":"extra.*","reason":"unreferenced"}]))?;
    expand_unit(&spec, &source, &mut plan, "b", tasks, skipped)?;
    assert_eq!(plan.skipped_sources[0].path, "extra.ts");
    assert_eq!(plan.units[1].source_lines, 1);
    assert_eq!(plan.units[1].sources, ["main.ts"]);
    let original = plan.clone();
    let duplicate = serde_json::from_value(
        json!([{"id":"write-b","description":"A","sources":["main.ts"],
        "ranges":[{"path":"main.ts","start":1,"end":1}],"paths":["a/lib.rs"]}]),
    )?;
    assert!(expand_unit(&spec, &source, &mut plan, "a", duplicate, Vec::new()).is_err());
    assert_eq!(plan, original);
    let mut invalid = plan.clone();
    invalid.units[1].tasks[0].ranges = vec![SourceRange {
        path: "main.ts".into(),
        start: 1,
        end: 3,
    }];
    assert!(validate(&spec, &source, &mut invalid).is_err());
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn strict_index_requires_every_document() -> Result<()> {
    let (_dir, spec) = fixture()?;
    fs::write(spec.source.path.join("unindexed.ts"), "function x() {}")?;
    assert!(bind(&spec, None, flag()).await.is_err());
    assert_eq!(fs::read_dir(spec.state_dir.join("snapshots"))?.count(), 0);
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn inline_task_ownership_requires_order_and_rejects_reserved_paths() -> Result<()> {
    let (_dir, spec) = fixture()?;
    let source = bind(&spec, None, flag()).await?;
    let mut plan: Plan = serde_json::from_value(json!({"architecture":"library","units":[
        {"id":"all","root":".","contract":"A","tasks":[
            {"id":"a","description":"A","sources":["main.ts"],"paths":["src/lib.rs"]},
            {"id":"b","description":"B","sources":["extra.ts"],"paths":["src/lib.rs"]}
        ]}
    ]}))?;
    assert!(validate(&spec, &source, &mut plan).is_err());
    plan.units[0].tasks[1].depends_on.push("a".into());
    validate(&spec, &source, &mut plan)?;
    assert_eq!(plan.units[0].sources, source.files);
    assert_eq!(plan.units[0].source_lines, 4);
    for forbidden in ["images/nested/icon.bin", "target/debug/output"] {
        let mut invalid = plan.clone();
        invalid.units[0].tasks[1].paths = vec![forbidden.into()];
        assert!(validate(&spec, &source, &mut invalid).is_err());
    }
    plan.units[0].tasks[0].depends_on.push("b".into());
    assert!(validate(&spec, &source, &mut plan).is_err());
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn community_ownership_normalizes_and_respects_size_limits() -> Result<()> {
    let (_dir, mut spec) = fixture()?;
    let source = bind(&spec, None, flag()).await?;
    let overview = source.overview()?;
    let clusters = overview["communities"]["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|node| &node["id"])
        .collect::<Vec<_>>();
    let mut plan: Plan = serde_json::from_value(json!({"architecture":"library","units":[
        {"id":"all","root":".","contract":"A","clusters":clusters}
    ]}))?;
    spec.planning.max_unit_files = 1;
    assert!(validate(&spec, &source, &mut plan).is_err());
    spec.planning.max_unit_files = 2;
    validate(&spec, &source, &mut plan)?;
    assert_eq!(plan.units[0].sources, source.files);
    assert!(plan.units[0].clusters.is_empty());
    spec.planning.max_unit_lines = 1;
    assert!(validate(&spec, &source, &mut plan).is_err());
    Ok(())
}
