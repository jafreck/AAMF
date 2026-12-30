import type { DashboardLoreGraph, DashboardLoreNode } from '../../contracts.ts';
import type { DashboardSnapshot, DashboardUnit } from '../model.ts';
import { normalizeSearchQuery } from './graph-model.ts';
import type { LayoutEdgeInput } from './layout.ts';

export type LoreViewMode = 'architecture' | 'coverage';
export type CoverageFilter = 'all' | 'unmapped' | 'split' | 'skipped';
export type CoverageStatus = 'mapped' | 'split' | 'skipped' | 'unmapped';

export interface ArchitectureNodeItem {
  readonly id: string;
  readonly communityId: string;
  readonly displayLabel: string;
  readonly rawLabel: string;
  readonly fileCount: number;
  readonly symbolCount: number;
  readonly totalLines: number;
  readonly hubSymbols: readonly string[];
  readonly sampleFiles: readonly string[];
  readonly unitIds: readonly string[];
  readonly canDrillDown: boolean;
  readonly hasEntryPoint: boolean;
  readonly hasSplitFile: boolean;
  readonly inCycle: boolean;
  readonly coverage: CoverageStatus;
}

export interface ArchitectureModel {
  readonly items: readonly ArchitectureNodeItem[];
  readonly links: readonly LayoutEdgeInput[];
  readonly displayLabels: ReadonlyMap<string, string>;
}

export interface CoverageCommunityRow {
  readonly communityId: string;
  readonly displayLabel: string;
  readonly rawLabel: string;
  readonly kind: DashboardLoreNode['kind'];
  readonly fileCount: number;
  readonly symbolCount: number;
  readonly totalLines: number;
  readonly canDrillDown: boolean;
  readonly hasEntryPoint: boolean;
  readonly hasSplitFile: boolean;
  readonly inCycle: boolean;
  readonly coverage: CoverageStatus;
  readonly unitIds: readonly string[];
  readonly hubSymbols: readonly string[];
  readonly sampleFiles: readonly string[];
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
  readonly communities: readonly CoverageCommunityRow[];
  readonly units: readonly CoverageUnitRow[];
  readonly displayLabels: ReadonlyMap<string, string>;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegex(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += escapeRegex(ch);
    }
  }
  out += '$';
  return new RegExp(out);
}

function matchesSkippedPattern(filePath: string, pattern: string): boolean {
  if (filePath === pattern) return true;
  if (!pattern.includes('*') && !pattern.includes('?')) {
    return filePath.startsWith(`${pattern}/`);
  }
  return globToRegex(pattern).test(filePath);
}

