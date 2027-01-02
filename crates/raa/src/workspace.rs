mod locks;
mod objects;
mod refs;
mod runner;

use crate::{config::Spec, domain::valid_id};
use anyhow::{Context, Result, bail, ensure};
pub use locks::{Locks, session_locked};
use runner::Repository;
use serde_json::{Value, json};
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

#[derive(Clone)]
pub struct Git {
    repo: Repository,
    state: PathBuf,
    run: String,
    zero: String,
}

#[derive(Debug, Clone)]
pub struct Commit {
    pub oid: String,
    pub parent: String,
    pub message: String,
    pub unit: Option<String>,
    pub task: Option<String>,
    pub kind: Option<String>,
}

fn present(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

impl Repository {
    fn common(&self) -> Result<PathBuf> {
        let dot = self.root.join(".git");
        if !present(&dot)? {
            return Ok(dot);
        }
        let metadata = dot.symlink_metadata()?;
        ensure!(
            metadata.is_file() || metadata.is_dir(),
            "Invalid Git directory: {}",
            dot.display()
        );
        let raw = self.text(&["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
        Ok(Path::new(&raw).canonicalize()?)
    }

    fn format(&self) -> Result<String> {
        let common = self.common()?;
        for marker in ["objects/info/alternates", "info/grafts"] {
            ensure!(
                !present(&common.join(marker))?,
                "Target Git history must be self-contained: {marker}"
            );
        }
        let packs = common.join("objects/pack");
        if present(&packs)? {
            for file in fs::read_dir(packs)? {
                ensure!(
                    !file?.file_name().as_encoded_bytes().ends_with(b".promisor"),
                    "Partial Git repository"
                );
            }
        }
        ensure!(
            self.text(&["rev-parse", "--is-shallow-repository"])? == "false",
            "Shallow Git repository"
        );
        let format = self.text(&["rev-parse", "--show-object-format"])?;
        ensure!(
            matches!(format.as_str(), "sha1" | "sha256"),
            "Unsupported Git format: {format}"
        );
        Ok(format)
    }

    fn init(&self) -> Result<()> {
        self.bytes(
            &[
                "init",
                "--quiet",
                "--template=",
                "--initial-branch=main",
                "--object-format=sha1",
            ],
            &[],
        )?;
        Ok(())
    }
}

fn writable_anchor(root: &Path) -> Result<&Path> {
    let mut dir = root;
    while !present(dir)? {
        dir = dir.parent().context("missing directory anchor")?;
    }
    let mut probe =
        tempfile::tempfile_in(dir).with_context(|| format!("cannot write to {}", dir.display()))?;
    probe.write_all(&[0])?;
    probe.sync_data()?;
    Ok(dir)
}

pub fn preflight(spec: &Spec) -> Result<Value> {
    fs::read_dir(&spec.source.path).context("source directory is not readable")?;
    writable_anchor(&spec.target.path)?;
    let state = writable_anchor(&spec.state_dir)?;
    let target = Repository::new(&spec.target.path);
    let init = !present(&target.root.join(".git"))?;
    ensure!(
        !init || spec.target.git.auto_init,
        "No Git repository at target and autoInit is disabled"
    );
    let scratch = tempfile::tempdir_in(state)?;
    let probe = Repository::new(scratch.path());
    let version = probe.text(&["--version"])?;
    probe.init()?;
    let tree = probe.text(&["mktree"])?;
    let commit = probe.text(&["commit-tree", &tree, "-m", "probe"])?;
    probe.bytes(
        &[
            "merge-tree",
            "--write-tree",
            &format!("--merge-base={commit}"),
            "--name-only",
            "-z",
            &commit,
            &commit,
        ],
        &[],
    )?;
    scratch.close()?;
    if init {
        Ok(json!({"version": version, "initializationRequired": true}))
    } else {
        Ok(json!({"version": version, "initializationRequired": false, "format": target.format()?}))
    }
}

impl Git {
    pub fn open(spec: &Spec, run_id: &str) -> Result<Self> {
        ensure!(valid_id(run_id), "invalid run ID");
        if !present(&spec.target.path.join(".git"))? {
            ensure!(
                spec.target.git.auto_init,
                "No Git repository at target and autoInit is disabled"
            );
            fs::create_dir_all(&spec.target.path)?;
            Repository::new(&spec.target.path).init()?;
        }
        Self::read_only(spec, run_id)
    }

    pub fn read_only(spec: &Spec, run_id: &str) -> Result<Self> {
        ensure!(valid_id(run_id), "invalid run ID");
        let repo = Repository::new(&spec.target.path.canonicalize()?);
        let length = match repo.format()?.as_str() {
            "sha1" => 40,
            "sha256" => 64,
            other => bail!("Unsupported Git format: {other}"),
        };
        repo.text(&["check-ref-format", &format!("refs/raa/{run_id}/head")])?;
        Ok(Self {
            repo,
            state: spec.state_dir.clone(),
            run: run_id.into(),
            zero: "0".repeat(length),
        })
    }

    pub fn repository(&self) -> Result<PathBuf> {
        let common = self.repo.common()?;
        ensure!(
            common.file_name().is_some_and(|name| name == ".git"),
            "Private checkouts require a Git common directory under the primary worktree"
        );
        Ok(common.parent().context("missing primary worktree")?.into())
    }

    fn oid<'a>(&self, oid: &'a str) -> Result<&'a str> {
        ensure!(
            oid.len() == self.zero.len()
                && oid
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
            "invalid Git object ID"
        );
        Ok(oid)
    }

    fn output_oid(&self, bytes: &[u8]) -> Result<String> {
        Ok(self
            .oid(std::str::from_utf8(bytes)?.trim_end_matches('\n'))?
            .to_owned())
    }

    pub fn initial(&self) -> Result<String> {
        let (status, head) =
            self.repo
                .invoke(&["rev-parse", "--verify", "--quiet", "HEAD"], &[], &[1])?;
        if status.success() {
            let oid = self.output_oid(&head)?;
            self.tree(&oid)?;
            return Ok(oid);
        }
        let tree = self.repo.text(&["mktree"])?;
        self.commit(
            &tree,
            None,
            &format!("Empty target\n\nRAA-Run: {}\nRAA-Kind: init", self.run),
        )
    }
}
