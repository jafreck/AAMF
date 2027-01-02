use std::{
    cmp::Reverse,
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

use anyhow::{Context, Result, ensure};
use lore::{Index, Membership, Partition, Scope, Snapshot, VertexId};

use super::{Source, expand};
use crate::{
    config::Spec,
    domain::{Plan, SkippedSource, SourceRange, Task, Unit, paths_overlap, valid_id, valid_path},
    languages,
};

type Parts = BTreeMap<String, Vec<SourceRange>>;
type Dependencies = BTreeMap<String, BTreeSet<String>>;

fn reaches(deps: &Dependencies, from: &str, to: &str) -> bool {
    let mut stack = vec![from];
    let mut seen = BTreeSet::new();
    while let Some(node) = stack.pop() {
        if node == to {
            return true;
        }
        if seen.insert(node)
            && let Some(next) = deps.get(node)
        {
            stack.extend(next.iter().map(String::as_str));
        }
    }
    false
}

fn dependencies<'a>(
    nodes: impl Iterator<Item = (&'a String, &'a Vec<String>)>,
) -> Result<Dependencies> {
    let mut result = Dependencies::new();
    for (id, required) in nodes {
        let unique: BTreeSet<_> = required.iter().cloned().collect();
        ensure!(
            unique.len() == required.len(),
            "Duplicate dependency in {id}"
        );
        ensure!(
            result.insert(id.clone(), unique).is_none(),
            "Duplicate work ID: {id}"
        );
    }
    for (id, required) in &result {
        for target in required {
            ensure!(
                result.contains_key(target),
                "Unknown dependency {target} in {id}"
            );
            ensure!(
                !reaches(&result, target, id),
                "Cyclic dependency: {id} -> {target}"
            );
        }
    }
    Ok(result)
}

fn skips(source: &Source, entries: &[SkippedSource]) -> Result<BTreeMap<String, SkippedSource>> {
    let mut skipped = BTreeMap::new();
    for item in entries {
        ensure!(
            !item.reason.trim().is_empty(),
            "Missing reason for skipping {}",
            item.path
        );
        if source.lines.contains_key(&item.path) {
            ensure!(
                skipped.insert(item.path.clone(), item.clone()).is_none(),
                "Duplicate skipped source: {}",
                item.path
            );
        }
    }
    for item in entries
        .iter()
        .filter(|item| !source.lines.contains_key(&item.path))
    {
        for path in expand(&item.path, &source.files)? {
            skipped
                .entry(path.clone())
                .or_insert_with(|| SkippedSource {
                    path,
                    reason: item.reason.clone(),
                });
        }
    }
    Ok(skipped)
}

fn check_skips(
    spec: &Spec,
    view: &Snapshot,
    skipped: &BTreeMap<String, SkippedSource>,
) -> Result<()> {
    if skipped.is_empty() {
        return Ok(());
    }
    for path in &spec.source.entry_points {
        ensure!(
            !skipped.contains_key(path),
            "Required entry point cannot be skipped: {path}"
        );
    }
    for edge in view.file_graph(Default::default())?.edges {
        ensure!(
            !skipped.contains_key(&edge.target_file) || skipped.contains_key(&edge.source_file),
            "Cannot skip {}: referenced by {}",
            edge.target_file,
            edge.source_file
        );
    }
    Ok(())
}

fn merge(ranges: &mut Vec<SourceRange>) {
    ranges.sort();
    let mut merged: Vec<SourceRange> = Vec::new();
    for range in ranges.drain(..) {
        if let Some(last) = merged.last_mut()
            && range.start <= last.end.saturating_add(1)
        {
            last.end = last.end.max(range.end);
        } else {
            merged.push(range);
        }
    }
    *ranges = merged;
}

fn by_file(source: &Source, ranges: &[SourceRange]) -> Result<Parts> {
    let mut grouped = Parts::new();
    for range in ranges {
        ensure!(
            range.start > 0
                && range.start <= range.end
                && source
                    .lines
                    .get(&range.path)
                    .is_some_and(|count| range.end <= *count),
            "Range outside source: {}:{}-{}",
            range.path,
            range.start,
            range.end
        );
        grouped
            .entry(range.path.clone())
            .or_default()
            .push(range.clone());
    }
    Ok(grouped)
}