function classifyCoverage(node: DashboardLoreNode, skippedPatterns: readonly string[]): CoverageStatus {
  if (node.unitIds.length > 0) {
    return node.hasSplitFile ? 'split' : 'mapped';
  }
  if (skippedPatterns.length > 0) {
    if (node.sampleFiles.length > 0 && node.sampleFiles.every(file => skippedPatterns.some(p => matchesSkippedPattern(file, p)))) {
      return 'skipped';
    }
    if (node.sampleFiles.length === 0 && skippedPatterns.some(p => matchesSkippedPattern(node.label, p))) {
      return 'skipped';
    }
  }
  return 'unmapped';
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
  const groups = new Map<string, DashboardLoreNode[]>();
  for (const node of nodes) {
    const list = groups.get(node.label);
    if (list) list.push(node);
    else groups.set(node.label, [node]);
  }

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
    const nonNullSubdirs = subdirHints.filter((h): h is string => h !== null);
    const subdirsDistinguish = nonNullSubdirs.length > 0 && new Set(subdirHints).size > 1;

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

function matchesCommunity(node: DashboardLoreNode, displayLabel: string, query: string): boolean {
  if (!query) return true;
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
  snapshot: Pick<DashboardSnapshot, 'run'>,
  search: string,
): ArchitectureModel {
  if (!lore) return { items: [], links: [], displayLabels: new Map() };
  const query = normalizeSearchQuery(search);
  const displayLabels = disambiguateCommunityLabels(lore.nodes);
  const cyclic = new Set(lore.cycles.flat());
  const skippedPatterns = (snapshot.run?.skippedSources ?? []).map(item => item.path);

  const visible = lore.nodes.filter(node => matchesCommunity(node, displayLabels.get(node.id) ?? node.label, query));
  const visibleIds = new Set(visible.map(node => node.id));

  const items: ArchitectureNodeItem[] = visible.map(node => ({
    id: `comm:${node.id}`,
    communityId: node.id,
    displayLabel: displayLabels.get(node.id) ?? node.label,
    rawLabel: node.label,
    fileCount: node.fileCount,
    symbolCount: node.symbolCount,
    totalLines: node.totalLines,
    hubSymbols: node.hubSymbols,
    sampleFiles: node.sampleFiles,
    unitIds: node.unitIds,
    canDrillDown: node.canDrillDown,
    hasEntryPoint: node.hasEntryPoint,
    hasSplitFile: node.hasSplitFile,
    inCycle: cyclic.has(node.id),
    coverage: classifyCoverage(node, skippedPatterns),
  }));

  const links: LayoutEdgeInput[] = lore.edges
    .filter(edge => visibleIds.has(edge.from) && visibleIds.has(edge.to))
    .map(edge => ({
      id: `comm:${edge.from}->comm:${edge.to}`,
      source: `comm:${edge.from}`,
      target: `comm:${edge.to}`,
      label: String(edge.weight),
    }));

  return { items, links, displayLabels };
}

export function buildCoverageModel(
  lore: DashboardLoreGraph | null,
  snapshot: Pick<DashboardSnapshot, 'run' | 'units'>,
  filter: CoverageFilter,
  search: string,
): CoverageModel {
  const emptySummary: CoverageSummary = { total: 0, mapped: 0, split: 0, skipped: 0, unmapped: 0 };
  if (!lore) return { summary: emptySummary, communities: [], units: [], displayLabels: new Map() };

  const query = normalizeSearchQuery(search);
  const displayLabels = disambiguateCommunityLabels(lore.nodes);
  const cyclic = new Set(lore.cycles.flat());
  const skippedPatterns = (snapshot.run?.skippedSources ?? []).map(item => item.path);

  const allRows: CoverageCommunityRow[] = lore.nodes.map(node => ({
    communityId: node.id,
    displayLabel: displayLabels.get(node.id) ?? node.label,
    rawLabel: node.label,
    kind: node.kind,
    fileCount: node.fileCount,
    symbolCount: node.symbolCount,
    totalLines: node.totalLines,
    canDrillDown: node.canDrillDown,
    hasEntryPoint: node.hasEntryPoint,
    hasSplitFile: node.hasSplitFile,
    inCycle: cyclic.has(node.id),
    coverage: classifyCoverage(node, skippedPatterns),
    unitIds: node.unitIds,
    hubSymbols: node.hubSymbols,
    sampleFiles: node.sampleFiles,
  }));

  let mapped = 0;
  let split = 0;
  let skipped = 0;
  let unmapped = 0;
  for (const row of allRows) {
    if (row.unitIds.length > 0) mapped++;
    if (row.hasSplitFile) split++;
    if (row.coverage === 'skipped') skipped++;
    if (row.coverage === 'unmapped') unmapped++;
  }
  const summary: CoverageSummary = { total: allRows.length, mapped, split, skipped, unmapped };

  const unitMatchIds = new Set<string>();
  for (const unit of snapshot.units) {
    if (matchesUnit(unit, query)) unitMatchIds.add(unit.id);
  }

  const communities = allRows.filter(row => {
    if (filter === 'unmapped' && row.coverage !== 'unmapped') return false;
    if (filter === 'split' && !row.hasSplitFile) return false;
    if (filter === 'skipped' && row.coverage !== 'skipped') return false;
    if (!query) return true;
    const node = lore.nodes.find(n => n.id === row.communityId)!;
    return matchesCommunity(node, row.displayLabel, query)
      || row.unitIds.some(unitId => unitMatchIds.has(unitId));
  });

  const communitiesByUnit = new Map<string, string[]>();
  for (const row of allRows) {
    for (const unitId of row.unitIds) {
      const list = communitiesByUnit.get(unitId);
      if (list) list.push(row.communityId);
      else communitiesByUnit.set(unitId, [row.communityId]);
    }
  }

  const visibleUnitIds = new Set<string>();
  for (const row of communities) {
    for (const unitId of row.unitIds) visibleUnitIds.add(unitId);
  }

  const unitRows: CoverageUnitRow[] = [];
  for (const unit of snapshot.units) {
    if (query && !unitMatchIds.has(unit.id) && !visibleUnitIds.has(unit.id)) continue;
    unitRows.push({
      unit,
      communityIds: communitiesByUnit.get(unit.id) ?? [],
    });
  }

  unitRows.sort((a, b) => {
    const aIn = a.communityIds.length > 0 ? 0 : 1;
    const bIn = b.communityIds.length > 0 ? 0 : 1;
    return aIn - bIn;
  });

  return { summary, communities, units: unitRows, displayLabels };
}
