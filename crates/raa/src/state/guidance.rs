use super::{Store, now, writer};
use crate::config::Spec;
use anyhow::{Result, ensure};
use rusqlite::{Transaction, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub(super) fn sync(tx: &Transaction<'_>, entries: &[String], time: i64) -> Result<()> {
    let mut desired: BTreeSet<_> = entries.iter().map(String::as_str).collect();
    let existing = tx.prepare(
        "SELECT id, body, active FROM guidance WHERE origin = 'config' AND scope = 'global' ORDER BY id",
    )?.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, bool>(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, body, current) in existing {
        let active = desired.remove(body.as_str());
        if current != active {
            tx.execute(
                "UPDATE guidance SET active = ? WHERE id = ?",
                params![active, id],
            )?;
        }
    }
    for body in entries {
        if desired.remove(body.as_str()) {
            tx.execute(
                "INSERT INTO guidance(scope, body, origin, created_at) VALUES('global', ?, 'config', ?)",
                params![body, time],
            )?;
        }
    }
    Ok(())
}

impl Store {
    pub fn guidance(&self, unit: Option<&str>, task: Option<&str>) -> Result<Vec<String>> {
        self.read(|db| {
            Ok(db
                .prepare(include_str!(
                    "../../../../src/state/sql/read-active-guidance.sql"
                ))?
                .query_map(params![unit, unit, task, task], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?)
        })
    }
}

fn edit(
    spec: &Spec,
    apply: impl FnOnce(&Transaction<'_>, i64) -> Result<(i64, Value)>,
) -> Result<Value> {
    let (mut db, run) = writer(spec, false)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let time = now()?;
    let changed = tx.execute(
        "UPDATE runs SET revision = revision + 1, updated_at = ? WHERE id = ? AND identity = ?",
        params![time, run, spec.identity()],
    )?;
    ensure!(changed == 1, "Run changed while updating guidance");
    let (id, detail) = apply(&tx, time)?;
    let entry = tx.query_row("SELECT * FROM guidance WHERE id = ?", [id], |r| {
        Ok(json!({
            "id": id, "scope": r.get::<_, String>("scope")?,
            "targetId": r.get::<_, Option<String>>("target_id")?,
            "body": r.get::<_, String>("body")?, "active": r.get::<_, bool>("active")?,
            "origin": r.get::<_, String>("origin")?, "createdAt": r.get::<_, i64>("created_at")?
        }))
    })?;
    tx.execute(
        "INSERT INTO events(kind, target, detail_json, created_at) VALUES('guidance', ?, ?, ?)",
        params![
            entry["targetId"].as_str().unwrap_or("global"),
            detail.to_string(),
            time
        ],
    )?;
    tx.commit()?;
    Ok(entry)
}

pub fn add_guidance(spec: &Spec, scope: &str, target: Option<&str>, body: &str) -> Result<Value> {
    ensure!(!body.trim().is_empty(), "Guidance cannot be empty");
    edit(spec, |tx, time| {
        let valid = match (scope, target) {
            ("global", None) => true,
            ("unit", Some(id)) => tx
                .prepare("SELECT 1 FROM units WHERE id = ?")?
                .exists([id])?,
            ("task", Some(id)) => tx
                .prepare("SELECT 1 FROM tasks WHERE id = ?")?
                .exists([id])?,
            _ => false,
        };
        ensure!(valid, "Unknown guidance target for scope {scope}");
        let id = tx
            .prepare("INSERT INTO guidance(scope, target_id, body, created_at) VALUES(?, ?, ?, ?)")?
            .insert(params![scope, target, body, time])?;
        Ok((
            id,
            json!({"action": "add", "id": id, "scope": scope, "body": body}),
        ))
    })
}

pub fn toggle(spec: &Spec, id: i64, active: bool) -> Result<Value> {
    edit(spec, |tx, _| {
        let changed = tx.execute(
            "UPDATE guidance SET active = ? WHERE id = ?",
            params![active, id],
        )?;
        ensure!(changed == 1, "Unknown guidance id: {id}");
        Ok((
            id,
            json!({"action": if active {"enable"} else {"disable"}, "id": id}),
        ))
    })
}
