use super::*;
use crate::config::DependencyPolicy;
use serde_json::json;

fn fixture() -> Result<Spec> {
    Spec::parse(
        json!({"name":"fixtures","source":{"path":"src","languages":["rs","rust"]},"target":{"language":"rs","path":"out"}}),
        Path::new("/workspace"),
    )
}

#[test]
fn index_hooks_relocate_native_commands_and_enable_selected_maven_profiles() -> Result<()> {
    use std::fs;
    let work = tempfile::tempdir_in(".")?;
    let root = work.path().canonicalize()?;
    let spec = Spec::parse(
        json!({"name":"hooks","source":{"path":"src","languages":["cpp","java"]},
        "target":{"path":"out","language":"rust"}}),
        &root,
    )?;
    let src = &spec.source.path;
    let mirror = root.join("mirror");
    fs::create_dir_all(src.join("build"))?;
    fs::create_dir_all(src.join("test"))?;
    fs::write(src.join("test/A.java"), "")?;
    fs::create_dir_all(mirror.join(".mvn"))?;
    fs::write(src.join("x.cpp"), "")?;
    fs::write(
        src.join("pom.xml"),
        "<project><profiles><profile><id>tests</id><modules><module>test</module></modules></profile><profile><id>other</id><modules><module>lib</module></modules></profile></profiles></project>",
    )?;
    fs::write(mirror.join(".mvn/maven.config"), "-B\n")?;
    let db = src.join("build/compile_commands.json");
    fs::write(
        &db,
        serde_json::to_vec(
            &json!([{"file":"x.cpp","directory":src,"arguments":["clang","@args"]}]),
        )?,
    )?;
    let indexers = [lore::ScipIndexerSpec {
        languages: vec!["cpp".into(), "java".into()],
        requires_compdb: true,
        ..Default::default()
    }];
    let files = vec!["x.cpp".into(), "test/A.java".into()];
    assert!(prepare_index(&spec, &files, &indexers, None).is_err());
    fs::write(
        &db,
        serde_json::to_vec(
            &json!([{"file":"x.cpp","directory":src,"command":format!("clang '-I{}/headers' x.cpp",src.display())}]),
        )?,
    )?;
    prepare_index(&spec, &files, &indexers, Some(&mirror))?;
    let database: serde_json::Value =
        serde_json::from_reader(fs::File::open(mirror.join("compile_commands.json"))?)?;
    assert_eq!(database[0]["file"], json!(mirror.join("x.cpp")));
    assert_eq!(
        database[0]["arguments"][1],
        format!("-I{}", mirror.join("headers").display())
    );
    assert_eq!(
        fs::read_to_string(mirror.join(".mvn/maven.config"))?,
        "-B\n-Ptests\n"
    );
    work.close()?;
    Ok(())
}

#[test]
fn builtins_expose_only_supported_capabilities() -> Result<()> {
    let spec = fixture()?;
    let mut ids = BTreeSet::new();
    for pack in packs::builtins() {
        assert!(ids.insert(pack.id.clone()));
        let id = pack.id.as_str();
        for alias in &pack.aliases {
            assert_eq!(language(&spec, alias)?.id, id);
        }
        assert!(pack.commands.test.is_some() && !pack.extensions.is_empty());
        assert_eq!(
            pack.scip.is_some(),
            !matches!(
                id,
                "objective-c" | "zig" | "elixir" | "haskell" | "swift" | "lua" | "r"
            )
        );
        assert_eq!(
            pack.manifests.is_some(),
            matches!(
                id,
                "csharp"
                    | "java"
                    | "scala"
                    | "kotlin"
                    | "php"
                    | "rust"
                    | "python"
                    | "go"
                    | "typescript"
                    | "javascript"
            )
        );
        assert_eq!(pack.compdb.is_some(), matches!(id, "c" | "cpp"));
        assert_eq!(pack.commands.lint.is_some(), matches!(id, "rust" | "go"));
    }
    assert_eq!(ids.len(), 21);
    assert_eq!(sources(&spec)?.len(), 1);
    Ok(())
}

