mod impact;
mod replan;
mod replay;

use std::{
    collections::BTreeSet,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Transaction, params};
use serde_json::{Value, json};

use crate::{
    config::Spec,
    domain::valid_id,
    state::{self, Store},
    workspace::Git,
};

pub use replan::{patch, preserved};

pub fn preview(spec: &Spec, target: &str) -> Result<Value> {
    let mut db = state::reader(spec)?;
    let tx = db.transaction()?;
    let result = impact::snapshot(&tx, target)?;
    tx.commit()?;
    Ok(serde_json::to_value(result.impact)?)
}

struct Recovery<'a> {
    kind: &'static str,
    target: &'a str,
    previous: &'a str,
    head: &'a str,
    tree: &'a str,
    status: &'static str,
    result: Value,
}

impl Recovery<'_> {
    fn publish(
        mut self,
        store: &Store,
        git: &Git,
        apply: impl FnOnce(&Transaction<'_>, i64) -> Result<()>,
    ) -> Result<Value> {
        let desired = store.write(|tx| {
            let now = i64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis())?;
            let mut protected = state::refs(tx)?;
            ensure!(
                protected.get("head").map(String::as_str) == Some(self.previous),
                "Run head changed during recovery"
            );
            apply(tx, now)?;
            tx.execute(
                "UPDATE runs SET head_commit=?,head_tree=?,status=?,error=NULL WHERE id=?",
                params![self.head, self.tree, self.status, store.run_id],
            )?;
            let desired = state::refs(tx)?;
            let mut archive = None;
            let mut archived = BTreeSet::new();
            for (suffix, oid) in &protected {
                let save_head = suffix == "head" && self.kind == "rewind";
                if suffix.starts_with("checkpoints/")
                    || (!save_head && desired.get(suffix) == Some(oid))
                    || !archived.insert(oid)
                {
                    continue;
                }
                let label = match suffix.strip_prefix("units/") {
                    Some(id) => format!("{}-unit-{id}", self.kind),
                    None => self.kind.to_owned(),
                };
                let reference = git.archive(suffix, &label)?
                    .with_context(|| format!("Missing accepted ref {suffix}"))?;
                archive.get_or_insert(reference);
            }
            self.result["archiveRef"] = json!(archive);
            tx.execute(
                "INSERT INTO events(session_id,kind,target,from_commit,to_commit,archive_ref,detail_json,created_at)
                 VALUES(?,?,?,?,?,?,?,?)",
                params![store.session, self.kind, self.target, self.previous, self.head, archive, self.result.to_string(), now],
            )?;
            protected.extend(desired.clone());
            git.reconcile(&protected)?;
            Ok(desired)
        })?;
        git.reconcile(&desired)
            .context("Recovery committed; obsolete Git refs require reconciliation")?;
        Ok(self.result)
    }
}

fn reset_unit(tx: &Transaction<'_>, id: &str, now: i64) -> Result<()> {
    tx.execute(
        "UPDATE units SET status='pending',base_commit=NULL,branch_commit=NULL,branch_tree=NULL,
         merged_commit=NULL,needs_reverify=0,repair_attempts=0,review_rounds=0,updated_at=? WHERE id=?",
        params![now, id],
    )?;
    tx.execute(
        "UPDATE tasks SET status='pending',base_commit=NULL,commit_sha=NULL,attempts=0,updated_at=? WHERE unit_id=?",
        params![now, id],
    )?;
    Ok(())
}

