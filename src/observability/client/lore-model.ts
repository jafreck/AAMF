import type { DashboardLoreGraph, DashboardLoreNode } from '../../contracts.ts';
import type { DashboardUnit } from '../model.ts';
import { normalizeSearchQuery } from './graph-model.ts';
import type { LayoutEdgeInput } from './layout.ts';

export type LoreViewMode = 'architecture' | 'coverage';
export type CoverageFilter = 'all' | 'unmapped' | 'split' | 'skipped';
export type CoverageStatus = 'mapped' | 'skipped' | 'unmapped';

export interface EnrichedCommunity {
  readonly node: DashboardLoreNode;
  readonly displayLabel: string;
  readonly inCycle: boolean;
  readonly coverage: CoverageStatus;
}

export interface ArchitectureModel {
  readonly items: readonly EnrichedCommunity[];
  readonly links: readonly LayoutEdgeInput[];
}

export interface CoverageUnitRow {
  readonly unit: DashboardUnit;
  readonly communityIds: readonly string[];
}

export interface CoverageSummary {
  readonly total: number;
  readonly mapped: number;
  readonly split: number;
  readonly skipped: number;
  readonly unmapped: number;
}

export interface CoverageModel {
  readonly summary: CoverageSummary;
  readonly communities: readonly EnrichedCommunity[];
  readonly units: readonly CoverageUnitRow[];
}

function classifyCoverage(node: DashboardLoreNode): CoverageStatus {
  if (node.unitIds.length > 0) return 'mapped';
  return node.skipped ? 'skipped' : 'unmapped';
}

function extractDistinctSubdirs(node: DashboardLoreNode): string[] {
  const prefix = node.label.endsWith('/') ? node.label : `${node.label}/`;
  const subdirs = new Set<string>();
  for (const file of node.sampleFiles) {
    const rest = file.startsWith(prefix) ? file.slice(prefix.length) : file;
    const slash = rest.indexOf('/');
    if (slash > 0) subdirs.add(rest.slice(0, slash));
  }
  return [...subdirs].sort();
}

function formatListHint(items: readonly string[], limit: number): string {
  if (items.length <= limit) return items.join(', ');
  return `${items.slice(0, limit).join(', ')} +${items.length - limit}`;
}

export function disambiguateCommunityLabels(nodes: readonly DashboardLoreNode[]): ReadonlyMap<string, string> {
  const groups = Map.groupBy(nodes, node => node.label);
  const result = new Map<string, string>();
  for (const [label, siblings] of groups) {
    if (siblings.length === 1) {
      result.set(siblings[0]!.id, label);
      continue;
    }

    const subdirHints = siblings.map(node => {
      const dirs = extractDistinctSubdirs(node);
      return dirs.length > 0 ? formatListHint(dirs, 3) : null;
    });
    const subdirsDistinguish = subdirHints.some(h => h !== null) && new Set(subdirHints).size > 1;

    const unitHints = siblings.map(node => (node.unitIds.length > 0 ? formatListHint(node.unitIds, 3) : null));
    const unitsDistinguish = unitHints.some(h => h !== null) && new Set(unitHints).size > 1;

    const candidates = siblings.map((node, index) => {
      const hint = (subdirsDistinguish ? subdirHints[index] : null)
        ?? (unitsDistinguish ? unitHints[index] : null)
        ?? subdirHints[index]
        ?? unitHints[index]
        ?? (node.hubSymbols.length > 0 ? formatListHint(node.hubSymbols, 2) : null)
        ?? node.id.slice(0, 8);
      return { id: node.id, text: `${label} · ${hint}` };
    });

    const counts = new Map<string, number>();
    for (const c of candidates) counts.set(c.text, (counts.get(c.text) ?? 0) + 1);
    for (const c of candidates) {
      result.set(c.id, (counts.get(c.text) ?? 0) > 1 ? `${c.text} (${c.id.slice(0, 8)})` : c.text);
    }
  }
  return result;
}

function enrichLoreCommunities(lore: DashboardLoreGraph): EnrichedCommunity[] {
  const displayLabels = disambiguateCommunityLabels(lore.nodes);
  const cyclic = new Set(lore.cycles.flat());
  return lore.nodes.map(node => ({
    node,
    displayLabel: displayLabels.get(node.id) ?? node.label,
    inCycle: cyclic.has(node.id),
    coverage: classifyCoverage(node),
  }));
}

