use super::Git;
use anyhow::{Context, Result, ensure};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

fn managed(suffix: &str) -> bool {
    suffix == "head" || suffix.starts_with("units/") || suffix.starts_with("checkpoints/")
}

impl Git {
    fn name(&self, suffix: &str) -> Result<String> {
        ensure!(
            managed(suffix) && !suffix.contains('\0'),
            "Invalid run ref: {suffix}"
        );
        Ok(format!("refs/raa/{}/{suffix}", self.run))
    }

    fn verify_commits<'a>(&self, commits: impl IntoIterator<Item = &'a str>) -> Result<()> {
        let ids: BTreeSet<_> = commits.into_iter().collect();
        if ids.is_empty() {
            return Ok(());
        }
        let mut commands = String::new();
        for id in &ids {
            self.oid(id)?;
            commands.push_str(&format!("{id}\n{id}^{{tree}}\n"));
        }
        let out = self.repo.bytes(
            &["cat-file", "--batch-check=%(objectname) %(objecttype)"],
            commands.as_bytes(),
        )?;
        let mut lines = std::str::from_utf8(&out)?.lines();
        for id in ids {
            ensure!(
                lines.next() == Some(format!("{id} commit").as_str())
                    && lines.next().is_some_and(|s| s.ends_with(" tree")),
                "Missing accepted Git revision: {id}"
            );
        }
        Ok(())
    }

    fn refs(&self, pattern: &str) -> Result<BTreeMap<String, String>> {
        let list =
            self.repo
                .text(&["for-each-ref", "--format=%(refname) %(objectname)", pattern])?;
        list.lines()
            .map(|line| {
                let (reference, oid) = line.split_once(' ').context("malformed Git ref")?;
                Ok((reference.into(), self.oid(oid)?.into()))
            })
            .collect()
    }

    fn direct(&self, name: &str) -> Result<()> {
        let (status, _) = self.repo.invoke(
            &["symbolic-ref", "--no-recurse", "--quiet", name],
            &[],
            &[1],
        )?;
        ensure!(!status.success(), "Refusing symbolic Git ref: {name}");
        Ok(())
    }

    fn transaction(&self, stream: &str) -> Result<()> {
        if !stream.is_empty() {
            self.repo.bytes(
                &["update-ref", "--no-deref", "--stdin", "-z"],
                stream.as_bytes(),
            )?;
        }
        Ok(())
    }

    pub fn set_ref(&self, suffix: &str, oid: &str) -> Result<()> {
        self.set_refs(&[suffix], oid)
    }

    pub(crate) fn set_refs(&self, suffixes: &[&str], oid: &str) -> Result<()> {
        self.verify_commits([oid])?;
        let mut updates = String::new();
        for suffix in suffixes {
            let reference = self.name(suffix)?;
            self.direct(&reference)?;
            let current = self.refs(&reference)?;
            let old = current.get(&reference).unwrap_or(&self.zero);
            updates.push_str(&format!("update {reference}\0{oid}\0{old}\0"));
        }
        self.transaction(&updates)
    }

    pub fn reconcile(&self, desired: &BTreeMap<String, String>) -> Result<()> {
        self.verify_commits(desired.values().map(String::as_str))?;
        let prefix = format!("refs/raa/{}/", self.run);
        let mut current = self.refs(&prefix)?;
        let mut stream = String::new();
        for (suffix, oid) in desired {
            let name = self.name(suffix)?;
            let old = current.remove(&name);
            if old.as_ref() != Some(oid) {
                self.direct(&name)?;
                stream.push_str(&format!(
                    "update {name}\0{oid}\0{}\0",
                    old.as_ref().unwrap_or(&self.zero)
                ));
            }
        }
        for (name, old) in current {
            if let Some(suffix) = name.strip_prefix(&prefix)
                && suffix != "head"
                && managed(suffix)
            {
                self.direct(&name)?;
                stream.push_str(&format!("delete {name}\0{old}\0"));
            }
        }
        self.transaction(&stream)
    }

    pub fn archive(&self, suffix: &str, label: &str) -> Result<Option<String>> {
        let source = self.name(suffix)?;
        self.direct(&source)?;
        let Some(oid) = self.refs(&source)?.remove(&source) else {
            return Ok(None);
        };
        ensure!(!label.contains('\0'), "invalid archive label");
        let name = format!("refs/raa/{}/archive/{label}-{}", self.run, Uuid::new_v4());
        self.transaction(&format!("verify {source}\0{oid}\0create {name}\0{oid}\0"))?;
        Ok(Some(name))
    }

    pub fn export(&self, oid: &str, dest: &str, expected: Option<&str>) -> Result<()> {
        ensure!(
            dest.starts_with("refs/heads/") || dest.starts_with("refs/tags/"),
            "Invalid export ref: {dest}"
        );
        self.repo.bytes(&["check-ref-format", dest], &[])?;
        self.verify_commits([oid])?;
        self.direct(dest)?;
        let worktrees = self
            .repo
            .bytes(&["worktree", "list", "--porcelain", "-z"], &[])?;
        let branch = format!("branch {dest}");
        ensure!(
            !worktrees.split(|b| *b == 0).any(|record| {
                if cfg!(any(windows, target_os = "macos")) {
                    record.eq_ignore_ascii_case(branch.as_bytes())
                } else {
                    record == branch.as_bytes()
                }
            }),
            "Cannot export to checked-out branch {dest}"
        );
        let current = self.refs(dest)?;
        let old = current.get(dest).unwrap_or(&self.zero);
        if let Some(expected) = expected {
            ensure!(
                self.oid(expected)? == old,
                "Export compare-and-swap failed for {dest}"
            );
        }
        self.repo
            .bytes(&["update-ref", "--no-deref", dest, oid, old], &[])?;
        Ok(())
    }
}
