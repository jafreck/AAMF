use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use globset::{GlobBuilder, GlobMatcher};
use lore::{CancellationToken, IndexOptions, ScipIndexerSpec};
use walkdir::WalkDir;

use super::check_cancelled;
use crate::{
    config::{AssetRole, Spec},
    domain::{is_glob_path, paths_overlap, valid_path},
    languages,
};

pub(super) struct Selection {
    pub files: Vec<String>,
    pub assets: BTreeSet<String>,
    pub deliverables: BTreeMap<String, String>,
    pub effective: Vec<ScipIndexerSpec>,
    overrides: Vec<ScipIndexerSpec>,
    timeout: Option<Duration>,
}

fn glob(pattern: &str) -> Result<GlobMatcher> {
    Ok(
        GlobBuilder::new(pattern.strip_prefix("./").unwrap_or(pattern))
            .literal_separator(true)
            .build()?
            .compile_matcher(),
    )
}

pub fn expand(pattern: &str, files: &[String]) -> Result<Vec<String>> {
    if files.iter().any(|path| path == pattern) {
        return Ok(vec![pattern.to_owned()]);
    }
    ensure!(is_glob_path(pattern), "Unknown source: {pattern}");
    let glob = glob(pattern)?;
    let matches: Vec<_> = files
        .iter()
        .filter(|file| glob.is_match(file))
        .cloned()
        .collect();
    ensure!(
        !matches.is_empty(),
        "Source glob matched no files: {pattern}"
    );
    Ok(matches)
}

fn indexers(spec: &Spec, adapters: &[languages::Adapter]) -> Result<Vec<ScipIndexerSpec>> {
    let defaults = lore::default_scip_indexers();
    let mut by_language: BTreeMap<_, _> = defaults
        .iter()
        .flat_map(|entry| {
            entry
                .languages
                .iter()
                .map(move |lang| (lang.clone(), entry.clone()))
        })
        .collect();
    let mut overrides = BTreeSet::new();
    for adapter in adapters {
        if !by_language.contains_key(&adapter.id)
            && let Some(command) = adapter.scip
        {
            by_language.insert(
                adapter.id.clone(),
                ScipIndexerSpec {
                    command: command.into(),
                    ..Default::default()
                },
            );
            overrides.insert(adapter.id.clone());
        }
    }
    for (name, setting) in &spec.source.indexing.indexers {
        let lang = if by_language.contains_key(name) {
            name.clone()
        } else {
            languages::language(spec, name)?.id
        };
        ensure!(
            by_language.contains_key(&lang) || adapters.iter().any(|a| a.id == lang),
            "Unknown SCIP indexer language: {name}"
        );
        let indexer = by_language.entry(lang.clone()).or_default();
        if let Some(command) = &setting.command {
            indexer.infer_tsconfig &= indexer.command == *command;
            indexer.command.clone_from(command);
        }
        ensure!(
            !indexer.command.is_empty(),
            "Missing SCIP indexer command for {name}"
        );
        if let Some(args) = &setting.args {
            indexer.requires_compdb = args.iter().any(|arg| arg.contains("{compdb}"));
            indexer.args.clone_from(args);
        }
        indexer.cwd = setting.cwd.as_ref().map(PathBuf::from);
        indexer.env.extend(setting.env.clone());
        if setting.command.is_some()
            || setting.args.is_some()
            || setting.cwd.is_some()
            || !setting.env.is_empty()
        {
            overrides.insert(lang);
        }
    }
    for adapter in adapters {
        ensure!(
            by_language.contains_key(&adapter.id),
            "No SCIP indexer for {}",
            adapter.id
        );
    }
    let mut grouped = BTreeMap::<Vec<u8>, ScipIndexerSpec>::new();
    for name in overrides {
        let mut entry = by_language
            .remove(&name)
            .context("Missing SCIP configuration")?;
        entry.id.clear();
        entry.languages.clear();
        grouped
            .entry(serde_json::to_vec(&entry)?)
            .or_insert(entry)
            .languages
            .push(name);
    }
    Ok(grouped
        .into_values()
        .map(|mut entry| {
            entry.id = format!("raa:{}", entry.languages.join("+"));
            entry
        })
        .collect())
}

fn executable(root: &Path, entry: &ScipIndexerSpec) -> bool {
    let command = &entry.command;
    let resolved = |path: PathBuf| path.to_str().and_then(lore::resolve_executable).is_some();
    if command.contains(['/', '\\']) {
        return resolved(
            root.join(entry.cwd.as_deref().unwrap_or(Path::new(".")))
                .join(command),
        );
    }
    if let Some(path) = entry.env.get("PATH") {
        return std::env::split_paths(path)
            .filter(|dir| dir.is_absolute())
            .any(|dir| resolved(dir.join(command)))
            || lore::resolve_executable(command).is_some_and(|path| {
                lore::lore_bin_dir().is_some_and(|dir| path.starts_with(dir))
                    || lore::lore_npm_dir().is_some_and(|dir| path.starts_with(dir))
            });
    }
    lore::resolve_executable(command).is_some()
}