function matchesCommunity(entry: EnrichedCommunity, query: string): boolean {
  if (!query) return true;
  const { node, displayLabel } = entry;
  return displayLabel.toLowerCase().includes(query)
    || node.label.toLowerCase().includes(query)
    || node.id.toLowerCase().includes(query)
    || node.hubSymbols.some(sym => sym.toLowerCase().includes(query))
    || node.sampleFiles.some(file => file.toLowerCase().includes(query))
    || node.unitIds.some(unitId => unitId.toLowerCase().includes(query));
}

function matchesUnit(unit: DashboardUnit, query: string): boolean {
  if (!query) return true;
  return unit.id.toLowerCase().includes(query)
    || unit.root.toLowerCase().includes(query)
    || (unit.packageName ?? '').toLowerCase().includes(query);
}

export function buildArchitectureModel(
  lore: DashboardLoreGraph | null,
  search: string,
): ArchitectureModel {
  if (!lore) return { items: [], links: [] };
  const query = normalizeSearchQuery(search);
  const items = enrichLoreCommunities(lore).filter(entry => matchesCommunity(entry, query));
  const visibleIds = new Set(items.map(entry => entry.node.id));
  const links: LayoutEdgeInput[] = lore.edges
    .filter(edge => visibleIds.has(edge.from) && visibleIds.has(edge.to))
    .map(edge => ({
      id: `comm:${edge.from}->comm:${edge.to}`,
      source: `comm:${edge.from}`,
      target: `comm:${edge.to}`,
      label: String(edge.weight),
    }));
  return { items, links };
}

export function buildCoverageModel(
  lore: DashboardLoreGraph | null,
  units: readonly DashboardUnit[],
  filter: CoverageFilter,
  search: string,
): CoverageModel {
  const emptySummary: CoverageSummary = { total: 0, mapped: 0, split: 0, skipped: 0, unmapped: 0 };
  if (!lore) return { summary: emptySummary, communities: [], units: [] };

  const query = normalizeSearchQuery(search);
  const allRows = enrichLoreCommunities(lore);

  let mapped = 0;
  let split = 0;
  let skipped = 0;
  let unmapped = 0;
  for (const row of allRows) {
    if (row.coverage === 'mapped') mapped++;
    if (row.node.hasSplitFile) split++;
    if (row.coverage === 'skipped') skipped++;
    if (row.coverage === 'unmapped') unmapped++;
  }
  const summary: CoverageSummary = { total: allRows.length, mapped, split, skipped, unmapped };

  const unitMatchIds = new Set<string>();
  for (const unit of units) {
    if (matchesUnit(unit, query)) unitMatchIds.add(unit.id);
  }

  const communities = allRows.filter(row => {
    if (filter === 'unmapped' && row.coverage !== 'unmapped') return false;
    if (filter === 'split' && !row.node.hasSplitFile) return false;
    if (filter === 'skipped' && row.coverage !== 'skipped') return false;
    if (!query) return true;
    return matchesCommunity(row, query) || row.node.unitIds.some(unitId => unitMatchIds.has(unitId));
  });

  const communitiesByUnit = new Map<string, string[]>();
  for (const row of allRows) {
    for (const unitId of row.node.unitIds) {
      const list = communitiesByUnit.get(unitId);
      if (list) list.push(row.node.id);
      else communitiesByUnit.set(unitId, [row.node.id]);
    }
  }

  const visibleUnitIds = new Set<string>();
  for (const row of communities) {
    for (const unitId of row.node.unitIds) visibleUnitIds.add(unitId);
  }

  const unitRows: CoverageUnitRow[] = [];
  for (const unit of units) {
    if (query && !unitMatchIds.has(unit.id) && !visibleUnitIds.has(unit.id)) continue;
    unitRows.push({
      unit,
      communityIds: communitiesByUnit.get(unit.id) ?? [],
    });
  }

  unitRows.sort((a, b) => (a.communityIds.length > 0 ? 0 : 1) - (b.communityIds.length > 0 ? 0 : 1));
  return { summary, communities, units: unitRows };
}