fn task_parts(source: &Source, tasks: &[Task], owned: Option<&Parts>) -> Result<Parts> {
    let mut assigned = Parts::new();
    for task in tasks {
        ensure!(
            !task.sources.is_empty() && task.estimated_lines != Some(0),
            "Invalid task: {}",
            task.id
        );
        let mut ranges = by_file(source, &task.ranges)?;
        let mut seen = BTreeSet::new();
        for path in &task.sources {
            ensure!(
                seen.insert(path) && source.lines.contains_key(path),
                "Unknown or duplicate source {path} in {}",
                task.id
            );
            let slices = ranges.remove(path).unwrap_or_default();
            if let Some(parts) = owned {
                let allowed = parts
                    .get(path)
                    .with_context(|| format!("Task {} outside unit ownership: {path}", task.id))?;
                if !allowed.is_empty() {
                    ensure!(
                        !slices.is_empty()
                            && slices.iter().all(|s| contains(allowed, s.start, s.end)),
                        "Task {} must stay inside owned ranges of {path}",
                        task.id
                    );
                }
            }
            if let Some(previous) = assigned.get_mut(path) {
                if slices.is_empty() {
                    previous.clear();
                } else if !previous.is_empty() {
                    previous.extend(slices);
                }
            } else {
                assigned.insert(path.clone(), slices);
            }
        }
        ensure!(
            ranges.is_empty(),
            "Unassigned source in ranges for {}",
            task.id
        );
    }
    for parts in assigned.values_mut() {
        merge(parts);
    }
    Ok(assigned)
}

fn ownership(
    source: &Source,
    unit: &Unit,
    communities: &BTreeMap<String, Membership>,
) -> Result<Parts> {
    if unit.clusters.is_empty() && unit.sources.is_empty() && unit.ranges.is_empty() {
        ensure!(
            unit.exclude_sources.is_empty(),
            "excludeSources without ownership in {}",
            unit.id
        );
        return task_parts(source, &unit.tasks, None);
    }
    let mut parts = Parts::new();
    for cluster in &unit.clusters {
        for slice in &communities[cluster].ranges {
            parts
                .entry(slice.path.clone())
                .or_default()
                .push(SourceRange {
                    path: slice.path.clone(),
                    start: slice.start.try_into()?,
                    end: slice.end.try_into()?,
                });
        }
    }
    for cluster in &unit.clusters {
        for path in &communities[cluster].files {
            parts.insert(path.clone(), Vec::new());
        }
    }
    for pattern in &unit.sources {
        for path in expand(pattern, &source.files)? {
            parts.insert(path, Vec::new());
        }
    }
    for (path, slices) in by_file(source, &unit.ranges)? {
        parts.entry(path).or_default().extend(slices);
    }
    for pattern in &unit.exclude_sources {
        for path in expand(pattern, &source.files)? {
            parts.remove(&path);
        }
    }
    for slices in parts.values_mut() {
        merge(slices);
    }
    Ok(parts)
}

fn scope(parts: &Parts) -> Result<Scope> {
    let mut result = Scope::new();
    for (path, slices) in parts {
        if slices.is_empty() {
            result = result.file(path);
        }
        for range in slices {
            result = result.lines(
                path,
                usize::try_from(range.start)?..=usize::try_from(range.end)?,
            );
        }
    }
    Ok(result)
}

fn contains(ranges: &[SourceRange], start: u32, end: u32) -> bool {
    ranges
        .iter()
        .any(|part| part.start <= start && end <= part.end)
}

fn task_coverage(view: &Snapshot, source: &Source, unit: &Unit, owned: &Parts) -> Result<()> {
    if unit.tasks.is_empty() {
        return Ok(());
    }
    let assigned = task_parts(source, &unit.tasks, Some(owned))?;
    for (path, required) in owned {
        let slices = assigned
            .get(path)
            .with_context(|| format!("Tasks in {} omit {path}", unit.id))?;
        if !required.is_empty() {
            ensure!(
                required.iter().all(|s| contains(slices, s.start, s.end)),
                "Tasks in {} leave gaps in split file {path}",
                unit.id
            );
        } else if !slices.is_empty() && !contains(slices, 1, source.lines[path]) {
            let inspection = view.inspect_file(path)?;
            let mut declarations = inspection
                .symbols
                .iter()
                .filter(|symbol| symbol.parent_id.is_none())
                .peekable();
            ensure!(
                declarations.peek().is_some(),
                "Tasks do not cover all lines in {path}"
            );
            for symbol in declarations {
                ensure!(
                    contains(
                        slices,
                        symbol.start_line.try_into()?,
                        symbol.end_line.try_into()?
                    ),
                    "Uncovered symbol {} in {path}",
                    symbol.name
                );
            }
        }
    }
    Ok(())
}

