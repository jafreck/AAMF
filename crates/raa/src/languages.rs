mod dependencies;
mod packs;
#[cfg(test)]
mod tests;

use crate::config::{Commands, FormatCommand, Lint, ScopedCommand, Spec};
use anyhow::{Context, Result, ensure};
use globset::{GlobBuilder, GlobMatcher};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

pub use dependencies::{Manifest, check_dependencies};
pub use packs::{ignored_source_dir, prepare_index};

type Reconciler = fn(&str) -> Result<Option<String>>;

#[derive(Clone)]
pub struct Adapter {
    pub id: String,
    pub extensions: Vec<String>,
    pub commands: Commands,
    pub scip: Option<&'static str>,
    pub compdb: Option<&'static str>,
    pub cache: BTreeMap<String, String>,
    pub shared_cache: BTreeMap<String, String>,
    pub offline: BTreeMap<String, String>,
    pub local_bins: Vec<String>,
    pub lockfiles: Vec<String>,
    pub manifests: Option<packs::Parser>,
    pub reconcile: Option<Reconciler>,
    pub java_home: bool,
    pub rustup: bool,
    aliases: Vec<String>,
    patterns: Vec<String>,
    ignores: Vec<Ignore>,
    metadata: Vec<String>,
    metadata_match: Option<fn(&str) -> bool>,
}

#[derive(Clone)]
struct Ignore {
    directory: bool,
    matcher: GlobMatcher,
}

fn glob(pattern: &str) -> Result<GlobMatcher> {
    Ok(GlobBuilder::new(pattern)
        .literal_separator(true)
        .build()?
        .compile_matcher())
}

impl Adapter {
    fn compile(&mut self) -> Result<()> {
        for raw in &self.patterns {
            let pattern = raw.trim_end_matches('/');
            let body = pattern
                .strip_prefix('/')
                .map(str::to_owned)
                .unwrap_or_else(|| format!("**/{pattern}"));
            self.ignores.push(Ignore {
                directory: raw.ends_with('/'),
                matcher: glob(&body)?,
            });
        }
        Ok(())
    }

    pub fn ignored(&self, path: &str) -> bool {
        let trimmed = path.trim_end_matches('/');
        self.ignores.iter().any(|rule| {
            if rule.directory {
                path.match_indices('/')
                    .any(|(end, _)| rule.matcher.is_match(&path[..end]))
            } else {
                rule.matcher.is_match(trimmed)
            }
        })
    }

    pub fn is_metadata(&self, basename: &str) -> bool {
        self.metadata.iter().any(|name| name == basename)
            || self.metadata_match.is_some_and(|matches| matches(basename))
    }

    pub fn is_lockfile(&self, path: &str) -> bool {
        self.lockfiles
            .iter()
            .any(|name| name == path || Some(name.as_str()) == path.rsplit('/').next())
    }
}