pub(super) fn relative(root: &Path, path: &Path) -> Result<String> {
    let relative = path
        .strip_prefix(root)?
        .to_str()
        .context("Non-UTF-8 source path")?;
    Ok(relative.replace(std::path::MAIN_SEPARATOR, "/"))
}

fn walk(
    spec: &Spec,
    mirror: bool,
    prune: &[GlobMatcher],
    cancel: &CancellationToken,
    mut visit: impl FnMut(String, &walkdir::DirEntry) -> Result<()>,
) -> Result<()> {
    let root = &spec.source.path;
    let mut entries = WalkDir::new(root)
        .follow_root_links(false)
        .min_depth(1)
        .into_iter();
    while let Some(entry) = entries.next() {
        check_cancelled(cancel)?;
        let entry = entry?;
        let name = entry.file_name().to_str().context("Non-UTF-8 path")?;
        let path = relative(root, entry.path())?;
        let skip = entry.path().starts_with(&spec.target.path)
            || entry.path().starts_with(&spec.state_dir)
            || matches!(name, ".git" | ".hg" | ".svn" | ".lore");
        if entry.file_type().is_dir() {
            if skip
                || (!mirror && languages::ignored_source_dir(name))
                || prune
                    .iter()
                    .any(|g| g.is_match(&path) || g.is_match(format!("{path}/")))
            {
                entries.skip_current_dir();
            }
        } else if !skip {
            visit(path, &entry)?;
        }
    }
    Ok(())
}

fn excluded(path: &str, excludes: &[GlobMatcher]) -> bool {
    excludes.iter().any(|g| {
        g.is_match(path)
            || path
                .match_indices('/')
                .any(|(i, _)| g.is_match(&path[..i]) || g.is_match(&path[..=i]))
    })
}

pub(super) fn select(
    spec: &Spec,
    skip_index: bool,
    cancel: &CancellationToken,
) -> Result<Selection> {
    let src = &spec.source;
    let adapters = languages::sources(spec)?;
    let overrides = indexers(spec, &adapters)?;
    let registry = lore::build_indexer_registry(&overrides);
    let mut extensions = BTreeMap::new();
    for adapter in &adapters {
        for extension in &adapter.extensions {
            extensions
                .entry(extension.trim_start_matches('.').to_lowercase())
                .or_insert(&adapter.id);
        }
    }
    let include = src
        .include
        .iter()
        .map(|p| glob(p))
        .collect::<Result<Vec<_>>>()?;
    let exclude = src
        .exclude
        .iter()
        .chain(&src.indexing.exclude)
        .map(|p| glob(p))
        .collect::<Result<Vec<_>>>()?;
    let mut assets = BTreeSet::new();
    let mut patterns = Vec::new();
    for asset in &src.assets {
        if is_glob_path(&asset.path) {
            patterns.push(glob(&asset.path)?);
        } else {
            let path = src.path.join(&asset.path);
            ensure!(
                !path.starts_with(&spec.target.path)
                    && !path.starts_with(&spec.state_dir)
                    && path.canonicalize()? == path
                    && path.is_file(),
                "Invalid asset: {}",
                asset.path
            );
            assets.insert(asset.path.clone());
        }
    }
    let mut files = Vec::new();
    let mut selected = BTreeSet::new();
    let prune = if patterns.is_empty() {
        exclude.as_slice()
    } else {
        &[]
    };
    walk(spec, false, prune, cancel, |path, entry| {
        if patterns.iter().any(|g| g.is_match(&path)) {
            ensure!(
                valid_path(&path) && entry.file_type().is_file(),
                "Invalid asset: {path}"
            );
            assets.insert(path);
            return Ok(());
        }
        if assets.contains(&path)
            || excluded(&path, &exclude)
            || !include.iter().any(|g| g.is_match(&path))
        {
            return Ok(());
        }
        if let Some(lang) = entry
            .path()
            .extension()
            .and_then(|s| s.to_str())
            .and_then(|ext| extensions.get(&ext.to_lowercase()))
        {
            ensure!(
                valid_path(&path) && entry.file_type().is_file(),
                "Invalid source: {path}"
            );
            files.push(path);
            selected.insert(*lang);
        }
        Ok(())
    })?;
    files.sort();
    ensure!(
        !files.is_empty(),
        "No source files selected for Lore SCIP indexing"
    );
    for file in &src.entry_points {
        ensure!(
            files.binary_search(file).is_ok(),
            "Entry point not selected for indexing: {file}"
        );
    }
    let mut deliverables = BTreeMap::<String, String>::new();
    for asset in &src.assets {
        let pattern = glob(&asset.path)?;
        let matches: Vec<_> = assets
            .iter()
            .filter(|file| pattern.is_match(file))
            .collect();
        ensure!(
            !matches.is_empty(),
            "Asset glob matched no files: {}",
            asset.path
        );
        if matches!(asset.role, AssetRole::Deliverable) {
            let base = asset.target_path.as_ref().context("Missing asset target")?;
            let prefix = asset
                .path
                .split('/')
                .take_while(|part| !is_glob_path(part))
                .collect::<Vec<_>>()
                .join("/");
            for file in matches {
                let target = if is_glob_path(&asset.path) {
                    let suffix = file.strip_prefix(&format!("{prefix}/")).unwrap_or(file);
                    format!("{base}/{suffix}")
                } else {
                    base.clone()
                };
                ensure!(
                    valid_path(&target)
                        && !deliverables
                            .keys()
                            .any(|other| paths_overlap(other, &target)),
                    "Invalid or overlapping deliverable: {target}"
                );
                deliverables.insert(target, file.clone());
            }
        }
    }
    let mut effective = Vec::new();
    for lang in selected {
        let mut entry = registry
            .iter()
            .rev()
            .find(|entry| entry.languages.contains(lang))
            .with_context(|| format!("No SCIP indexer for {lang}"))?
            .clone();
        ensure!(
            skip_index || executable(&src.path, &entry),
            "Missing SCIP indexer for {lang}: {}",
            entry.command
        );
        entry.languages = vec![lang.clone()];
        effective.push(entry);
    }
    languages::prepare_index(spec, &files, &effective, None)?;
    let timeout = src
        .indexing
        .indexers
        .values()
        .filter_map(|setting| setting.timeout_ms)
        .max()
        .map(|ms| Duration::from_millis(u64::from(ms)));
    Ok(Selection {
        files,
        assets,
        deliverables,
        effective,
        overrides,
        timeout,
    })
}

