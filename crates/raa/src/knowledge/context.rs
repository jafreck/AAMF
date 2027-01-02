use std::{
    cmp::Reverse,
    collections::{BTreeMap, BTreeSet},
};

use anyhow::{Context, Result, ensure};
use lore::{Direction, EdgeKind, Index, RelationsOptions, Snapshot, SymbolId, SymbolRecord};
use serde_json::{Value, json};

use super::{Source, snapshot::Manifest};
use crate::domain::{SourceRange, Unit};

impl Source {
    pub fn can_inline_tasks(&self) -> bool {
        self.files.len() <= 20 && self.lines.values().map(|&n| u64::from(n)).sum::<u64>() <= 5000
    }

    pub fn overview(&self) -> Result<Value> {
        let view = Index::open(&self.db_path)?.snapshot()?;
        let communities = view.community_graph(Default::default())?;
        let mut overview = json!({"communities":communities,"totalFiles":self.files.len(),
            "canInlineTasks":self.can_inline_tasks()});
        if self.can_inline_tasks() {
            overview["sourceFiles"] = json!(self.files);
        }
        Ok(overview)
    }

    pub fn context(&self, files: &[String], ranges: &[SourceRange]) -> Result<Value> {
        self.scoped_context(files, ranges, true)
    }

    pub fn unit_context(&self, unit: &Unit) -> Result<Value> {
        self.scoped_context(
            &unit.sources,
            &unit.ranges,
            unit.sources.len() <= 20 && unit.source_lines <= 4000,
        )
    }

    fn scoped_context(
        &self,
        files: &[String],
        ranges: &[SourceRange],
        include_text: bool,
    ) -> Result<Value> {
        let requested = files.iter().collect::<BTreeSet<_>>();
        let mut assignments = BTreeMap::<&String, Vec<SourceRange>>::new();
        for range in ranges {
            ensure!(
                requested.contains(&range.path)
                    && range.start > 0
                    && range.start <= range.end
                    && self
                        .lines
                        .get(&range.path)
                        .is_some_and(|count| range.end <= *count),
                "Range outside assigned source: {}",
                range.path
            );
            assignments
                .entry(&range.path)
                .or_default()
                .push(range.clone());
        }
        let manifest = include_text
            .then(|| Manifest::parse(&self.fingerprint, &self.manifest))
            .transpose()?;
        let view = Index::open(&self.db_path)?.snapshot()?;
        let mut internal = Vec::new();
        let mut boundary = Vec::new();
        for edge in view.file_graph(Default::default())?.edges {
            match (
                requested.contains(&edge.source_file),
                requested.contains(&edge.target_file),
            ) {
                (true, true) => internal.push(edge),
                (false, false) => {}
                _ => boundary.push(edge),
            }
        }
        boundary.sort_by(|a, b| {
            (Reverse(a.weight), &a.source_file, &a.target_file).cmp(&(
                Reverse(b.weight),
                &b.source_file,
                &b.target_file,
            ))
        });
        boundary.truncate(200);
        let mut budget = 32 * 1024;
        let mut snippets = Vec::new();
        let root = view.status()?.root_dir;
        let mut symbols = BTreeMap::new();
        for file in &requested {
            let file = *file;
            let lines = *self
                .lines
                .get(file)
                .with_context(|| format!("Unknown indexed source: {file}"))?;
            let slices = assignments.entry(file).or_insert_with(|| {
                if lines == 0 {
                    Vec::new()
                } else {
                    vec![SourceRange {
                        path: file.clone(),
                        start: 1,
                        end: lines,
                    }]
                }
            });
            let mut snippet = json!({"file":file,"lines":lines,"ranges":slices});
            if let Some(manifest) = &manifest {
                let source = String::from_utf8(manifest.read(&self.root, file)?.0)?;
                let parts = source.split_inclusive('\n').collect::<Vec<_>>();
                ensure!(
                    parts.len() == usize::try_from(lines)?,
                    "Source line mismatch: {file}"
                );
                let mut text = String::new();
                for slice in slices.iter() {
                    for part in
                        &parts[usize::try_from(slice.start - 1)?..usize::try_from(slice.end)?]
                    {
                        text.push_str(part);
                    }
                }
                snippet["text"] = Value::String(text);
            }
            let mut declarations = Vec::new();
            for symbol in view.inspect_file(file)?.symbols {
                if symbol.parent_id.is_none()
                    && budget > 0
                    && touches(slices, symbol.start_line, symbol.end_line)?
                {
                    let signature = symbol.signature.as_ref().map(|s| {
                        s.replace(&format!("{root}/"), "")
                            .replace(&format!("{root}\\"), "")
                    });
                    declarations.push(json!({"id":symbol.id,"name":symbol.name,"kind":symbol.kind,
                        "signature":signature,"startLine":symbol.start_line,"endLine":symbol.end_line}));
                }
                symbols.insert(symbol.id.clone(), symbol);
            }
            let size = serde_json::to_vec(&declarations)?.len();
            if size <= budget {
                snippet["declarations"] = Value::Array(declarations);
                budget -= size;
            }
            snippets.push(snippet);
        }
        let edges = symbol_edges(&view, &assignments, &mut symbols)?;
        Ok(
            json!({"files":snippets,"internalEdges":internal,"boundaryEdges":boundary,"symbolEdges":edges}),
        )
    }
}

