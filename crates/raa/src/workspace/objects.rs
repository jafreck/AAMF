use super::{Commit, Git, Repository};
use crate::{config::Spec, domain::valid_path, languages};
use anyhow::{Context, Result, ensure};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

fn names(bytes: &[u8]) -> Result<Vec<String>> {
    Ok(std::str::from_utf8(bytes)?
        .split_terminator('\0')
        .map(str::to_owned)
        .collect())
}

fn trailer(value: &str) -> Option<String> {
    let value = value.trim_end_matches('\n');
    (!value.is_empty()).then(|| value.to_owned())
}

impl Git {
    pub fn tree(&self, oid: &str) -> Result<String> {
        let tree = self.repo.bytes(
            &[
                "rev-parse",
                "--verify",
                &format!("{}^{{tree}}", self.oid(oid)?),
            ],
            &[],
        )?;
        self.output_oid(&tree)
    }

    pub fn parent(&self, oid: &str) -> Result<String> {
        let parent = self.repo.bytes(
            &["rev-parse", "--verify", &format!("{}^1", self.oid(oid)?)],
            &[],
        )?;
        self.output_oid(&parent)
    }

    pub fn files(&self, oid: &str) -> Result<Vec<String>> {
        names(
            &self
                .repo
                .bytes(&["ls-tree", "-r", "-z", "--name-only", self.oid(oid)?], &[])?,
        )
    }

    pub fn read(&self, oid: &str, path: &str) -> Result<Vec<u8>> {
        self.repo.bytes(
            &["cat-file", "blob", &format!("{}:{path}", self.oid(oid)?)],
            &[],
        )
    }

    pub fn changed(&self, from: &str, to: &str) -> Result<Vec<String>> {
        names(&self.repo.bytes(
            &[
                "diff-tree",
                "-r",
                "-z",
                "--no-renames",
                "--name-only",
                self.oid(from)?,
                self.oid(to)?,
                "--",
            ],
            &[],
        )?)
    }

    pub fn diff(&self, from: &str, to: &str) -> Result<String> {
        self.patch(from, to, None)
    }

    pub fn diff_file(&self, from: &str, to: &str, path: &str) -> Result<String> {
        self.patch(from, to, Some(path))
    }