impl Selection {
    pub fn prepare(
        &self,
        spec: &Spec,
        snapshot: &Path,
        mirror: &Path,
        cancel: &CancellationToken,
    ) -> Result<IndexOptions> {
        let mut excludes = spec.source.indexing.exclude.clone();
        let adapters = languages::sources(spec)?;
        if spec.source.indexing.indexers.is_empty() {
            for adapter in &adapters {
                if self
                    .effective
                    .iter()
                    .any(|entry| entry.languages.contains(&adapter.id))
                {
                    excludes.extend(adapter.exclusions(&spec.source.path)?);
                }
            }
        }
        let excludes = excludes
            .iter()
            .map(|p| glob(p))
            .collect::<Result<Vec<_>>>()?;
        let mut options = IndexOptions::new(mirror);
        options.strict = true;
        options.run_indexers = true;
        options.respect_gitignore = false;
        options.languages = self
            .effective
            .iter()
            .flat_map(|entry| entry.languages.clone())
            .collect();
        options.indexers = self.overrides.clone();
        options.cancel = cancel.clone();
        if let Some(timeout) = self.timeout {
            options.timeout = timeout;
        }
        for file in &self.files {
            check_cancelled(cancel)?;
            let dest = mirror.join(file);
            fs::create_dir_all(dest.parent().context("Missing source directory")?)?;
            let size = fs::copy(snapshot.join(file), dest)?;
            options.max_file_bytes = options.max_file_bytes.max(usize::try_from(size)?);
            options.include.push(format!("/{}", globset::escape(file)));
        }
        walk(spec, true, &excludes, cancel, |path, entry| {
            if self.files.binary_search(&path).is_ok() || excluded(&path, &excludes) {
                return Ok(());
            }
            let name = entry.file_name().to_str().context("Non-UTF-8 filename")?;
            if adapters.iter().any(|adapter| adapter.compdb == Some(name)) {
                return Ok(());
            }
            if !entry.file_type().is_file() {
                ensure!(
                    !adapters.iter().any(|adapter| adapter.is_metadata(name)),
                    "Invalid index input: {path}"
                );
                return Ok(());
            }
            let dest = mirror.join(&path);
            fs::create_dir_all(dest.parent().context("Missing mirror directory")?)?;
            fs::copy(entry.path(), dest)?;
            Ok(())
        })?;
        languages::prepare_index(spec, &self.files, &self.effective, Some(mirror))?;
        Ok(options)
    }
}
