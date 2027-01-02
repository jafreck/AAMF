use super::*;
use std::path::Path;

#[cfg(unix)]
#[tokio::test]
async fn isolated_commands_preserve_candidates_and_retain_oracle_evidence() -> Result<()> {
    use cadre::{Launch, Policy, Session};
    use std::{fs, sync::Arc};
    let tmp = tempfile::tempdir_in(".")?;
    let root = tmp.path().canonicalize()?;
    let service = if cfg!(target_os = "macos") {
        r#"exec /usr/bin/perl -MSocket -e 'socket(S,AF_UNIX,SOCK_STREAM,0) or die; bind(S,sockaddr_un($ENV{CADRE_SERVICE_peer})) or die; listen(S,1) or die; $|=1; print "READY\n"; accept(C,S)'"#
    } else {
        r#"exec /usr/bin/python3 -I -c 'import os,socket; s=socket.socket(socket.AF_UNIX); s.bind(os.environ["CADRE_SERVICE_peer"]); s.listen(); print("READY",flush=True); s.accept()'"#
    };
    let spec = Spec::parse(
        json!({"name":"verify","source":{"path":"source","languages":"python"},
        "target":{"path":"target","language":"python","commands":{
            "format":{"fix":"echo fixed > edited; echo bad > other","check":"exit 7"},
            "build":"test \"$PIP_NO_INDEX\" = 1 && test -d \"$RAA_SOURCE_PATH\" && echo scratch > output",
            "test":"test -f output && test \"$(cat edited)\" = fixed && test \"$(cat other)\" = original"
        },"oracle":{"command":"test -S \"$CADRE_SERVICE_peer\" || exit 4; echo oracle; exit 3",
            "network":"loopback","timeoutMs":8000,"services":[{"name":"peer","command":service}]}}}),
        &root,
    )?;
    fs::create_dir(&spec.source.path)?;
    fs::create_dir(root.join("work"))?;
    let git = Git::open(&spec, &spec.identity())?;
    let base = git.initial()?;
    let mut policy = Policy {
        root: root.join("work"),
        writable: true,
        ..Default::default()
    };
    policy
        .inputs
        .insert("source".into(), spec.source.path.clone());
    configure(&spec, &mut policy)?;
    let session = Session::builder()
        .policy(policy)
        .repository(spec.target.path.clone())
        .open()
        .await?;
    let lease = Arc::new(session.workspace().private_checkout(base, true).await?);
    let mut edit = Launch::new(
        sandbox::SHELL,
        ["-c", "echo original > edited; echo original > other"],
    );
    edit.network = Some(false);
    let output = session.use_lease(&lease).exec(edit).await?;
    ensure!(output.report.exit_code == Some(0), "fixture write failed");
    let info = lease.clone();
    let result = session
        .run_slot(move |ctx| {
            let spec = spec.clone();
            let lease = info.clone();
            async move {
                let result: Result<_> = async {
                    format(&ctx, &lease, &spec, &["edited".into()]).await?;
                    check(&ctx, &lease, &spec, "workspace", None).await
                }
                .await;
                result.map_err(|e| cadre::Error::Callback(format!("{e:#}")))
            }
        })
        .await;
    let staged = session.use_lease(&lease).stage(&lease.head).await?;
    session.use_lease(&lease).release().await?;
    session.close().await?;
    let checks = result?;
    assert_eq!(checks.len(), 4, "{checks:?}");
    assert_eq!(checks[1]["passed"], true, "{checks:?}");
    assert_eq!(checks[2]["severity"], "advisory");
    assert_eq!(checks[3]["exitCode"], 3);
    let log = Path::new(checks[3]["logDir"].as_str().context("missing log")?);
    assert_eq!(fs::read(log.join("stdout"))?, b"oracle\n");
    assert_eq!(
        git.files(&staged.staged_tree.context("tree")?)?,
        ["edited", "other"]
    );
    tmp.close()?;
    Ok(())
}

#[test]
fn scopes_expand_only_validated_unit_metadata() -> Result<()> {
    let spec = Spec::parse(
        json!({"name":"example","source":{"languages":"py","path":"src"},"target":{"path":"out","language":"rust","oracle":{"command":"compare"}}}),
        Path::new("/workspace"),
    )?;
    let pack = languages::target(&spec)?;
    let unit: Unit =
        serde_json::from_value(json!({"id":"one","root":"src/lib","contract":"build"}))?;
    let mut manifests = BTreeMap::from([(
        "src/lib/Cargo.toml".to_owned(),
        Manifest {
            name: Some("the-lib".into()),
            ..Default::default()
        },
    )]);
    let scoped = Variables::new("unit", Some(&unit), &manifests)?;
    let list = checks(&spec, &pack, &scoped, None);
    assert_eq!(list[0].command, "cargo build -p the-lib");
    assert_eq!(list[2].severity, "advisory");
    assert_eq!(list.len(), 3);
    assert_eq!(
        checks(
            &spec,
            &pack,
            &Variables::new("scaffold", None, &manifests)?,
            None
        )
        .len(),
        1
    );
    let workspace = Variables::new("workspace", None, &manifests)?;
    let full = checks(&spec, &pack, &workspace, None);
    assert_eq!(
        full.iter().map(|check| check.name).collect::<Vec<_>>(),
        ["build", "test", "lint", "format", "oracle"]
    );
    assert_eq!(full[3].severity, "advisory");
    let diagnostic = checks(
        &spec,
        &pack,
        &workspace,
        Some(&Options {
            include_test: Some(false),
            include_oracle: Some(false),
            ..Default::default()
        }),
    );
    assert_eq!(diagnostic.len(), 2);
    manifests.values_mut().next().unwrap().name = Some("unsafe;exit".into());
    assert!(Variables::new("unit", Some(&unit), &manifests).is_err());
    Ok(())
}

#[test]
fn sandbox_bounds_utf8_and_selects_only_matching_services() -> Result<()> {
    let text = format!("first{}last", "😃".repeat(10000));
    let output = sandbox::trim(&text, 4096);
    assert!(output.len() <= 4096 && output.starts_with("first") && output.ends_with("last"));
    let spec = Spec::parse(
        json!({"name":"example","source":{"languages":"py","path":"src"},"target":{"path":"out","language":"python","oracle":{"command":"compare","network":"loopback","services":[
        {"name":"db","command":"db","matchFilters":["sql/*"]},{"name":"http","command":"http","matchFilters":["api"]}]}}}),
        Path::new("/workspace"),
    )?;
    let adapter = languages::target(&spec)?;
    let launch = sandbox::launch(&spec, &adapter, "compare", None, true, Some("sql/one"))?;
    assert_eq!(launch.services, ["db"]);
    assert!(launch.scratch && launch.network == Some(false));
    assert!(sandbox::launch(&spec, &adapter, "compare", None, true, Some("x;exit")).is_err());
    Ok(())
}
