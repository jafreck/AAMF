use crate::{config::Spec, domain::SourceRange};
use anyhow::{Result, ensure};
use lore::{
    CommunityGraphOptions, CommunityGraphResult, CommunityLineRange as Range, CommunityResolution,
    Index, ResolveCommunityOptions,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

#[derive(Default)]
pub(super) struct Ownership {
    fingerprint: Option<String>,
    skipped: HashSet<String>,
    files: HashMap<String, Vec<(String, Vec<Range>)>>,
}

#[derive(Default)]
struct Bucket<'a> {
    whole: BTreeSet<&'a str>,
    partial: BTreeMap<&'a str, Vec<Range>>,
}

fn merge(mut ranges: Vec<Range>) -> Vec<Range> {
    ranges.sort_unstable();
    let mut out = Vec::<Range>::new();
    for range in ranges {
        if let Some(prev) = out.last_mut()
            && range.start <= prev.end.saturating_add(1)
        {
            prev.end = prev.end.max(range.end);
        } else {
            out.push(range);
        }
    }
    out
}

impl Ownership {
    pub fn new(run: &Value) -> Self {
        let skipped = run["skippedSources"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v["path"].as_str().map(str::to_owned))
            .collect();
        Self {
            fingerprint: run["sourceFingerprint"].as_str().map(str::to_owned),
            skipped,
            files: HashMap::new(),
        }
    }

    pub fn add(&mut self, unit: &str, files: &[String], ranges: &[SourceRange]) {
        let mut by_path = HashMap::<&str, Vec<Range>>::new();
        for r in ranges {
            by_path.entry(&r.path).or_default().push(Range {
                start: r.start as usize,
                end: r.end as usize,
            });
        }
        for file in files {
            self.files.entry(file.clone()).or_default().push((
                unit.to_owned(),
                by_path.remove(file.as_str()).unwrap_or_default(),
            ));
        }
    }

    fn enrich(
        &self,
        item: &mut Value,
        members: &CommunityResolution,
        entries: &HashSet<&str>,
        detail: bool,
    ) {
        let mut owners = BTreeMap::<&str, Bucket>::new();
        let mut entry = false;
        let mut split = !members.partial_files.is_empty();
        let mut skipped = !members.whole_files.is_empty() || split;
        let whole = members.whole_files.iter().map(|f| (f.as_str(), None));
        let partial = members
            .partial_files
            .iter()
            .map(|f| (f.file_path.as_str(), Some(&f.ranges)));
        for (file, slices) in whole.chain(partial) {
            entry |= entries.contains(file);
            skipped &= self.skipped.contains(file);
            for (unit, ranges) in self.files.get(file).into_iter().flatten() {
                if slices.is_none() && ranges.is_empty() {
                    owners.entry(unit).or_default().whole.insert(file);
                    continue;
                }
                split = true;
                let covered = match slices {
                    None => ranges.clone(),
                    Some(slices) if ranges.is_empty() => slices.clone(),
                    Some(slices) => ranges
                        .iter()
                        .flat_map(|owner| {
                            slices.iter().filter_map(move |slice| {
                                let start = owner.start.max(slice.start);
                                let end = owner.end.min(slice.end);
                                (start <= end).then_some(Range { start, end })
                            })
                        })
                        .collect(),
                };
                if !covered.is_empty() {
                    owners
                        .entry(unit)
                        .or_default()
                        .partial
                        .entry(file)
                        .or_default()
                        .extend(covered);
                }
            }
        }
        item["hasEntryPoint"] = json!(entry);
        item["hasSplitFile"] = json!(split);
        if !detail {
            item["unitIds"] = json!(owners.keys().collect::<Vec<_>>());
            item["skipped"] = json!(owners.is_empty() && skipped);
            return;
        }
        item["totalWholeFiles"] = json!(members.whole_files.len());
        item["totalPartialFiles"] = json!(members.partial_files.len());
        for field in ["wholeFiles", "partialFiles"] {
            if let Some(list) = item[field].as_array_mut() {
                list.truncate(200);
            }
        }
        item["unitOwnership"] = Value::Array(
            owners
                .into_iter()
                .map(|(id, b)| {
                    let count = b.partial.len();
                    let partial: Vec<_> = b
                        .partial
                        .into_iter()
                        .take(200)
                        .map(|(file, ranges)| json!({"filePath":file,"ranges":merge(ranges)}))
                        .collect();
                    json!({"unitId":id,"wholeFiles":b.whole.iter().take(200).collect::<Vec<_>>(),
                "totalWholeFiles":b.whole.len(),"partialFiles":partial,"totalPartialFiles":count})
                })
                .collect(),
        );
    }

