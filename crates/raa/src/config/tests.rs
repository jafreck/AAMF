use super::*;

fn minimal() -> Value {
    json!({"name": "demo", "source": {"path": "./src", "languages": "python"}, "target": {"path": "./out", "language": "rust"}})
}

fn parse(value: Value) -> Result<Spec> {
    Spec::parse(value, Path::new("/workspace"))
}

#[test]
fn input_schema_matches_the_reference_fields_and_defaults() -> Result<()> {
    fn compare(wire: &Value, generated: &Value) {
        if let Some(properties) = wire["properties"].as_object() {
            let actual = generated["properties"].as_object().unwrap();
            assert_eq!(actual.len(), properties.len());
            assert_eq!(generated["required"], wire["required"]);
            assert_eq!(
                generated["additionalProperties"],
                wire["additionalProperties"]
            );
            for (name, expected) in properties {
                assert_eq!(actual[name]["default"], expected["default"], "{name}");
                compare(expected, &actual[name]);
            }
        }
        for key in ["items", "additionalProperties"] {
            if wire[key].is_object() {
                compare(&wire[key], &generated[key]);
            }
        }
        if let Some(variants) = generated["anyOf"].as_array() {
            let expected = wire["anyOf"].as_array().unwrap();
            assert_eq!(variants.len(), expected.len());
            for (expected, variant) in expected.iter().zip(variants) {
                compare(expected, variant);
            }
        }
    }
    let reference = serde_json::from_str(include_str!("../../../../config.schema.json"))?;
    compare(&reference, &schema());
    Ok(())
}

#[test]
fn identity_uses_only_the_canonical_run_paths_and_name() -> Result<()> {
    let first = parse(minimal())?;
    let mut v = minimal();
    v["source"]["path"] = json!("ignored/../src");
    v["agents"] = json!({"runtime":"copilot", "concurrency": 8, "models": {"default": "v1", "reviewer": {"context": null}}});
    v["guidance"] = json!("New instruction");
    v["budgets"] = json!({"maxRepairAttempts":5});
    v["target"]["commands"] = json!({"lint":false});
    let second = parse(v.clone())?;
    assert_eq!(first.identity(), second.identity());
    #[cfg(unix)]
    assert_eq!(
        first.identity(),
        "5d30fd35a2c24cc185266a5563cd93a97b86a76758d118c438852d72a63bc533"
    );
    v["name"] = json!("another");
    assert_ne!(parse(v)?.identity(), first.identity());
    Ok(())
}

#[test]
fn input_shorthands_round_trip_without_null_defaults() -> Result<()> {
    let mut v = minimal();
    v["$schema"] = json!("https://example.invalid/schema");
    v["source"]["languages"] = json!(["Python", " pyTHON ", "Rust"]);
    v["source"]["assets"] =
        json!([{"path":"data/**/*.txt","targetPath":"assets"},{"path":"readme"}]);
    v["source"]["indexing"] = json!({"exclude":["./build/", "out/tmp", "build"],"indexers":{"rust":{"args":["--out={output}"],"cwd":"."}}});
    v["target"]["commands"] = json!({"build":{"workspace":"build", "unit":"build {unit}"},"test":"test", "lint":false,"format":"fmt"});
    v["agents"] = json!({"models":{"default":"v1","planner":{"effort":"high","context":"long_context"},"reviewer":{"context":null},"escalate":{"onAttempt":2,"model":"v2"}}});
    v["dependencies"] = json!({"allow":["serde","abc","serde"]});
    let spec = parse(v)?;
    assert_eq!(spec.source.languages, ["python", "rust"]);
    assert_eq!(spec.source.exclude, ["**/.git", "**/.git/**"]);
    assert_eq!(
        spec.source.indexing.exclude,
        ["**/build", "**/build/**", "out/tmp", "out/tmp/**"]
    );
    assert_eq!(spec.source.assets[0].role, AssetRole::Deliverable);
    assert_eq!(spec.source.assets[1].role, AssetRole::Reference);
    let wire = serde_json::to_value(&spec)?;
    assert!(wire.get("$schema").is_none());
    assert_eq!(wire["dependencies"], json!({"allow":["abc","serde"]}));
    assert_eq!(
        wire["target"]["commands"],
        json!({"build":{"workspace":"build","unit":"build {unit}"},"test":{"workspace":"test"},"lint":false,"format":{"fix":"fmt"}})
    );
    assert_eq!(
        wire["agents"]["models"]["reviewer"],
        json!({"context":null})
    );
    assert_eq!(spec, parse(wire)?);
    Ok(())
}