fn paths(spec: &Spec, source: &Source, units: &[Unit]) -> Result<()> {
    let target = languages::target(spec)?;
    let mut ids = BTreeSet::new();
    let mut assets: BTreeSet<_> = source.deliverables.keys().collect();
    assets.extend(
        spec.source
            .assets
            .iter()
            .filter(|asset| matches!(asset.role, crate::config::AssetRole::Deliverable))
            .filter_map(|asset| asset.target_path.as_ref()),
    );
    for (i, unit) in units.iter().enumerate() {
        for id in std::iter::once(&unit.id).chain(unit.tasks.iter().map(|task| &task.id)) {
            ensure!(
                valid_id(id) && ids.insert(id),
                "Invalid or duplicate work ID: {id}"
            );
        }
        ensure!(
            (unit.root == "." || valid_path(&unit.root))
                && !units[..i]
                    .iter()
                    .any(|prior| paths_overlap(&prior.root, &unit.root)),
            "Invalid or overlapping unit root: {}",
            unit.root
        );
        let deps = dependencies(unit.tasks.iter().map(|task| (&task.id, &task.depends_on)))?;
        for (n, task) in unit.tasks.iter().enumerate() {
            let mut seen = BTreeSet::new();
            ensure!(
                !task.paths.is_empty(),
                "Task {} requires target paths",
                task.id
            );
            for path in &task.paths {
                ensure!(
                    seen.insert(path)
                        && valid_path(path)
                        && (unit.root == "." || Path::new(path).starts_with(&unit.root)),
                    "Invalid or duplicate path outside unit {}: {path}",
                    unit.id
                );
                ensure!(
                    !target.ignored(path),
                    "Task {} targets ignored build artifact: {path}",
                    task.id
                );
                ensure!(
                    !assets.iter().any(|asset| paths_overlap(path, asset)),
                    "Task {} overlaps a deliverable: {path}",
                    task.id
                );
            }
            for prior in &unit.tasks[..n] {
                if task
                    .paths
                    .iter()
                    .any(|a| prior.paths.iter().any(|b| paths_overlap(a, b)))
                {
                    ensure!(
                        reaches(&deps, &task.id, &prior.id) || reaches(&deps, &prior.id, &task.id),
                        "Unordered tasks {} and {} have overlapping target paths",
                        prior.id,
                        task.id
                    );
                }
            }
        }
    }
    Ok(())
}

pub fn validate(spec: &Spec, source: &Source, plan: &mut Plan) -> Result<()> {
    validate_locked(spec, source, plan, &BTreeSet::new())
}

