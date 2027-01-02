use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Context, Result, ensure};
use rusqlite::{Transaction, params};

use crate::workspace::{Commit, Git};

use super::impact::{Snapshot, Task};

struct Branch {
    unit: String,
    base: String,
    tip: String,
    tree: String,
    tasks: Vec<TaskRevision>,
}

struct TaskRevision {
    id: String,
    base: Option<String>,
    commit: Option<String>,
}

struct Merge {
    unit: String,
    commit: String,
    tree: String,
}

#[derive(Default)]
struct Conflicts {
    units: BTreeSet<String>,
    resolved: Vec<String>,
}

pub(super) struct Changes {
    pub head: String,
    pub tree: String,
    pub resolved: Vec<String>,
    pub partial: Option<String>,
    reverify: BTreeSet<String>,
    branches: Vec<Branch>,
    merges: Vec<Merge>,
}

impl Changes {
    pub fn apply(&self, tx: &Transaction<'_>, now: i64) -> Result<()> {
        for merge in &self.merges {
            tx.execute(
                "UPDATE units SET merged_commit=?,updated_at=? WHERE id=? AND merged_commit IS NOT NULL",
                params![merge.commit, now, merge.unit],
            )?;
            tx.execute(
                "UPDATE checkpoints SET commit_sha=?,tree_sha=? WHERE name=?",
                params![merge.commit, merge.tree, format!("unit:{}", merge.unit)],
            )?;
        }
        for branch in &self.branches {
            tx.execute(
                "UPDATE units SET base_commit=?,branch_commit=?,branch_tree=?,updated_at=? WHERE id=?",
                params![branch.base, branch.tip, branch.tree, now, branch.unit],
            )?;
            for task in &branch.tasks {
                tx.execute(
                    "UPDATE tasks SET base_commit=?,commit_sha=?,updated_at=? WHERE id=? AND unit_id=?",
                    params![task.base, task.commit, now, task.id, branch.unit],
                )?;
            }
        }
        for unit in &self.reverify {
            tx.execute(
                "UPDATE units SET needs_reverify=1,updated_at=? WHERE id=? AND status='done'",
                params![now, unit],
            )?;
        }
        Ok(())
    }
}

struct Replay<'a, R> {
    git: &'a Git,
    resolve: R,
    conflicts: Conflicts,
}

impl<F, R> Replay<'_, R>
where
    R: Fn(String, Vec<String>, String) -> F,
    F: Future<Output = Result<String>> + Send,
{
    async fn apply(&mut self, commit: &Commit, onto: &str, owner: Option<&str>) -> Result<String> {
        if commit.parent == onto {
            return Ok(commit.oid.clone());
        }
        let (candidate, paths) =
            self.git
                .merge(&commit.parent, onto, &commit.oid, &commit.message)?;
        if paths.is_empty() {
            return Ok(candidate);
        }
        let unit = owner.context("Replay conflict has no owning unit")?;
        let result = (self.resolve)(candidate, paths, unit.to_owned()).await?;
        self.conflicts.units.insert(unit.to_owned());
        self.conflicts
            .resolved
            .push(commit.task.as_deref().unwrap_or(unit).to_owned());
        self.git
            .commit_tree(&self.git.tree(&result)?, onto, &commit.message)
    }

    async fn branch(
        &mut self,
        unit: &str,
        base: &str,
        tip: &str,
        anchor: &str,
        tasks: &[&Task],
        discard: Option<&BTreeSet<&str>>,
    ) -> Result<Branch> {
        let mut cursor = anchor.to_owned();
        let mut mapping = BTreeMap::from([(base.to_owned(), cursor.clone())]);
        for commit in self.git.commits(base, tip)? {
            if discard.is_none_or(|ids| commit.task.as_deref().is_some_and(|id| !ids.contains(id)))
            {
                cursor = self.apply(&commit, &cursor, Some(unit)).await?;
            }
            mapping.insert(commit.oid, cursor.clone());
        }
        let mapped = |oid: &Option<String>| -> Result<Option<String>> {
            oid.as_ref()
                .map(|old| {
                    mapping
                        .get(old)
                        .cloned()
                        .with_context(|| format!("Task revision {old} is not in branch {unit}"))
                })
                .transpose()
        };
        let mut remapped = Vec::new();
        for task in tasks {
            if discard.is_none_or(|ids| !ids.contains(task.id.as_str())) {
                remapped.push(TaskRevision {
                    id: task.id.clone(),
                    base: mapped(&task.base)?,
                    commit: mapped(&task.commit)?,
                });
            }
        }
        Ok(Branch {
            unit: unit.to_owned(),
            base: anchor.to_owned(),
            tree: self.git.tree(&cursor)?,
            tip: cursor,
            tasks: remapped,
        })
    }
}

