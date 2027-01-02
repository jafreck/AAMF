mod format;
pub mod mcp;
mod sandbox;
#[cfg(test)]
mod tests;

use crate::{
    config::{DependencyPolicy, FormatCommand, Lint, ScopedCommand, Spec},
    domain::{Unit, valid_id, valid_package_name, valid_path},
    languages::{self, Adapter, Manifest},
    workspace::Git,
};
use anyhow::{Context as _, Result, ensure};
use cadre::{Context, Info};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, time::Instant};

pub use format::format;
pub(crate) use sandbox::toolchains;
pub use sandbox::{configure, validate};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Options {
    pub include_test: Option<bool>,
    pub include_lint: Option<bool>,
    pub include_oracle: Option<bool>,
    pub oracle_filter: Option<String>,
}

struct Candidate {
    git: Git,
    files: Vec<String>,
    revision: String,
}

impl Candidate {
    async fn capture(
        context: &Context,
        lease: &Info,
        spec: &Spec,
        adapter: &Adapter,
    ) -> Result<Self> {
        let stage = context.use_lease(lease).stage(&lease.head).await?;
        let tree = stage
            .staged_tree
            .context("Cadre returned no staged verification tree")?;
        let spec = spec.clone();
        let adapter = adapter.clone();
        let parent = lease.head.clone();
        tokio::task::spawn_blocking(move || {
            let git = Git::read_only(&spec, &spec.identity())?;
            let revision = if git.tree(&parent)? == tree {
                parent
            } else {
                git.commit_tree(&tree, &parent, "Isolated verification candidate")?
            };
            let mut files = git.files(&revision)?;
            files.retain(|f| !adapter.ignored(f));
            Ok(Self {
                git,
                files,
                revision,
            })
        })
        .await?
    }

    fn manifests(
        &self,
        adapter: &Adapter,
        only_root: Option<&str>,
    ) -> Result<BTreeMap<String, Manifest>> {
        let mut parsed = BTreeMap::new();
        if let Some(parser) = adapter.manifests {
            for file in &self.files {
                if !parser.matches(file) || only_root.is_some_and(|root| root != directory(file)) {
                    continue;
                }
                let text = String::from_utf8(self.git.read(&self.revision, file)?)?;
                parsed.insert(file.clone(), parser.parse(file, &text)?);
            }
        }
        Ok(parsed)
    }
}

fn directory(file: &str) -> &str {
    file.rsplit_once('/').map_or(".", |(dir, _)| dir)
}

struct Variables<'a> {
    scope: &'a str,
    unit: Option<&'a Unit>,
    package: &'a str,
}

impl<'a> Variables<'a> {
    fn new(
        scope: &'a str,
        unit: Option<&'a Unit>,
        parsed: &'a BTreeMap<String, Manifest>,
    ) -> Result<Self> {
        ensure!(
            matches!(scope, "scaffold" | "unit" | "workspace")
                && (scope == "unit") == unit.is_some(),
            "invalid verification scope"
        );
        let mut package = "";
        if let Some(unit) = unit {
            ensure!(valid_id(&unit.id), "unsafe unit ID");
            let root = &unit.root;
            ensure!(
                root == "."
                    || (valid_path(root)
                        && !root.starts_with('-')
                        && root
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"_./-".contains(&c))),
                "unsafe unit path: {root}"
            );
            package = unit
                .package_name
                .as_deref()
                .or_else(|| {
                    parsed
                        .iter()
                        .filter(|(file, _)| directory(file) == root)
                        .find_map(|(_, manifest)| manifest.name.as_deref())
                })
                .unwrap_or(&unit.id);
            ensure!(
                valid_package_name(package),
                "unsafe unit package name: {package}"
            );
        }
        Ok(Self {
            scope,
            unit,
            package,
        })
    }

    fn expand(&self, command: &str) -> String {
        command
            .replace("{unit}", self.package)
            .replace("{unitPath}", self.unit.map_or(".", |unit| &unit.root))
    }

    fn command(&self, command: &Option<ScopedCommand>) -> Option<String> {
        match command {
            Some(ScopedCommand::Command { workspace, unit }) => {
                Some(self.expand(if self.unit.is_some() {
                    unit.as_ref().unwrap_or(workspace)
                } else {
                    workspace
                }))
            }
            _ => None,
        }
    }
}

struct Check {
    name: &'static str,
    command: String,
    severity: &'static str,
}