    pub fn read(&self, spec: &Spec, parent: Option<String>, detail: Option<&str>) -> Result<Value> {
        let Some(fingerprint) = self.fingerprint.as_deref() else {
            return Ok(Value::Null);
        };
        ensure!(
            fingerprint.len() == 64 && fingerprint.bytes().all(|b| b.is_ascii_hexdigit()),
            "Invalid source fingerprint"
        );
        let path = spec
            .state_dir
            .join("snapshots")
            .join(fingerprint)
            .join("lore.db");
        if !path.try_exists()? {
            return Ok(Value::Null);
        }
        let entries = spec
            .source
            .entry_points
            .iter()
            .map(String::as_str)
            .collect();
        let index = Index::open(path)?;
        let snapshot = index.snapshot()?;
        ensure!(
            !snapshot.status()?.root_dir.is_empty(),
            "Lore index has no source root"
        );
        if let Some(id) = detail {
            let members = snapshot.resolve_community(
                id,
                ResolveCommunityOptions {
                    include_symbols: Some(true),
                    max_symbols: Some(30),
                },
            )?;
            let mut value = serde_json::to_value(&members)?;
            self.enrich(&mut value, &members, &entries, true);
            return Ok(value);
        }
        let graph = snapshot.community_graph(CommunityGraphOptions {
            parent_id: parent,
            ..Default::default()
        })?;
        let mut value = serde_json::to_value(&graph)?;
        for (i, node) in graph.nodes.iter().enumerate() {
            let members = snapshot.resolve_community(
                &node.id,
                ResolveCommunityOptions {
                    include_symbols: Some(false),
                    ..Default::default()
                },
            )?;
            self.enrich(&mut value["nodes"][i], &members, &entries, false);
        }
        value["cycles"] = json!(cycles(&graph));
        Ok(value)
    }
}

fn reachable<'a>(start: &'a str, edges: &HashMap<&'a str, Vec<&'a str>>) -> HashSet<&'a str> {
    let mut stack = vec![start];
    let mut seen = HashSet::new();
    while let Some(id) = stack.pop() {
        if seen.insert(id)
            && let Some(next) = edges.get(id)
        {
            stack.extend(next);
        }
    }
    seen
}

fn cycles(graph: &CommunityGraphResult) -> Vec<Vec<&str>> {
    let mut forward = HashMap::<&str, Vec<&str>>::new();
    let mut reverse = HashMap::<&str, Vec<&str>>::new();
    for edge in &graph.edges {
        forward.entry(&edge.from).or_default().push(&edge.to);
        reverse.entry(&edge.to).or_default().push(&edge.from);
    }
    let mut remaining: BTreeSet<_> = graph.nodes.iter().map(|n| n.id.as_str()).collect();
    let mut cycles = Vec::new();
    while let Some(start) = remaining.pop_first() {
        let outgoing = reachable(start, &forward);
        let incoming = reachable(start, &reverse);
        let mut cycle = vec![start];
        remaining.retain(|id| {
            if outgoing.contains(id) && incoming.contains(id) {
                cycle.push(*id);
                false
            } else {
                true
            }
        });
        if cycle.len() > 1 {
            cycles.push(cycle);
        }
    }
    cycles
}
