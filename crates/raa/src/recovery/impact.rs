use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Context, Result, bail, ensure};
use rusqlite::Connection;
use serde::Serialize;

pub(super) fn downstream<'a>(
    roots: impl IntoIterator<Item = &'a str>,
    edges: impl IntoIterator<Item = (&'a str, &'a str)>,
) -> BTreeSet<&'a str> {
    let mut dependents = BTreeMap::<_, Vec<_>>::new();
    for (node, dependency) in edges {
        dependents.entry(dependency).or_default().push(node);
    }
    let mut pending: Vec<_> = roots.into_iter().collect();
    let mut affected = BTreeSet::new();
    while let Some(id) = pending.pop() {
        if affected.insert(id)
            && let Some(children) = dependents.get(id)
        {
            pending.extend(children);
        }
    }
    affected
}

pub(super) struct Unit {
    pub id: String,
    done: bool,
    pub base: Option<String>,
    pub branch: Option<String>,
    pub merged: Option<String>,
    pub checkpoint: Option<String>,
}

pub(super) struct Task {
    pub id: String,
    pub unit: String,
    done: bool,
    pub base: Option<String>,
    pub commit: Option<String>,
}

pub(super) struct Snapshot {
    pub head: String,
    pub units: Vec<Unit>,
    pub tasks: Vec<Task>,
    pub impact: Impact,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Impact {
    target_kind: &'static str,
    pub unit_id: String,
    pub task_id: Option<String>,
    pub invalidated_units: Vec<String>,
    pub invalidated_tasks: Vec<String>,
    preserved_units: Vec<String>,
    pub preserved_tasks: Vec<String>,
}

impl Impact {
    pub fn selector(&self) -> String {
        format!(
            "{}:{}",
            self.target_kind,
            self.task_id.as_ref().unwrap_or(&self.unit_id)
        )
    }
}

fn edges(db: &Connection, sql: &str) -> Result<Vec<(String, String)>> {
    Ok(db
        .prepare(sql)?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?)
}

pub(super) fn snapshot(db: &Connection, target: &str) -> Result<Snapshot> {
    let head = db
        .query_row("SELECT head_commit FROM runs", [], |row| {
            row.get::<_, Option<String>>(0)
        })?
        .context("Run has no recorded head commit")?;
    let units = db
        .prepare(
            "SELECT id,status='done',base_commit,branch_commit,merged_commit,c.commit_sha
         FROM units LEFT JOIN checkpoints c ON c.name='unit:'||units.id ORDER BY order_index,id",
        )?
        .query_map([], |r| {
            Ok(Unit {
                id: r.get(0)?,
                done: r.get(1)?,
                base: r.get(2)?,
                branch: r.get(3)?,
                merged: r.get(4)?,
                checkpoint: r.get(5)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let tasks = db.prepare(
        "SELECT id,unit_id,status='done',base_commit,commit_sha FROM tasks ORDER BY unit_id,order_index,id",
    )?
        .query_map([], |r| Ok(Task {
            id: r.get(0)?,
            unit: r.get(1)?,
            done: r.get(2)?,
            base: r.get(3)?,
            commit: r.get(4)?,
        }))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let (kind, id) = target.split_once(':').unwrap_or(("", target));
    let unit = matches!(kind, "" | "unit") && units.iter().any(|u| u.id == id);
    let task = tasks
        .iter()
        .find(|t| matches!(kind, "" | "task") && t.id == id);
    ensure!(
        !unit || task.is_none(),
        "Ambiguous target {target}; qualify it with unit: or task:"
    );
    let (target_kind, owner, task_id) = match (unit, task) {
        (true, _) => ("unit", id, None),
        (_, Some(t)) => ("task", t.unit.as_str(), Some(id.to_owned())),
        _ => bail!("Unknown target: {target}"),
    };

    let unit_edges = edges(
        db,
        include_str!("../../../../src/state/sql/read-model/read-unit-deps.sql"),
    )?;
    let affected = downstream(
        [owner],
        unit_edges.iter().map(|(a, b)| (a.as_str(), b.as_str())),
    );
    let task_edges = edges(
        db,
        include_str!("../../../../src/state/sql/read-model/read-task-deps.sql"),
    )?;
    let invalid = downstream(
        task_id.as_deref(),
        task_edges.iter().map(|(a, b)| (a.as_str(), b.as_str())),
    );

    let mut invalidated_units = Vec::new();
    let mut invalidated_tasks = Vec::new();
    let mut preserved_units = Vec::new();
    let mut preserved_tasks = Vec::new();
    let mut by_unit = BTreeMap::<_, Vec<_>>::new();
    for t in &tasks {
        if affected.contains(t.unit.as_str())
            && (task_id.is_none() || t.unit != owner || invalid.contains(t.id.as_str()))
        {
            by_unit
                .entry(t.unit.as_str())
                .or_default()
                .push(t.id.clone());
        } else if t.done {
            preserved_tasks.push(t.id.clone());
        }
    }
    for u in &units {
        if affected.contains(u.id.as_str()) {
            invalidated_units.push(u.id.clone());
        } else if u.done {
            preserved_units.push(u.id.clone());
        }
    }
    if task_id.is_some() {
        invalidated_units.sort_by_key(|id| id != owner);
        invalidated_tasks.extend(by_unit.remove(owner).into_iter().flatten());
        invalidated_tasks.extend(by_unit.into_values().flatten());
    } else {
        for id in &invalidated_units {
            if let Some(group) = by_unit.remove(id.as_str()) {
                invalidated_tasks.extend(group);
            }
        }
    }
    let impact = Impact {
        target_kind,
        unit_id: owner.to_owned(),
        task_id,
        invalidated_units,
        invalidated_tasks,
        preserved_units,
        preserved_tasks,
    };
    Ok(Snapshot {
        head,
        units,
        tasks,
        impact,
    })
}
