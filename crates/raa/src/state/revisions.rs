use super::{Store, now};
use crate::domain::valid_id;
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::BTreeMap;

pub fn refs(db: &Connection) -> Result<BTreeMap<String, String>> {
    let mut refs = BTreeMap::new();
    let head: Option<String> = db.query_row("SELECT head_commit FROM runs", [], |r| r.get(0))?;
    if let Some(head) = head {
        refs.insert("head".to_owned(), head);
    }
    for (prefix, sql) in [
        (
            "units",
            "SELECT id, branch_commit FROM units WHERE branch_commit IS NOT NULL",
        ),
        ("checkpoints", "SELECT name, commit_sha FROM checkpoints"),
    ] {
        let mut stmt = db.prepare(sql)?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let name: String = row.get(0)?;
            refs.insert(format!("{prefix}/{}", name.replace(':', "/")), row.get(1)?);
        }
    }
    Ok(refs)
}

impl Store {
    pub fn head(&self) -> Result<Option<String>> {
        self.read(|db| Ok(db.query_row("SELECT head_commit FROM runs", [], |r| r.get(0))?))
    }

    pub fn set_head(&self, oid: &str, tree: &str) -> Result<()> {
        self.write(|tx| {
            tx.execute(
                "UPDATE runs SET head_commit = ?, head_tree = ?",
                [oid, tree],
            )?;
            Ok(())
        })
    }

    pub fn refs(&self) -> Result<BTreeMap<String, String>> {
        self.read(refs)
    }

    pub fn checkpoint(&self, name: &str) -> Result<Option<String>> {
        self.read(|db| {
            Ok(db
                .query_row(
                    "SELECT commit_sha FROM checkpoints WHERE name = ?",
                    [name],
                    |r| r.get(0),
                )
                .optional()?)
        })
    }

    pub fn publish(&self, name: &str, oid: &str, tree: &str) -> Result<()> {
        let (stage, status, unit) = match name {
            "init" => (0, "init", None),
            "plan" => (1, "planned", None),
            "skeleton" => (2, "scaffolded", None),
            "final" => (4, "completed", None),
            _ => {
                let id = name
                    .strip_prefix("unit:")
                    .filter(|id| valid_id(id))
                    .context("Invalid checkpoint name")?;
                (3, "running", Some(id))
            }
        };
        self.write(|tx| {
            let time = now()?;
            if let Some(id) = unit {
                let changed = tx.execute(
                    "UPDATE units SET status = 'done', needs_reverify = 0, updated_at = ?,
                     merged_commit = CASE WHEN (SELECT head_tree FROM runs) = ? THEN merged_commit ELSE ? END
                     WHERE id = ?",
                    params![time, tree, oid, id],
                )?;
                ensure!(changed == 1, "Unknown unit: {id}");
            }
            tx.execute("UPDATE runs SET head_commit = ?, head_tree = ?, status = ?", [oid, tree, status])?;
            tx.execute(
                "INSERT OR REPLACE INTO checkpoints(name, stage, commit_sha, tree_sha, unit_id, created_at) VALUES(?, ?, ?, ?, ?, ?)",
                params![name, stage, oid, tree, unit, time],
            )?;
            tx.execute(
                "INSERT INTO events(session_id, kind, target, to_commit, created_at) VALUES(?, 'checkpoint', ?, ?, ?)",
                params![self.session, name, oid, time],
            )?;
            Ok(())
        })
    }
}
