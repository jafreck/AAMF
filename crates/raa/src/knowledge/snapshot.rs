use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

use anyhow::{Context, Result, ensure};
use lore::{CancellationToken, Index};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use crate::{config::Spec, domain::valid_path};

use super::{
    Source, check_cancelled,
    selection::{self, Selection},
};

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Manifest {
    files: Vec<String>,
    inputs: BTreeMap<String, String>,
    lines: BTreeMap<String, u32>,
    executable: BTreeSet<String>,
    deliverables: BTreeMap<String, String>,
    structure: String,
}

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn protect(path: &Path, mode: u32) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    }
    #[cfg(not(unix))]
    let _ = (path, mode);
    Ok(())
}

fn executable(path: &Path) -> Result<bool> {
    let info = path.symlink_metadata()?;
    ensure!(
        info.is_file() && path.canonicalize()? == path,
        "Expected regular file: {}",
        path.display()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Ok(info.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    Ok(false)
}

fn transfer(path: &Path, destination: Option<&Path>, cancel: &CancellationToken) -> Result<String> {
    let mut input = File::open(path)?;
    let mut output = destination.map(File::create_new).transpose()?;
    let mut buffer = [0; 65536];
    let mut hasher = Sha256::new();
    loop {
        check_cancelled(cancel)?;
        let n = input.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
        if let Some(out) = &mut output {
            out.write_all(&buffer[..n])?;
        }
    }
    if let Some(output) = output {
        output.sync_all()?;
    }
    Ok(format!("{:x}", hasher.finalize()))
}

impl Manifest {
    pub fn parse(fingerprint: &str, manifest: &str) -> Result<Self> {
        ensure!(
            hash(manifest.as_bytes()) == fingerprint,
            "Invalid source manifest fingerprint"
        );
        let value: Self = serde_json::from_str(manifest)?;
        ensure!(
            !value.files.is_empty()
                && !value.structure.is_empty()
                && value.files.iter().eq(value.lines.keys())
                && value
                    .files
                    .iter()
                    .all(|path| value.inputs.contains_key(path))
                && value.inputs.keys().all(|path| valid_path(path))
                && value
                    .executable
                    .iter()
                    .all(|path| value.inputs.contains_key(path))
                && value
                    .deliverables
                    .iter()
                    .all(|(target, source)| valid_path(target)
                        && value.inputs.contains_key(source)
                        && !value.lines.contains_key(source)),
            "Invalid source manifest"
        );
        Ok(value)
    }

    fn capture(
        selected: &Selection,
        root: &Path,
        dest: &Path,
        cancel: &CancellationToken,
    ) -> Result<Self> {
        let mut manifest = Self {
            files: selected.files.clone(),
            inputs: BTreeMap::new(),
            lines: BTreeMap::new(),
            executable: BTreeSet::new(),
            deliverables: selected.deliverables.clone(),
            structure: String::new(),
        };
        for file in selected.files.iter().chain(&selected.assets) {
            check_cancelled(cancel)?;
            let input = root.join(file);
            let output = dest.join(file);
            let is_executable = executable(&input)?;
            fs::create_dir_all(output.parent().context("Invalid source directory")?)?;
            let digest = transfer(&input, Some(&output), cancel)?;
            protect(&output, if is_executable { 0o500 } else { 0o400 })?;
            manifest.inputs.insert(file.clone(), digest);
            if is_executable {
                manifest.executable.insert(file.clone());
            }
            if selected.files.binary_search(file).is_ok() {
                let source = fs::read_to_string(&output)
                    .with_context(|| format!("Invalid UTF-8 source file: {file}"))?;
                manifest
                    .lines
                    .insert(file.clone(), u32::try_from(source.lines().count())?);
            }
        }
        Ok(manifest)
    }

    pub fn read(&self, root: &Path, path: &str) -> Result<(Vec<u8>, bool)> {
        let expected = self
            .inputs
            .get(path)
            .with_context(|| format!("Unknown source: {path}"))?;
        let input = root.join(path);
        let mode = executable(&input)?;
        let bytes = fs::read(input)?;
        ensure!(
            mode == self.executable.contains(path) && hash(&bytes) == *expected,
            "Source snapshot changed: {path}"
        );
        Ok((bytes, mode))
    }

    fn verify(&self, root: &Path, cancel: &CancellationToken) -> Result<()> {
        let mut count = 0;
        for entry in WalkDir::new(root).follow_root_links(false) {
            check_cancelled(cancel)?;
            let entry = entry?;
            if entry.file_type().is_dir() {
                continue;
            }
            let file = selection::relative(root, entry.path())?;
            let expected = self
                .inputs
                .get(&file)
                .with_context(|| format!("Unexpected snapshot entry: {file}"))?;
            ensure!(
                executable(entry.path())? == self.executable.contains(&file)
                    && transfer(entry.path(), None, cancel)? == *expected,
                "Source snapshot changed: {file}"
            );
            count += 1;
        }
        ensure!(count == self.inputs.len(), "Incomplete source snapshot");
        Ok(())
    }

    fn structure(&self, db: &Path, cancel: &CancellationToken) -> Result<Option<String>> {
        check_cancelled(cancel)?;
        let view = Index::open(db)
            .context("Cannot open immutable Lore generation")?
            .snapshot()?;
        let digest = view.snapshot_fingerprint()?;
        if !self.structure.is_empty() && digest != self.structure {
            return Ok(None);
        }
        let status = view.status()?;
        ensure!(
            status.symbols > 0,
            "Lore SCIP indexing produced zero symbols"
        );
        let rows = view.list_files(Default::default())?;
        ensure!(
            rows.len() == self.files.len(),
            "Lore selection differs from source manifest"
        );
        for row in rows {
            check_cancelled(cancel)?;
            ensure!(
                row.scip_indexed
                    && self.inputs.get(&row.path) == Some(&row.hash)
                    && self.lines.get(&row.path) == Some(&u32::try_from(row.line_count)?),
                "Missing or mismatched SCIP coverage: {}",
                row.path
            );
        }
        Ok(Some(digest))
    }

    fn source(self, base: PathBuf, fingerprint: String, manifest: String) -> Source {
        Source {
            root: base.join("source"),
            db_path: base.join("lore.db"),
            fingerprint,
            manifest,
            files: self.files,
            lines: self.lines,
            deliverables: self.deliverables,
        }
    }
}

impl Source {
    pub fn read_file(&self, path: &str) -> Result<(Vec<u8>, bool)> {
        Manifest::parse(&self.fingerprint, &self.manifest)?.read(&self.root, path)
    }
}

fn present(path: &Path, directory: bool) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(info) => {
            ensure!(
                (if directory {
                    info.is_dir()
                } else {
                    info.is_file()
                }) && path.canonicalize()? == path,
                "Invalid snapshot path: {}",
                path.display()
            );
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

enum Generation {
    Ready,
    MissingSource,
    NeedsIndex,
}

fn inspect(base: &Path, bound: &Manifest, cancel: &CancellationToken) -> Result<Generation> {
    if !present(base, true)? {
        return Ok(Generation::NeedsIndex);
    }
    let root = base.join("source");
    let db = base.join("lore.db");
    let has_source = present(&root, true)?;
    if has_source {
        bound.verify(&root, cancel)?;
    }
    if !present(&db, false)? || bound.structure(&db, cancel)?.is_none() {
        Ok(Generation::NeedsIndex)
    } else if !has_source {
        Ok(Generation::MissingSource)
    } else {
        Ok(Generation::Ready)
    }
}

pub fn open_bound(spec: &Spec, fingerprint: &str, manifest: &str) -> Result<Source> {
    let bound = Manifest::parse(fingerprint, manifest)?;
    let base = spec.state_dir.join("snapshots").join(fingerprint);
    ensure!(
        matches!(
            inspect(&base, &bound, &CancellationToken::new())?,
            Generation::Ready
        ),
        "Missing or mismatched immutable source generation: {fingerprint}"
    );
    Ok(bound.source(base, fingerprint.to_owned(), manifest.to_owned()))
}

pub(super) fn bind(
    spec: &Spec,
    expected: Option<(String, String)>,
    cancel: &CancellationToken,
    flag: &AtomicBool,
) -> Result<Source> {
    let checkpoint = || {
        if flag.load(Ordering::Acquire) {
            cancel.cancel();
        }
        check_cancelled(cancel)
    };
    checkpoint()?;
    let snapshots = spec.state_dir.join("snapshots");
    fs::create_dir_all(&snapshots)?;
    ensure!(present(&snapshots, true)?, "Missing snapshot directory");
    let mut reuse_db = false;
    let mut prior = None;
    if let Some((id, text)) = &expected {
        let bound = Manifest::parse(id, text)?;
        let base = snapshots.join(id);
        match inspect(&base, &bound, cancel)? {
            Generation::Ready => {
                checkpoint()?;
                return Ok(bound.source(base, id.clone(), text.clone()));
            }
            Generation::MissingSource => reuse_db = true,
            Generation::NeedsIndex => {}
        }
        prior = Some(bound);
    }
    let selected = selection::select(spec, reuse_db, cancel)?;
    let stage = tempfile::Builder::new()
        .prefix(".stage-")
        .tempdir_in(&snapshots)?;
    let generation = stage.path().join("generation");
    let root = generation.join("source");
    fs::create_dir_all(&root)?;
    protect(&generation, 0o700)?;
    let mut captured = Manifest::capture(&selected, &spec.source.path, &root, cancel)?;
    if let Some(prior) = prior {
        captured.structure.clone_from(&prior.structure);
        ensure!(
            prior == captured,
            "Source identity changed during recapture"
        );
    }
    let db = generation.join("lore.db");
    if !reuse_db {
        let mirror = stage.path().join("project");
        let mut options = selected.prepare(spec, &root, &mirror, cancel)?;
        options.db_path = Some(db.clone());
        checkpoint()?;
        lore::index_codebase(options)?;
        checkpoint()?;
        protect(&db, 0o400)?;
        captured.structure = captured
            .structure(&db, cancel)?
            .context("Source structural identity changed")?;
        captured.verify(&root, cancel)?;
    }
    let text = serde_json::to_string(&captured)?;
    let id = hash(text.as_bytes());
    ensure!(
        expected
            .as_ref()
            .is_none_or(|(expected, _)| *expected == id),
        "Source identity changed"
    );
    let base = snapshots.join(&id);
    if present(&base, true)? {
        let dest = base.join("source");
        let target = base.join("lore.db");
        let has_snapshot = present(&dest, true)?;
        let has_index = present(&target, false)?
            && (reuse_db || captured.structure(&target, cancel)?.is_some());
        if has_snapshot {
            captured.verify(&dest, cancel)?;
        }
        checkpoint()?;
        if !has_snapshot {
            fs::rename(&root, dest)?;
        }
        if !has_index {
            fs::rename(&db, target)?;
        }
    } else {
        checkpoint()?;
        fs::rename(&generation, &base)?;
    }
    stage.close()?;
    Ok(captured.source(base, id, text))
}