fn cache_key(key: &str) -> bool {
    let name = key.to_ascii_uppercase();
    name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        && !["HOME", "LD_", "DYLD_", "RAA_"]
            .iter()
            .any(|prefix| name.starts_with(prefix))
        && ["CACHE", "CACHE_DIR", "_HOME", "_TARGET_DIR", "_PACKAGES"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

fn merge(commands: &mut Commands, overrides: &Commands) {
    for (existing, custom) in [
        (&mut commands.build, &overrides.build),
        (&mut commands.test, &overrides.test),
        (&mut commands.lint, &overrides.lint),
    ] {
        if let Some(command) = custom {
            *existing = match command {
                ScopedCommand::Disabled => None,
                _ => Some(command.clone()),
            };
        }
    }
    if let Some(format) = &overrides.format {
        commands.format = match format {
            FormatCommand::Disabled => None,
            _ => Some(format.clone()),
        };
    }
}

fn registry(spec: &Spec) -> Result<Vec<Adapter>> {
    let mut adapters = packs::builtins();
    let aliases: BTreeMap<_, _> = adapters
        .iter()
        .flat_map(|adapter| {
            adapter
                .aliases
                .iter()
                .map(|name| (name.clone(), adapter.id.clone()))
        })
        .collect();
    let mut seen = BTreeSet::new();
    for (name, custom) in &spec.languages {
        let key = name.to_ascii_lowercase();
        let id = aliases.get(&key).unwrap_or(&key);
        ensure!(
            seen.insert(id.clone()),
            "Duplicate language configuration for {id}"
        );
        let adapter = match adapters.iter_mut().find(|adapter| adapter.id == *id) {
            Some(adapter) => adapter,
            None => {
                adapters.push(packs::empty(id));
                adapters.last_mut().context("missing adapter")?
            }
        };
        adapter.aliases.extend(
            custom
                .aliases
                .iter()
                .map(|value| value.to_ascii_lowercase()),
        );
        if let Some(extensions) = &custom.extensions {
            adapter.extensions.clear();
            for raw in extensions {
                let ext = raw.strip_prefix('.').unwrap_or(raw);
                ensure!(
                    ext.split('.').all(|part| !part.is_empty()
                        && part
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"_+-".contains(&c))),
                    "Invalid extension: {raw}"
                );
                let normalized = format!(".{ext}");
                if !adapter.extensions.contains(&normalized) {
                    adapter.extensions.push(normalized);
                }
            }
        }
        ensure!(
            !adapter.extensions.is_empty(),
            "Custom language {name} requires extensions"
        );
        if let Some(patterns) = &custom.ignore_patterns {
            adapter.patterns.clone_from(patterns);
        }
        if let Some(files) = &custom.lockfiles {
            ensure!(
                files.iter().all(|path| crate::domain::valid_path(path)),
                "Invalid lockfile path"
            );
            adapter.lockfiles.clone_from(files);
        }
        if let Some(cache) = &custom.cache_env {
            for (key, dir) in cache {
                ensure!(
                    cache_key(key) && crate::domain::valid_path(dir),
                    "Invalid cache variable: {key}"
                );
                adapter.cache.insert(key.clone(), dir.clone());
                adapter.shared_cache.remove(key);
            }
        }
        merge(
            &mut adapter.commands,
            &Commands {
                build: custom.build.clone(),
                test: custom.test.clone(),
                lint: custom.lint.clone(),
                format: custom.format.clone(),
            },
        );
    }
    let mut owners = BTreeMap::new();
    for adapter in &adapters {
        for alias in std::iter::once(&adapter.id).chain(&adapter.aliases) {
            ensure!(
                owners
                    .insert(alias, &adapter.id)
                    .is_none_or(|old| old == &adapter.id),
                "Ambiguous language alias: {alias}"
            );
        }
    }
    Ok(adapters)
}

fn select(adapters: &[Adapter], name: &str) -> Result<Adapter> {
    let mut adapter = adapters
        .iter()
        .find(|adapter| {
            adapter.id.eq_ignore_ascii_case(name)
                || adapter
                    .aliases
                    .iter()
                    .any(|alias| alias.eq_ignore_ascii_case(name))
        })
        .with_context(|| format!("Unknown language: {name}; define it under languages.{name}"))?
        .clone();
    adapter.compile()?;
    Ok(adapter)
}

pub fn language(spec: &Spec, name: &str) -> Result<Adapter> {
    select(&registry(spec)?, name)
}

pub fn sources(spec: &Spec) -> Result<Vec<Adapter>> {
    let adapters = registry(spec)?;
    let mut source = Vec::new();
    for name in &spec.source.languages {
        let adapter = select(&adapters, name)?;
        if !source.iter().any(|item: &Adapter| item.id == adapter.id) {
            source.push(adapter);
        }
    }
    Ok(source)
}

pub fn target(spec: &Spec) -> Result<Adapter> {
    let mut adapter = language(spec, &spec.target.language)?;
    merge(&mut adapter.commands, &spec.target.commands);
    Ok(adapter)
}

pub fn extensions(spec: &Spec, language_id: &str) -> Result<Vec<String>> {
    Ok(language(spec, language_id)?.extensions)
}

pub fn ignored(spec: &Spec, path: &str) -> bool {
    match target(spec) {
        Ok(adapter) => adapter.ignored(path),
        Err(_) => true,
    }
}

pub fn is_lockfile(spec: &Spec, path: &str) -> bool {
    target(spec).is_ok_and(|adapter| adapter.is_lockfile(path))
}

pub fn capabilities(spec: &Spec) -> Result<()> {
    let sources = sources(spec)?;
    let indexers = &spec.source.indexing.indexers;
    for adapter in &sources {
        ensure!(
            adapter.scip.is_some()
                || indexers
                    .get(&adapter.id)
                    .is_some_and(|indexer| indexer.command.is_some()),
            "Missing SCIP source support for {}",
            adapter.id
        );
    }
    for id in indexers.keys() {
        ensure!(
            sources.iter().any(|adapter| adapter.id == *id),
            "Unknown SCIP indexer language: {id}"
        );
    }
    target(spec)?;
    Ok(())
}

pub fn preflight(spec: &Spec) -> Result<Vec<String>> {
    capabilities(spec)?;
    crate::verification::validate(spec)?;
    let adapter = target(spec)?;
    let mut search: Vec<_> = crate::verification::toolchains(spec)?
        .iter()
        .map(|root| root.join("bin"))
        .collect();
    if let Some(home) = adapter.host_toolchain()? {
        search.push(home.join("bin"));
    }
    #[cfg(unix)]
    search.extend(["/usr/bin".into(), "/bin".into()]);
    #[cfg(windows)]
    if let Some(root) = std::env::var_os("SYSTEMROOT") {
        search.push(Path::new(&root).join("System32"));
    }
    let commands = &adapter.commands;
    let mut raw = Vec::new();
    for cmd in [&commands.build, &commands.test, &commands.lint]
        .into_iter()
        .take(if matches!(spec.checks.lint, Lint::Off) {
            2
        } else {
            3
        })
    {
        if let Some(ScopedCommand::Command { workspace, unit }) = cmd {
            raw.push(workspace);
            raw.extend(unit);
        }
    }
    if let Some(FormatCommand::Command { fix, check }) = &commands.format {
        if spec.checks.auto_format {
            raw.extend(fix);
        }
        raw.extend(check);
    }
    if let Some(oracle) = &spec.target.oracle {
        raw.push(&oracle.command);
        raw.extend(
            oracle
                .services
                .iter()
                .flatten()
                .map(|service| &service.command),
        );
    }
    let mut tools = Vec::new();
    for command in raw {
        let Some(name) = command.split_whitespace().next() else {
            continue;
        };
        if !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_+.-".contains(&c))
            || matches!(
                name,
                "break"
                    | "cd"
                    | "echo"
                    | "exit"
                    | "for"
                    | "if"
                    | "set"
                    | "shift"
                    | "type"
                    | "export"
                    | "source"
                    | "test"
                    | "true"
                    | "false"
                    | "pwd"
                    | "eval"
                    | "exec"
                    | "printf"
                    | "return"
                    | "read"
                    | "while"
            )
            || tools.iter().any(|tool| tool == name)
        {
            continue;
        }
        ensure!(
            search.iter().any(|dir| executable(dir, name))
                || adapter
                    .local_bins
                    .iter()
                    .any(|dir| executable(&spec.target.path.join(dir), name)),
            "Missing sandbox tool executable: {name}; set RAA_TOOLCHAINS to dedicated toolchain roots containing bin/"
        );
        tools.push(name.to_owned());
    }
    Ok(tools)
}

fn executable(dir: &Path, name: &str) -> bool {
    if cfg!(windows) {
        return ["", ".exe", ".cmd", ".bat", ".com"]
            .iter()
            .any(|ext| dir.join(format!("{name}{ext}")).is_file());
    }
    use std::fs;
    let Ok(metadata) = fs::metadata(dir.join(name)) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    metadata.is_file()
}