pub fn rewind(store: &Store, git: &Git, name: &str) -> Result<Value> {
    let (stage, status) = match name {
        "init" => (0, "init"),
        "plan" => (1, "planned"),
        "skeleton" => (2, "scaffolded"),
        "final" => bail!("Cannot rewind to final checkpoint"),
        n if n.strip_prefix("unit:").is_some_and(valid_id) => (3, "paused"),
        _ => bail!("Unknown checkpoint: {name}"),
    };
    let previous = store.head()?.context("Run has no recorded head commit")?;
    let checkpoints: Vec<(String, i64, String, String)> = store.read(|db| {
        let mut query = db.prepare(
            "SELECT name,stage,commit_sha,tree_sha FROM checkpoints c
             ORDER BY stage,COALESCE((SELECT max(id) FROM events WHERE kind='checkpoint' AND target=c.name),c.rowid)",
        )?;
        let rows = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    })?;
    let at = checkpoints
        .iter()
        .position(|(n, s, _, _)| n == name && *s == stage)
        .with_context(|| format!("Unknown checkpoint: {name}"))?;
    let (_, _, head, tree) = &checkpoints[at];
    ensure!(&git.tree(head)? == tree, "Checkpoint {name} tree mismatch");
    let discarded: Vec<_> = checkpoints[at + 1..].iter().map(|cp| &cp.0).collect();
    let result = json!({"target":name,"fromCommit":previous,"toCommit":head,"discardedCheckpoints":discarded});
    let recovery = Recovery {
        kind: "rewind",
        target: name,
        previous: &previous,
        head,
        tree,
        status,
        result,
    };
    recovery.publish(store, git, |tx, now| {
        for checkpoint in &discarded {
            tx.execute("DELETE FROM checkpoints WHERE name=?", [checkpoint])?;
        }
        if stage == 0 {
            tx.execute("DELETE FROM units", [])?;
            tx.execute("DELETE FROM guidance WHERE scope IN ('unit','task')", [])?;
            tx.execute(
                "UPDATE runs SET architecture=NULL,skipped_sources_json='[]' WHERE id=?",
                [&store.run_id],
            )?;
        } else {
            let mut query = tx.prepare(
                "SELECT id FROM units WHERE NOT EXISTS (SELECT 1 FROM checkpoints WHERE name='unit:'||units.id)",
            )?;
            let pending = query.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
            for unit in pending {
                reset_unit(tx, &unit, now)?;
            }
        }
        Ok(())
    })
}

pub async fn undo<F>(
    store: &Store,
    git: &Git,
    target: &str,
    resolve: impl Fn(String, Vec<String>, String) -> F,
) -> Result<Value>
where
    F: Future<Output = Result<String>> + Send,
{
    let snapshot = store.read(|db| impact::snapshot(db, target))?;
    let impact = &snapshot.impact;
    let base = store
        .checkpoint("skeleton")?
        .or(store.checkpoint("init")?)
        .context("Missing undo baseline")?;
    let changes = replay::prepare(git, &snapshot, &base, resolve).await?;
    let mut result = serde_json::to_value(impact)?;
    result["head"] = json!({"commit":changes.head,"tree":changes.tree});
    result["conflictResolved"] = json!(changes.resolved);
    let recovery = Recovery {
        kind: "undo",
        target: &impact.selector(),
        previous: &snapshot.head,
        head: &changes.head,
        tree: &changes.tree,
        status: "paused",
        result,
    };
    recovery.publish(store, git, |tx, now| {
        tx.execute("DELETE FROM checkpoints WHERE name='final'", [])?;
        for id in &impact.invalidated_units {
            tx.execute(
                "DELETE FROM checkpoints WHERE name=?",
                [format!("unit:{id}")],
            )?;
            if changes.partial.as_ref() != Some(id) {
                reset_unit(tx, id, now)?;
            }
        }
        if let Some(partial) = &changes.partial {
            tx.execute(
                "UPDATE units SET status='running',merged_commit=NULL,needs_reverify=0,
                 repair_attempts=0,review_rounds=0,updated_at=? WHERE id=?",
                params![now, partial],
            )?;
            for id in &impact.invalidated_tasks {
                tx.execute(
                    "UPDATE tasks SET status='pending',base_commit=NULL,commit_sha=NULL,
                     attempts=0,updated_at=? WHERE unit_id=? AND id=?",
                    params![now, partial, id],
                )?;
            }
        }
        changes.apply(tx, now)
    })
}