#[test]
fn overrides_replace_units_and_aliases_without_leaking_capabilities() -> Result<()> {
    let mut spec = fixture()?;
    spec.languages = serde_json::from_value(json!({
        "rs":{"aliases":["oxide"],"build":"compile","cacheEnv":{"CARGO_HOME":"cargo-local"}},
        "custom":{"aliases":["x"],"extensions":[".x","x","foo.x"],"ignorePatterns":["bin/","/build/*.map"], "lockfiles":["custom.lock"]}
    }))?;
    spec.target.commands = serde_json::from_value(json!({"test":false,"format":"polish"}))?;
    let pack = target(&spec)?;
    assert_eq!(language(&spec, "OXIDE")?.id, "rust");
    assert!(!pack.shared_cache.contains_key("CARGO_HOME"));
    assert!(matches!(
        pack.commands.build,
        Some(ScopedCommand::Command { unit: None, .. })
    ));
    assert!(pack.commands.test.is_none());
    assert!(matches!(
        pack.commands.format,
        Some(FormatCommand::Command { check: None, .. })
    ));
    let custom = language(&spec, "x")?;
    assert_eq!(custom.extensions, [".x", ".foo.x"]);
    assert!(custom.ignored("pkg/bin/a") && custom.ignored("build/a.map"));
    assert!(!custom.ignored("pkg/bin") && !custom.ignored("pkg/build/a.map"));
    assert!(custom.is_lockfile("app/custom.lock") && custom.scip.is_none());
    spec.languages.insert("rust".into(), Default::default());
    assert!(target(&spec).is_err());
    Ok(())
}

#[test]
fn workspace_exemptions_require_real_local_packages() -> Result<()> {
    let spec = fixture()?;
    for (id, root, manifest, member, other) in [
        (
            "rust",
            "Cargo.toml",
            "[workspace.dependencies]\ncore={package='my-core',path='core'}",
            "core/Cargo.toml",
            "[package]\nname='my_core'\n[dependencies]\ncore.workspace=true",
        ),
        (
            "node",
            "package.json",
            r#"{"name":"root","workspaces":["packages/*"]}"#,
            "packages/child/package.json",
            r#"{"name":"child","dependencies":{"local":"workspace:child@*"}} "#,
        ),
        (
            "python",
            "pyproject.toml",
            "[tool.poetry.dependencies]\nMy_Core={path='core'}",
            "core/pyproject.toml",
            "[project]\nname='my-core'",
        ),
        (
            "go",
            "go.mod",
            "module main\nrequire (\n `example/core` v1\n)\nreplace example/core => ./core",
            "core/go.mod",
            "module \"example/core\"",
        ),
    ] {
        let pack = language(&spec, id)?;
        let parser = pack.manifests.unwrap();
        let mut parsed = BTreeMap::from([
            (root.to_owned(), parser.parse(root, manifest)?),
            (member.to_owned(), parser.parse(member, other)?),
        ]);
        check_dependencies(&DependencyPolicy::None, &pack, &parsed)?;
        parsed.get_mut(member).unwrap().name = Some("wrong".into());
        assert!(
            check_dependencies(&DependencyPolicy::None, &pack, &parsed).is_err(),
            "{id}"
        );
    }
    Ok(())
}

#[test]
fn deny_checks_real_names_and_nested_sections() -> Result<()> {
    let spec = fixture()?;
    for (id, path, text, denied) in [
        (
            "php",
            "composer.json",
            r#"{"require-dev":{"org/lib":"*","php":"*"}} "#,
            "org/lib",
        ),
        (
            "cs",
            "lib.csproj",
            r#"<Project><ItemGroup><PackageReference Update="Lib"/></ItemGroup></Project>"#,
            "lib",
        ),
        (
            "java",
            "pom.xml",
            "<project><dependency><artifactId>lib</artifactId></dependency></project>",
            "lib",
        ),
        (
            "rs",
            "Cargo.toml",
            "[package]\nname='app'\n[target.x.dev-dependencies]\nfake={package='bad_lib',version='1'}",
            "bad-lib",
        ),
        (
            "ts",
            "package.json",
            r#"{"optionalDependencies":{"innocent":"npm:@vendor/bad@2"}}"#,
            "@vendor/bad",
        ),
        (
            "py",
            "pyproject.toml",
            "[dependency-groups]\ndev=['Bad_Lib>=2']",
            "bad.lib",
        ),
        (
            "py",
            "requirements-test.txt",
            "--no-deps\n# test\nlib==2",
            "lib",
        ),
    ] {
        let pack = language(&spec, id)?;
        let parsed = BTreeMap::from([(path.into(), pack.manifests.unwrap().parse(path, text)?)]);
        assert!(
            check_dependencies(&DependencyPolicy::Deny(vec![denied.into()]), &pack, &parsed)
                .is_err()
        );
        check_dependencies(
            &DependencyPolicy::Allow(vec![denied.into()]),
            &pack,
            &parsed,
        )?;
    }
    assert!(
        check_dependencies(
            &DependencyPolicy::None,
            &language(&spec, "r")?,
            &BTreeMap::new()
        )
        .is_err()
    );
    Ok(())
}
