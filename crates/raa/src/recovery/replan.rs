use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Result, ensure};

use crate::{
    domain::{Plan, PlanPatch, SkippedSource},
    knowledge::expand,
    state::Store,
};

use super::impact::downstream;

pub fn preserved(current: &Plan, next: &Plan, done: &BTreeSet<String>) -> Result<BTreeSet<String>> {
    let previous: BTreeMap<_, _> = current.units.iter().map(|u| (&u.id, u)).collect();
    let mut unchanged = BTreeSet::new();
    let mut changed = Vec::new();
    for unit in &next.units {
        if previous.get(&unit.id) == Some(&unit) {
            unchanged.insert(unit.id.clone());
        } else {
            changed.push(unit.id.as_str());
        }
    }
    for id in done {
        ensure!(
            unchanged.contains(id),
            "Replan cannot remove or modify completed unit {id}"
        );
    }
    let edges = next
        .units
        .iter()
        .flat_map(|u| u.depends_on.iter().map(|d| (u.id.as_str(), d.as_str())));
    let invalidated = downstream(changed, edges);
    unchanged.retain(|id| done.contains(id) || !invalidated.contains(id.as_str()));
    Ok(unchanged)
}

pub fn patch(store: &Store, plan: &Plan, patch: PlanPatch) -> Result<Plan> {
    let done = store.read(|db| {
        Ok(db
            .prepare("SELECT id FROM units WHERE status='done'")?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<BTreeSet<String>>>()?)
    })?;
    let mut next = plan.clone();
    if let Some(architecture) = patch.architecture {
        next.architecture = architecture;
    }
    let removed: BTreeSet<_> = patch.remove_units.into_iter().collect();
    for id in &removed {
        ensure!(
            plan.units.iter().any(|u| &u.id == id),
            "Cannot remove unknown unit: {id}"
        );
    }
    next.units.retain(|u| !removed.contains(&u.id));
    let mut changed = BTreeSet::new();
    for replacement in patch.units {
        let id = &replacement.id;
        ensure!(
            !removed.contains(id),
            "Unit cannot be both removed and updated: {id}"
        );
        ensure!(
            changed.insert(id.clone()),
            "Duplicate replacement unit: {id}"
        );
        if let Some(existing) = next.units.iter_mut().find(|u| &u.id == id) {
            *existing = replacement;
        } else {
            next.units.push(replacement);
        }
    }
    ensure!(!next.units.is_empty(), "Replan cannot remove every unit");
    preserved(plan, &next, &done)?;
    if !patch.skipped_sources.is_empty() || !patch.remove_skipped_sources.is_empty() {
        next.skipped_sources = skipped(plan, patch.remove_skipped_sources, patch.skipped_sources)?;
    }
    Ok(next)
}

fn skipped(
    plan: &Plan,
    remove: Vec<String>,
    mut entries: Vec<SkippedSource>,
) -> Result<Vec<SkippedSource>> {
    let mut skipped: BTreeMap<_, _> = plan
        .skipped_sources
        .iter()
        .cloned()
        .map(|s| (s.path.clone(), s))
        .collect();
    let paths: Vec<_> = skipped.keys().cloned().collect();
    let mut removed = BTreeSet::new();
    for pattern in remove {
        for path in expand(&pattern, &paths)? {
            skipped.remove(&path);
            removed.insert(path);
        }
    }

    let mut files = BTreeSet::from_iter(paths);
    for unit in &plan.units {
        files.extend(unit.sources.iter().cloned());
        files.extend(unit.tasks.iter().flat_map(|t| t.sources.iter().cloned()));
    }
    let files: Vec<_> = files.into_iter().collect();
    entries.sort_by_key(|entry| files.binary_search(&entry.path).is_err());
    let mut updated = BTreeSet::new();
    for entry in entries {
        for path in expand(&entry.path, &files)? {
            ensure!(
                !removed.contains(&path),
                "Skipped source cannot be both removed and updated: {path}"
            );
            if !updated.insert(path.clone()) {
                ensure!(path != entry.path, "Duplicate skipped source: {path}");
                continue;
            }
            skipped.insert(
                path.clone(),
                SkippedSource {
                    path,
                    reason: entry.reason.clone(),
                },
            );
        }
    }
    Ok(skipped.into_values().collect())
}