#[test]
fn invalid_wire_forms_fail_with_configuration_errors() {
    for change in [
        json!({"unexpected":true}),
        json!({"source":["src","py"]}),
        json!({"checks":[]}),
        json!({"agents":{"runtime":{"copilot":null}}}),
        json!({"agents":{"models":{"reviewer":{"context":{"long_context":null}}}}}),
        json!({"dependencies":{"allow-all":null}}),
        json!({"source":{"path":"src","languages":"py","assets":[["docs"]]}}),
        json!({"checks":{"lint":"hard"},"target":{"path":"out","language":"rust","commands":{"lint":false}}}),
        json!({"target":{"path":"out","language":"rust","commands":{"build":true}}}),
        json!({"target":{"path":"out","language":"rust","commands":{"format":{}}}}),
        json!({"target":{"path":"out","language":"rust","oracle":{"command":"run","services":[{"name":"svc","command":"svc"}]}}}),
        json!({"target":{"path":"out","language":"rust","oracle":{"command":"run","readablePaths":["."]}}}),
        json!({"source":{"path":"src","languages":["py"],"entryPoints":["a","a"]}}),
        json!({"source":{"path":"src","languages":"py","assets":[{"path":"x","role":"deliverable"}]}}),
        json!({"source":{"path":"src","languages":"py","indexing":{"indexers":{"py":{"args":["abc"]}}}}}),
        json!({"source":{"path":"src","languages":"py","exclude":["../outside"]}}),
        json!({"agents":{"models":{"default":{}}}}),
        json!({"agents":{"models":{"worker":{"model":null}}}}),
        json!({"agents":{"env":{"bad-name":"val"}}}),
        json!({"agents":{"concurrency":0}}),
        json!({"agents":{"timeoutMs":2147483648u32}}),
        json!({"agents":{"runtime":"replay"}}),
        json!({"budgets":{"tokenBudget":9007199254740992u64}}),
        json!({"languages":{"abc":{"extensions":[".abc-"]}}}),
        json!({"dependencies":{"allow":["a"],"deny":["b"]}}),
        json!({"dependencies":{"deny":[]}}),
    ] {
        let mut v = minimal();
        v.as_object_mut()
            .unwrap()
            .extend(change.as_object().unwrap().clone());
        let error = parse(v).expect_err(&change.to_string());
        assert!(error.is::<ConfigurationError>(), "{error}");
    }
}

#[cfg(unix)]
#[test]
fn load_resolves_existing_symlinks_before_missing_children() -> Result<()> {
    let temp = tempfile::tempdir_in(".")?;
    let root = temp.path().canonicalize()?;
    std::fs::create_dir(root.join("real"))?;
    std::os::unix::fs::symlink("real", root.join("alias"))?;
    let mut v = minimal();
    v["stateDir"] = json!("alias/state");
    v["target"]["oracle"] = json!({"command":"check","readablePaths":["alias/data","real/data"]});
    let file = root.join("config.json");
    std::fs::write(&file, v.to_string())?;
    let spec = Spec::load(&file)?;
    assert_eq!(spec.database(), root.join("real/state/run.db"));
    assert_eq!(
        spec.target.oracle.unwrap().readable_paths,
        Some(vec![root.join("real/data")])
    );
    v["target"]["oracle"]["readablePaths"] = json!(["real/state/data"]);
    assert!(Spec::parse(v.clone(), &root).is_err());
    std::os::unix::fs::symlink("missing", root.join("broken"))?;
    v["target"]["oracle"]["readablePaths"] = json!(["broken/child"]);
    assert!(Spec::parse(v, &root).is_err());
    Ok(())
}