pub(super) async fn prepare<F>(
    git: &Git,
    snapshot: &Snapshot,
    base: &str,
    resolve: impl Fn(String, Vec<String>, String) -> F,
) -> Result<Changes>
where
    F: Future<Output = Result<String>> + Send,
{
    let mut replay = Replay {
        git,
        resolve,
        conflicts: Conflicts::default(),
    };
    let impact = &snapshot.impact;
    let invalid: BTreeSet<_> = impact
        .invalidated_units
        .iter()
        .map(String::as_str)
        .collect();
    let owners: BTreeMap<_, _> = snapshot
        .units
        .iter()
        .filter_map(|u| u.merged.as_deref().map(|oid| (oid, u.id.as_str())))
        .collect();
    let mut head = base.to_owned();
    let mut mapping = BTreeMap::from([(base.to_owned(), head.clone())]);
    for commit in git.commits(base, &snapshot.head)? {
        let owner = commit
            .unit
            .as_deref()
            .or_else(|| owners.get(commit.oid.as_str()).copied());
        let finalization = matches!(
            (owner, commit.kind.as_deref()),
            (_, Some("finalize")) | (None, Some("check" | "repair"))
        );
        if !finalization && owner.is_none_or(|id| !invalid.contains(id)) {
            head = replay.apply(&commit, &head, owner).await?;
        }
        mapping.insert(commit.oid, head.clone());
    }

    let preserved: BTreeSet<_> = impact.preserved_tasks.iter().map(String::as_str).collect();
    let discarded: BTreeSet<_> = impact
        .invalidated_tasks
        .iter()
        .map(String::as_str)
        .collect();
    let mut tasks = BTreeMap::<_, Vec<_>>::new();
    for task in &snapshot.tasks {
        tasks.entry(&task.unit).or_default().push(task);
    }
    let mut partial = None;
    let mut merges = Vec::new();
    let mut branches = Vec::new();
    for unit in &snapshot.units {
        let members = tasks.get(&unit.id).map_or(&[][..], Vec::as_slice);
        let affected = invalid.contains(unit.id.as_str());
        if affected {
            if unit.id != impact.unit_id
                || impact.task_id.is_none()
                || !members.iter().any(|t| preserved.contains(t.id.as_str()))
            {
                continue;
            }
            partial = Some(unit.id.clone());
        } else if let Some(old) = unit.checkpoint.as_ref().or(unit.merged.as_ref()) {
            let commit = mapping
                .get(old)
                .with_context(|| format!("Missing merge for {}", unit.id))?;
            if commit != old {
                merges.push(Merge {
                    unit: unit.id.clone(),
                    commit: commit.clone(),
                    tree: git.tree(commit)?,
                });
            }
        }
        let (Some(old), Some(tip)) = (&unit.base, &unit.branch) else {
            ensure!(
                !affected,
                "Cannot replay sibling tasks without branch {}",
                unit.id
            );
            continue;
        };
        let anchor = mapping
            .get(old)
            .with_context(|| format!("Missing head anchor for {}", unit.id))?;
        if affected || anchor != old {
            let discard = affected.then_some(&discarded);
            branches.push(
                replay
                    .branch(&unit.id, old, tip, anchor, members, discard)
                    .await?,
            );
        }
    }
    Ok(Changes {
        tree: git.tree(&head)?,
        head,
        partial,
        branches,
        merges,
        reverify: replay.conflicts.units,
        resolved: replay.conflicts.resolved,
    })
}