    fn patch(&self, from: &str, to: &str, path: Option<&str>) -> Result<String> {
        let mut args = vec![
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--no-color",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            self.oid(from)?,
            self.oid(to)?,
            "--",
        ];
        args.extend(path);
        let bytes = self.repo.bytes(&args, &[])?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    pub(super) fn commit(&self, tree: &str, parent: Option<&str>, message: &str) -> Result<String> {
        ensure!(
            !message.contains('\0') && !message.trim().is_empty(),
            "invalid commit message"
        );
        let mut args = vec!["commit-tree", self.oid(tree)?];
        if let Some(parent) = parent {
            args.extend(["-p", self.oid(parent)?]);
        }
        let message = format!("{}\n", message.trim_end_matches('\n'));
        self.output_oid(&self.repo.bytes(&args, message.as_bytes())?)
    }

    pub fn commit_tree(&self, tree: &str, parent: &str, message: &str) -> Result<String> {
        self.commit(tree, Some(parent), message)
    }

    pub fn commits(&self, base: &str, tip: &str) -> Result<Vec<Commit>> {
        let range = format!("{}..{}", self.oid(base)?, self.oid(tip)?);
        let format = concat!(
            "--format=%H%x00%P%x00%B%x00",
            "%(trailers:key=RAA-Unit,valueonly,unfold)%x00",
            "%(trailers:key=RAA-Task,valueonly,unfold)%x00",
            "%(trailers:key=RAA-Kind,valueonly,unfold)"
        );
        let output = self.repo.bytes(
            &[
                "log",
                "--no-patch",
                "--no-show-signature",
                "--no-notes",
                "--first-parent",
                "--reverse",
                "-z",
                format,
                &range,
                "--",
            ],
            &[],
        )?;
        let fields = std::str::from_utf8(&output)?
            .split_terminator('\0')
            .collect::<Vec<_>>();
        let mut commits = Vec::new();
        let mut previous = base;
        for entry in fields.chunks(6) {
            ensure!(entry.len() == 6, "truncated Git log record");
            let parent = entry[1].split(' ').next().context("missing first parent")?;
            ensure!(
                parent == previous,
                "Git history is not on the requested first-parent chain"
            );
            previous = self.oid(entry[0])?;
            commits.push(Commit {
                oid: previous.into(),
                parent: parent.into(),
                message: entry[2].into(),
                unit: trailer(entry[3]),
                task: trailer(entry[4]),
                kind: trailer(entry[5]),
            });
        }
        ensure!(
            previous == tip,
            "Git history did not reach the requested tip"
        );
        Ok(commits)
    }

    pub fn merge(
        &self,
        base: &str,
        ours: &str,
        theirs: &str,
        message: &str,
    ) -> Result<(String, Vec<String>)> {
        let (status, bytes) = self.repo.invoke(
            &[
                "merge-tree",
                "--write-tree",
                &format!("--merge-base={}", self.oid(base)?),
                "--name-only",
                "-z",
                self.oid(ours)?,
                self.oid(theirs)?,
            ],
            &[],
            &[1],
        )?;
        let mut parts = bytes.split(|b| *b == 0);
        let tree = self.output_oid(parts.next().context("missing Git merge tree")?)?;
        let mut conflicts = Vec::new();
        if !status.success() {
            for path in parts.take_while(|s| !s.is_empty()) {
                conflicts.push(std::str::from_utf8(path)?.to_owned());
            }
            ensure!(!conflicts.is_empty(), "merge failed without conflict paths");
        }
        Ok((self.commit_tree(&tree, ours, message)?, conflicts))
    }

    fn indexed(
        &self,
        base: &str,
        change: impl FnOnce(&Repository) -> Result<()>,
    ) -> Result<String> {
        fs::create_dir_all(&self.state)?;
        let dir = tempfile::tempdir_in(&self.state)?;
        let mut repo = self.repo.clone();
        repo.index = Some(dir.path().join("index"));
        repo.bytes(&["read-tree", self.oid(base)?], &[])?;
        change(&repo)?;
        let tree = repo.bytes(&["write-tree"], &[])?;
        dir.close()?;
        self.output_oid(&tree)
    }

    pub fn assets(
        &self,
        parent: &str,
        snapshot: &Path,
        files: &BTreeMap<String, String>,
    ) -> Result<String> {
        if files.is_empty() {
            return Ok(parent.into());
        }
        let snapshot = snapshot.canonicalize()?;
        let tree = self.indexed(parent, |repo| {
            let mut updates = Vec::new();
            for (target, source) in files {
                ensure!(
                    valid_path(source) && valid_path(target),
                    "invalid asset path"
                );
                let path = snapshot.join(source);
                let meta = path.symlink_metadata()?;
                ensure!(
                    meta.is_file() && path.canonicalize()? == path,
                    "invalid snapshot asset: {source}"
                );
                #[cfg(unix)]
                let executable = std::os::unix::fs::MetadataExt::mode(&meta) & 0o111 != 0;
                #[cfg(not(unix))]
                let executable = false;
                let mode = if executable { "100755" } else { "100644" };
                let blob = self.output_oid(
                    &repo.bytes(&["hash-object", "-w", "--stdin"], &fs::read(path)?)?,
                )?;
                updates.extend_from_slice(format!("{mode} {blob}\t{target}\0").as_bytes());
            }
            repo.bytes(&["update-index", "-z", "--index-info"], &updates)?;
            Ok(())
        })?;
        if self.tree(parent)? == tree {
            return Ok(parent.into());
        }
        self.commit_tree(
            &tree,
            parent,
            &format!(
                "scaffold:deliverables\n\nRAA-Run: {}\nRAA-Kind: scaffold",
                self.run
            ),
        )
    }

    pub fn normalize(
        &self,
        parent: &str,
        candidate: &str,
        message: &str,
        spec: &Spec,
    ) -> Result<String> {
        if parent == candidate {
            return Ok(parent.into());
        }
        ensure!(
            self.parent(candidate)? == parent,
            "unexpected private commit parent"
        );
        let changes = self.repo.bytes(
            &[
                "diff-tree",
                "-r",
                "-z",
                "--raw",
                "--no-renames",
                self.oid(parent)?,
                self.oid(candidate)?,
                "--",
            ],
            &[],
        )?;
        let adapter = languages::target(spec)?;
        let mut entries = std::str::from_utf8(&changes)?.split_terminator('\0');
        let mut reset = Vec::new();
        while let Some(header) = entries.next() {
            let path = entries.next().context("truncated Git tree change")?;
            let mode = header.split(' ').nth(1).context("missing Git mode")?;
            ensure!(
                matches!(mode, "100644" | "100755" | "000000"),
                "Refusing non-regular Git entry: {path}"
            );
            if adapter.ignored(path) {
                reset.extend_from_slice(path.as_bytes());
                reset.push(0);
            }
        }
        let tree = if reset.is_empty() {
            self.tree(candidate)?
        } else {
            self.indexed(candidate, |repo| {
                repo.bytes(
                    &[
                        "reset",
                        "-q",
                        parent,
                        "--pathspec-from-file=-",
                        "--pathspec-file-nul",
                    ],
                    &reset,
                )?;
                Ok(())
            })?
        };
        if tree == self.tree(parent)? {
            return Ok(parent.into());
        }
        self.commit_tree(&tree, parent, message)
    }

    pub async fn capture(
        &self,
        session: &cadre::Session,
        lease: &cadre::Info,
        parent: &str,
        message: &str,
        spec: &Spec,
    ) -> Result<String> {
        let target = session.use_lease(lease);
        let status = target.inspect().await?;
        ensure!(
            status.branch.is_empty() && status.head == parent,
            "expected a private checkout at the requested parent"
        );
        if status.clean {
            return Ok(parent.into());
        }
        let tree = target
            .stage(parent)
            .await?
            .staged_tree
            .context("missing staged tree")?;
        if tree == self.tree(parent)? {
            return Ok(parent.into());
        }
        let candidate = target
            .commit_if_tree("RAA private candidate", parent, &tree)
            .await?
            .head;
        let git = self.clone();
        let spec = spec.clone();
        let parent = parent.to_owned();
        let message = message.to_owned();
        tokio::task::spawn_blocking(move || {
            git.finish_candidate(&parent, &candidate, &message, &spec)
        })
        .await?
    }

    fn finish_candidate(
        &self,
        parent: &str,
        candidate: &str,
        message: &str,
        spec: &Spec,
    ) -> Result<String> {
        let revision = self.normalize(parent, candidate, message, spec);
        let retained = format!("refs/cadre/candidates/{}", self.oid(candidate)?);
        let cleanup = self.repo.bytes(
            &["update-ref", "--no-deref", "-d", &retained, candidate],
            &[],
        );
        match (revision, cleanup) {
            (Err(cause), Err(cleanup)) => {
                Err(cause.context(format!("cleanup also failed: {cleanup}")))
            }
            (revision, Ok(_)) => revision,
            (Ok(_), Err(cleanup)) => Err(cleanup),
        }
    }
}