pub fn validate_locked(
    spec: &Spec,
    source: &Source,
    plan: &mut Plan,
    locked: &BTreeSet<String>,
) -> Result<()> {
    ensure!(
        !plan.units.is_empty() && !plan.architecture.is_empty(),
        "Missing plan or architecture"
    );
    paths(spec, source, &plan.units)?;
    let mut deps = dependencies(plan.units.iter().map(|unit| (&unit.id, &unit.depends_on)))?;
    let skipped = skips(source, &plan.skipped_sources)?;
    let view = Index::open(&source.db_path)?.snapshot()?;
    let clusters = plan
        .units
        .iter()
        .flat_map(|unit| unit.clusters.clone())
        .collect::<Vec<_>>();
    let communities = if clusters.is_empty() {
        BTreeMap::new()
    } else {
        view.resolve_communities(&clusters)?
    };
    let mut partition = Partition::new();
    let mut owners = BTreeMap::<String, usize>::new();
    let mut scopes = Vec::new();
    for unit in &plan.units {
        let parts = ownership(source, unit, &communities)?;
        ensure!(!parts.is_empty(), "Unit {} owns no files", unit.id);
        for path in parts.keys() {
            ensure!(
                !skipped.contains_key(path),
                "Skipped source also assigned: {path}"
            );
            *owners.entry(path.clone()).or_default() += 1;
        }
        scopes.push(parts);
    }
    for path in &spec.source.entry_points {
        ensure!(
            owners.contains_key(path),
            "Required entry point must be assigned: {path}"
        );
    }
    check_skips(spec, &view, &skipped)?;
    for (unit, parts) in plan.units.iter().zip(&mut scopes) {
        if unit.sources.is_empty() && unit.ranges.is_empty() && unit.clusters.is_empty() {
            for (path, ranges) in parts.iter_mut() {
                if owners[path] == 1 {
                    ranges.clear();
                }
            }
        }
        task_coverage(&view, source, unit, parts)?;
        partition = partition.group(&unit.id, scope(parts)?);
    }
    let partition = view.resolve_partition(&partition)?;
    let graph = partition.dependency_graph(&Default::default())?;
    let coverage = graph.coverage();
    for file in &coverage.unassigned_files {
        ensure!(skipped.contains_key(file), "Uncovered source: {file}");
    }
    for batch in coverage.unassigned_symbols.chunks(512) {
        for symbol in view.symbols_by_id(batch)? {
            let record = symbol.context("Missing uncovered symbol")?;
            ensure!(
                skipped.contains_key(&record.file_path),
                "Uncovered symbol {} in {}",
                record.name,
                record.file_path
            );
        }
    }
    let mut checked = BTreeSet::new();
    for gap in &coverage.uncovered {
        if !skipped.contains_key(&gap.path) && checked.insert(&gap.path) {
            ensure!(
                !view.inspect_file(&gap.path)?.symbols.is_empty(),
                "Incomplete range coverage for {} at {}-{}",
                gap.path,
                gap.start,
                gap.end
            );
        }
    }
    let mut edges = graph.edges().iter().collect::<Vec<_>>();
    edges.sort_by_key(|edge| (Reverse(edge.counts.weight), &edge.from, &edge.to));
    for edge in edges {
        if let (VertexId::Group(from), VertexId::Group(to)) = (&edge.from, &edge.to)
            && !locked.contains(from.as_ref())
            && !reaches(&deps, to.as_ref(), from.as_ref())
        {
            deps.get_mut(from.as_ref())
                .context("Unknown dependency owner")?
                .insert(to.to_string());
        }
    }
    let mut normalized = plan.units.clone();
    for (unit, parts) in normalized.iter_mut().zip(scopes) {
        let membership = partition.members(&unit.id)?;
        unit.source_lines = membership.source_lines.try_into()?;
        if parts.len() > 1 {
            ensure!(
                parts.len() <= usize::try_from(spec.planning.max_unit_files)?,
                "Unit {} exceeds maxUnitFiles: {}",
                unit.id,
                parts.len()
            );
            ensure!(
                unit.source_lines <= spec.planning.max_unit_lines,
                "Unit {} exceeds maxUnitLines: {}",
                unit.id,
                unit.source_lines
            );
        }
        unit.sources = parts.keys().cloned().collect();
        unit.ranges = parts.into_values().flatten().collect();
        unit.clusters.clear();
        unit.exclude_sources.clear();
        if !locked.contains(&unit.id) {
            unit.depends_on = deps
                .remove(&unit.id)
                .context("Missing unit dependencies")?
                .into_iter()
                .collect();
        }
    }
    plan.units = normalized;
    plan.skipped_sources = skipped.into_values().collect();
    Ok(())
}

pub fn expand_unit(
    spec: &Spec,
    source: &Source,
    plan: &mut Plan,
    id: &str,
    tasks: Vec<Task>,
    new_skips: Vec<SkippedSource>,
) -> Result<()> {
    let index = plan
        .units
        .iter()
        .position(|unit| unit.id == id)
        .context("Unknown unit")?;
    let mut unit = plan.units[index].clone();
    ensure!(
        unit.tasks.is_empty() && !tasks.is_empty(),
        "Expected new tasks for deferred unit {id}"
    );
    ensure!(
        unit.clusters.is_empty() && unit.exclude_sources.is_empty(),
        "Unit {id} must be resolved before planning tasks"
    );
    let reserved = plan
        .units
        .iter()
        .flat_map(|unit| std::iter::once(&unit.id).chain(unit.tasks.iter().map(|task| &task.id)))
        .collect::<BTreeSet<_>>();
    for task in &tasks {
        ensure!(
            !reserved.contains(&task.id),
            "Duplicate work ID: {}",
            task.id
        );
    }
    let mut skipped = skips(source, &new_skips)?;
    for path in skipped.keys() {
        ensure!(
            unit.sources.contains(path) && !unit.ranges.iter().any(|s| s.path == *path),
            "Cannot skip {path}: not a whole file owned by {id}"
        );
        unit.source_lines = unit
            .source_lines
            .checked_sub(source.lines[path])
            .context("Invalid resolved source line count")?;
    }
    unit.sources.retain(|path| !skipped.contains_key(path));
    ensure!(
        !unit.sources.is_empty(),
        "Unit {id} cannot skip all sources"
    );
    unit.tasks = tasks;
    paths(spec, source, std::slice::from_ref(&unit))?;
    let view = Index::open(&source.db_path)?.snapshot()?;
    let parts = ownership(source, &unit, &BTreeMap::new())?;
    task_coverage(&view, source, &unit, &parts)?;
    if !skipped.is_empty() {
        skipped.extend(
            plan.skipped_sources
                .iter()
                .map(|skip| (skip.path.clone(), skip.clone())),
        );
        check_skips(spec, &view, &skipped)?;
        plan.skipped_sources = skipped.into_values().collect();
    }
    plan.units[index] = unit;
    Ok(())
}