fn touches(slices: &[SourceRange], start: usize, end: usize) -> Result<bool> {
    let start = u32::try_from(start)?;
    let end = u32::try_from(end)?;
    Ok(slices.iter().any(|s| s.start <= end && start <= s.end))
}

fn top<'a>(
    symbols: &'a BTreeMap<SymbolId, SymbolRecord>,
    id: &SymbolId,
) -> Option<&'a SymbolRecord> {
    let mut symbol = symbols.get(id)?;
    let mut seen = BTreeSet::new();
    while let Some(parent) = &symbol.parent_id {
        if !seen.insert(parent) {
            return None;
        }
        let Some(next) = symbols.get(parent) else {
            break;
        };
        symbol = next;
    }
    Some(symbol)
}

fn symbol_edges(
    view: &Snapshot,
    assignments: &BTreeMap<&String, Vec<SourceRange>>,
    symbols: &mut BTreeMap<SymbolId, SymbolRecord>,
) -> Result<Vec<Value>> {
    let mut loaded = assignments
        .keys()
        .map(|file| (*file).clone())
        .collect::<BTreeSet<_>>();
    let mut result = BTreeMap::new();
    for file in assignments.keys() {
        let options = RelationsOptions::file(*file)
            .direction(Direction::Both)
            .depth(1)
            .kinds([
                EdgeKind::Call,
                EdgeKind::TypeRef,
                EdgeKind::Implements,
                EdgeKind::Extends,
                EdgeKind::Overrides,
                EdgeKind::Reference,
            ])
            .include_external(false)
            .limit(5000);
        for edge in view.relations(options)?.edges {
            let (Some(target_file), Some(target_id)) = (&edge.target_file, edge.target.symbol_id())
            else {
                continue;
            };
            for path in [&edge.source_file, target_file] {
                if loaded.insert(path.clone()) {
                    for symbol in view.inspect_file(path)?.symbols {
                        symbols.insert(symbol.id.clone(), symbol);
                    }
                }
            }
            let Some(target) = top(symbols, target_id) else {
                continue;
            };
            let line = edge
                .line
                .filter(|line| *line > 0)
                .or_else(|| {
                    edge.source
                        .as_ref()?
                        .symbol_id()
                        .and_then(|id| top(symbols, id))
                        .map(|symbol| symbol.start_line)
                })
                .unwrap_or(1);
            let outgoing = match assignments.get(&edge.source_file) {
                Some(slices) => touches(slices, line, line)?,
                None => false,
            };
            let incoming = match assignments.get(target_file) {
                Some(slices) => touches(slices, target.start_line, target.end_line)?,
                None => false,
            };
            if !incoming && !outgoing {
                continue;
            }
            let key = (
                edge.source_file.clone(),
                line,
                target_file.clone(),
                target.id.clone(),
                edge.kind,
            );
            result.entry(key).or_insert_with(|| {
                json!({"fromFile":edge.source_file,"fromLine":line,
                "toFile":target_file,"toSymbolId":target.id,"toStartLine":target.start_line,
                "toEndLine":target.end_line,"kind":edge.kind,"name":target.name})
            });
        }
    }
    Ok(result.into_values().collect())
}