fn checks(
    spec: &Spec,
    adapter: &Adapter,
    vars: &Variables<'_>,
    options: Option<&Options>,
) -> Vec<Check> {
    let commands = &adapter.commands;
    let mut checks = Vec::new();
    if let Some(command) = vars.command(&commands.build) {
        checks.push(Check {
            name: "build",
            command,
            severity: "hard",
        });
    }
    if vars.scope == "scaffold" {
        return checks;
    }
    if options.and_then(|opt| opt.include_test) != Some(false)
        && let Some(command) = vars.command(&commands.test)
    {
        checks.push(Check {
            name: "test",
            command,
            severity: "hard",
        });
    }
    if options.and_then(|opt| opt.include_lint) != Some(false)
        && spec.checks.lint != Lint::Off
        && let Some(command) = vars.command(&commands.lint)
    {
        checks.push(Check {
            name: "lint",
            command,
            severity: if spec.checks.lint == Lint::Hard {
                "hard"
            } else {
                "advisory"
            },
        });
    }
    if vars.scope == "workspace" {
        if options.is_none()
            && let Some(FormatCommand::Command {
                check: Some(command),
                ..
            }) = &commands.format
        {
            checks.push(Check {
                name: "format",
                command: vars.expand(command),
                severity: "advisory",
            });
        }
        if options.and_then(|opt| opt.include_oracle) != Some(false)
            && let Some(oracle) = &spec.target.oracle
        {
            checks.push(Check {
                name: "oracle",
                command: oracle.command.clone(),
                severity: "hard",
            });
        }
    }
    checks
}

async fn release<T>(context: &Context, lease: &Info, result: Result<T>) -> Result<T> {
    match (result, context.use_lease(lease).release().await) {
        (Ok(value), Ok(_)) => Ok(value),
        (Err(error), Ok(_)) => Err(error),
        (Ok(_), Err(error)) => Err(error.into()),
        (Err(error), Err(cleanup)) => {
            Err(error.context(format!("verification lease cleanup failed: {cleanup}")))
        }
    }
}

pub async fn check(
    context: &Context,
    lease: &Info,
    spec: &Spec,
    scope: &str,
    unit: Option<&Unit>,
) -> Result<Vec<Value>> {
    run(context, lease, spec, scope, unit, None).await
}

async fn run(
    context: &Context,
    lease: &Info,
    spec: &Spec,
    scope: &str,
    unit: Option<&Unit>,
    options: Option<&Options>,
) -> Result<Vec<Value>> {
    let adapter = languages::target(spec)?;
    let mut results = Vec::new();
    let start = Instant::now();
    let candidate = Candidate::capture(context, lease, spec, &adapter).await?;
    let restricted = !matches!(spec.dependencies, DependencyPolicy::AllowAll);
    let lookup = unit
        .filter(|unit| unit.package_name.is_none())
        .map(|unit| unit.root.clone());
    let revision = candidate.revision.clone();
    let parsed = if restricted || lookup.is_some() {
        let adapter = adapter.clone();
        tokio::task::spawn_blocking(move || {
            candidate.manifests(&adapter, if restricted { None } else { lookup.as_deref() })
        })
        .await?
    } else {
        Ok(BTreeMap::new())
    };
    if restricted {
        let status = parsed
            .as_ref()
            .map_err(|err| anyhow::anyhow!("{err:#}"))
            .and_then(|parsed| languages::check_dependencies(&spec.dependencies, &adapter, parsed));
        let passed = status.is_ok();
        let output = status.unwrap_or_else(|err| format!("{err:#}"));
        results.push(
            json!({"name":"dependencies","severity":"hard","passed":passed,
            "exitCode":if passed {0} else {1},"durationMs":start.elapsed().as_millis(),
            "output":sandbox::trim(&output,32768)}),
        );
        if !passed {
            return Ok(results);
        }
    }
    let parsed = parsed?;
    let vars = Variables::new(scope, unit, &parsed)?;
    let checks = checks(spec, &adapter, &vars, options);
    if checks.is_empty() {
        return Ok(results);
    }
    let work = context.workspace().private_checkout(revision, true).await?;
    let result = async {
        for check in checks {
            let filter = options.and_then(|options| options.oracle_filter.as_deref());
            let launch = sandbox::launch(
                spec,
                &adapter,
                &check.command,
                Some(&vars),
                check.name == "oracle",
                filter,
            )?;
            let result =
                sandbox::execute(context, &work, spec, launch, check.name, check.severity).await?;
            let stop = check.name == "build" && result["passed"] != true;
            results.push(result);
            if stop {
                break;
            }
        }
        Ok(results)
    }
    .await;
    release(context, &work, result).await
}
