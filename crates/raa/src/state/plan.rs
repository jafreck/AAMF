use super::{Store, now};
use crate::domain::{Plan, SkippedSource, SourceRange, Task, Unit};
use anyhow::{Result, ensure};
use rusqlite::{Connection, Row, Transaction, params, types::Null};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

fn edges(db: &Connection, sql: &str) -> Result<BTreeMap<String, Vec<String>>> {
    let mut map = BTreeMap::new();
    let mut stmt = db.prepare(sql)?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        map.entry(row.get(0)?)
            .or_insert_with(Vec::new)
            .push(row.get(1)?);
    }
    Ok(map)
}

fn list<T: DeserializeOwned>(row: &Row<'_>, field: &str) -> Result<Vec<T>> {
    let raw: Option<String> = row.get(field)?;
    Ok(serde_json::from_str(raw.as_deref().unwrap_or("[]"))?)
}

fn load(db: &Connection) -> Result<Option<Plan>> {
    let (architecture, skipped): (Option<String>, String) = db.query_row(
        "SELECT architecture, skipped_sources_json FROM runs",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let Some(architecture) = architecture else {
        return Ok(None);
    };
    let mut task_deps = edges(
        db,
        include_str!("../../../../src/state/sql/read-model/read-task-deps.sql"),
    )?;
    let mut unit_deps = edges(
        db,
        include_str!("../../../../src/state/sql/read-model/read-unit-deps.sql"),
    )?;
    let mut tasks: BTreeMap<String, Vec<Task>> = BTreeMap::new();
    let mut query = db.prepare(include_str!(
        "../../../../src/state/sql/read-model/read-tasks.sql"
    ))?;
    let mut rows = query.query([])?;
    while let Some(r) = rows.next()? {
        let id: String = r.get("id")?;
        tasks.entry(r.get("unit_id")?).or_default().push(Task {
            depends_on: task_deps.remove(&id).unwrap_or_default(),
            id,
            description: r.get("description")?,
            sources: list(r, "sources_json")?,
            paths: list(r, "paths_json")?,
            estimated_lines: r.get("estimated_lines")?,
            ranges: list(r, "ranges_json")?,
        });
    }
    let mut units = Vec::new();
    let mut query = db.prepare(include_str!(
        "../../../../src/state/sql/read-model/read-units.sql"
    ))?;
    let mut rows = query.query([])?;
    while let Some(r) = rows.next()? {
        let id: String = r.get("id")?;
        units.push(Unit {
            tasks: tasks.remove(&id).unwrap_or_default(),
            depends_on: unit_deps.remove(&id).unwrap_or_default(),
            id,
            root: r.get("root")?,
            package_name: r.get("package_name")?,
            contract: r.get("contract")?,
            sources: list(r, "sources_json")?,
            ranges: list(r, "ranges_json")?,
            source_lines: r.get("source_lines")?,
            ..Default::default()
        });
    }
    ensure!(!units.is_empty(), "Stored plan has no units");
    Ok(Some(Plan {
        architecture,
        skipped_sources: serde_json::from_str(&skipped)?,
        units,
    }))
}

fn ranges(input: &[SourceRange]) -> Result<Option<String>> {
    Ok((!input.is_empty())
        .then(|| serde_json::to_string(input))
        .transpose()?)
}

fn insert_tasks(tx: &Transaction<'_>, unit: &Unit, time: i64) -> Result<()> {
    let ids: BTreeSet<_> = unit.tasks.iter().map(|t| &t.id).collect();
    let mut collision =
        tx.prepare("SELECT 1 FROM units WHERE id = ? UNION ALL SELECT 1 FROM tasks WHERE id = ?")?;
    let mut insert = tx.prepare(include_str!("../../../../src/state/sql/insert-task.sql"))?;
    for (index, task) in unit.tasks.iter().enumerate() {
        ensure!(
            !collision.exists([&task.id, &task.id])?,
            "Task ID collision: {}",
            task.id
        );
        insert.execute(params![
            task.id,
            unit.id,
            task.description,
            serde_json::to_string(&task.sources)?,
            serde_json::to_string(&task.paths)?,
            ranges(&task.ranges)?,
            task.estimated_lines,
            "pending",
            Null,
            Null,
            0,
            index,
            time
        ])?;
    }
    let mut dep = tx.prepare("INSERT INTO task_deps(task_id, depends_on) VALUES(?, ?)")?;
    for task in &unit.tasks {
        for dependency in &task.depends_on {
            ensure!(
                ids.contains(dependency),
                "Task dependency outside unit {}: {dependency}",
                unit.id
            );
            dep.execute([&task.id, dependency])?;
        }
    }
    Ok(())
}

fn prune_guidance(tx: &Transaction<'_>) -> Result<()> {
    tx.execute(
        "DELETE FROM guidance WHERE scope = 'task' AND target_id NOT IN (SELECT id FROM tasks)",
        [],
    )?;
    tx.execute(
        "DELETE FROM guidance WHERE scope = 'unit' AND target_id NOT IN (SELECT id FROM units)",
        [],
    )?;
    Ok(())
}

pub fn apply_plan(tx: &Transaction<'_>, plan: &Plan, preserved: &BTreeSet<String>) -> Result<()> {
    ensure!(!plan.units.is_empty(), "A plan must contain units");
    let time = now()?;
    tx.execute(
        "UPDATE runs SET architecture = ?, skipped_sources_json = ?, status = CASE WHEN architecture IS NULL THEN 'planned' ELSE status END",
        params![plan.architecture, serde_json::to_string(&plan.skipped_sources)?],
    )?;
    tx.execute("DELETE FROM unit_deps", [])?;
    let ids = tx
        .prepare("SELECT id FROM units")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    for id in ids {
        if !preserved.contains(&id) {
            tx.execute("DELETE FROM units WHERE id = ?", [&id])?;
        }
    }
    let mut insert = tx.prepare(include_str!("../../../../src/state/sql/insert-unit.sql"))?;
    let mut update = tx.prepare(
        "UPDATE units SET root = ?, package_name = ?, contract = ?, sources_json = ?, ranges_json = ?,
         source_lines = ?, order_index = ?, updated_at = ? WHERE id = ?",
    )?;
    let mut seen = BTreeSet::new();
    for (index, unit) in plan.units.iter().enumerate() {
        ensure!(seen.insert(unit.id.clone()), "Duplicate unit: {}", unit.id);
        ensure!(
            unit.clusters.is_empty() && unit.exclude_sources.is_empty(),
            "Unresolved unit: {}",
            unit.id
        );
        let sources = serde_json::to_string(&unit.sources)?;
        let ranges = ranges(&unit.ranges)?;
        if preserved.contains(&unit.id) {
            let changed = update.execute(params![
                unit.root,
                unit.package_name,
                unit.contract,
                sources,
                ranges,
                unit.source_lines,
                index,
                time,
                unit.id
            ])?;
            ensure!(changed == 1, "Unknown preserved unit: {}", unit.id);
        } else {
            insert.execute(params![
                unit.id,
                unit.root,
                unit.package_name,
                unit.contract,
                sources,
                ranges,
                unit.source_lines,
                "pending",
                Null,
                Null,
                Null,
                0,
                0,
                0,
                index,
                time
            ])?;
        }
    }
    ensure!(
        preserved.is_subset(&seen),
        "Preserved unit missing from plan"
    );
    let mut insert_dep = tx.prepare("INSERT INTO unit_deps(unit_id, depends_on) VALUES(?, ?)")?;
    for unit in &plan.units {
        for dep in &unit.depends_on {
            insert_dep.execute([&unit.id, dep])?;
        }
        if !preserved.contains(&unit.id) {
            insert_tasks(tx, unit, time)?;
        }
    }
    ensure!(
        !tx.prepare("SELECT 1 FROM units JOIN tasks USING(id)")?
            .exists([])?,
        "Unit and task IDs collide"
    );
    prune_guidance(tx)
}

impl Store {
    pub fn plan(&self) -> Result<Option<Plan>> {
        self.read(load)
    }

    pub fn save_plan(&self, plan: &Plan) -> Result<()> {
        self.write(|tx| {
            let planned: BTreeMap<_, _> = plan.units.iter().map(|u| (&u.id, u)).collect();
            let preserved = load(tx)?
                .into_iter()
                .flat_map(|p| p.units)
                .filter(|u| planned.get(&u.id) == Some(&u))
                .map(|u| u.id)
                .collect();
            apply_plan(tx, plan, &preserved)
        })
    }

    pub fn save_tasks(&self, unit: &Unit) -> Result<()> {
        self.save_tasks_with_skips(unit, &[])
    }

    pub fn save_tasks_with_skips(&self, unit: &Unit, skipped: &[SkippedSource]) -> Result<()> {
        self.write(|tx| {
            let time = now()?;
            if !skipped.is_empty() {
                let raw: String = tx.query_row("SELECT skipped_sources_json FROM runs", [], |r| r.get(0))?;
                let prior: Vec<SkippedSource> = serde_json::from_str(&raw)?;
                let merged: BTreeMap<_, _> = prior.iter().chain(skipped).map(|s| (&s.path, s)).collect();
                tx.execute("UPDATE runs SET skipped_sources_json = ?",
                    [serde_json::to_string(&merged.into_values().collect::<Vec<_>>())?])?;
            }
            let changed = tx.execute(
                "UPDATE units SET sources_json = ?, ranges_json = ?, source_lines = ?, updated_at = ? WHERE id = ?",
                params![serde_json::to_string(&unit.sources)?, ranges(&unit.ranges)?, unit.source_lines, time, unit.id],
            )?;
            ensure!(changed == 1, "Unknown unit: {}", unit.id);
            tx.execute("DELETE FROM tasks WHERE unit_id = ?", [&unit.id])?;
            insert_tasks(tx, unit, time)?;
            prune_guidance(tx)
        })
    }

    pub fn unit(&self, id: &str) -> Result<Value> {
        self.read(|db| {
            Ok(db.query_row("SELECT * FROM units WHERE id = ?", [id], |r| {
                Ok(json!({
                    "id": id, "status": r.get::<_, String>("status")?,
                    "baseCommit": r.get::<_, Option<String>>("base_commit")?,
                    "branchCommit": r.get::<_, Option<String>>("branch_commit")?,
                    "branchTree": r.get::<_, Option<String>>("branch_tree")?,
                    "mergedCommit": r.get::<_, Option<String>>("merged_commit")?,
                    "needsReverify": r.get::<_, bool>("needs_reverify")?,
                    "repairAttempts": r.get::<_, u32>("repair_attempts")?,
                    "reviewRounds": r.get::<_, u32>("review_rounds")?
                }))
            })?)
        })
    }

    pub fn task(&self, id: &str) -> Result<Value> {
        self.read(|db| {
            Ok(db.query_row("SELECT * FROM tasks WHERE id = ?", [id], |r| {
                Ok(json!({
                    "id": id, "unitId": r.get::<_, String>("unit_id")?,
                    "status": r.get::<_, String>("status")?,
                    "baseCommit": r.get::<_, Option<String>>("base_commit")?,
                    "attempts": r.get::<_, u32>("attempts")?,
                    "commitSha": r.get::<_, Option<String>>("commit_sha")?
                }))
            })?)
        })
    }

    pub fn set_unit(
        &self,
        id: &str,
        status: &str,
        base: Option<&str>,
        branch: Option<(&str, &str)>,
    ) -> Result<()> {
        self.write(|tx| {
            let (oid, tree) = branch.unzip();
            let changed = tx.execute(
                "UPDATE units SET status = ?, base_commit = coalesce(?, base_commit),
                 branch_commit = coalesce(?, branch_commit), branch_tree = coalesce(?, branch_tree),
                 updated_at = ? WHERE id = ?",
                params![status, base, oid, tree, now()?, id],
            )?;
            ensure!(changed == 1, "Unknown unit: {id}");
            Ok(())
        })
    }

    pub fn set_task(
        &self,
        id: &str,
        status: &str,
        base: Option<&str>,
        commit: Option<&str>,
    ) -> Result<()> {
        self.write(|tx| {
            let changed = tx.execute(
                "UPDATE tasks SET status = ?1, base_commit = coalesce(?2, base_commit), commit_sha = coalesce(?3, commit_sha),
                 attempts = attempts + (?1 = 'running'), updated_at = ?4 WHERE id = ?5",
                params![status, base, commit, now()?, id],
            )?;
            ensure!(changed == 1, "Unknown task: {id}");
            Ok(())
        })
    }

    pub fn set_task_tip(&self, id: &str, oid: &str, tree: &str) -> Result<()> {
        self.write(|tx| {
            let time = now()?;
            let changed = tx.execute(
                "UPDATE units SET branch_commit = ?, branch_tree = ?, updated_at = ? WHERE id = (SELECT unit_id FROM tasks WHERE id = ?)",
                params![oid, tree, time, id],
            )?;
            ensure!(changed == 1, "Unknown task: {id}");
            tx.execute(
                "UPDATE tasks SET status = 'done', commit_sha = ?, updated_at = ? WHERE id = ?",
                params![oid, time, id],
            )?;
            Ok(())
        })
    }

    pub fn progress(&self, unit: &str, repair: bool) -> Result<()> {
        self.write(|tx| {
            let changed = tx.execute(
                "UPDATE units SET repair_attempts = repair_attempts + ?, review_rounds = review_rounds + ?, updated_at = ? WHERE id = ?",
                params![repair, !repair, now()?, unit],
            )?;
            ensure!(changed == 1, "Unknown unit: {unit}");
            Ok(())
        })
    }
}
