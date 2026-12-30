import type { DashboardLoreGraph, DashboardLoreNode } from '../../contracts.ts';
import type { DashboardSnapshot } from '../model.ts';
import { normalizeSearchQuery } from './graph-model.ts';
import type { LayoutEdgeInput } from './layout.ts';

export type LoreViewMode = 'modules' | 'mapping';

export interface LoreNodeItem {
  readonly id: string;
  readonly kind: 'community' | 'unit';
  readonly title: string;
  readonly subtitle: string;
  readonly detail: string;
  readonly status: string;
  readonly unitId: string | null;
  readonly communityId: string | null;
  readonly canDrillDown: boolean;
}

export interface LoreModel {
  readonly items: readonly LoreNodeItem[];
  readonly links: readonly LayoutEdgeInput[];
}

function matchesCommunity(node: DashboardLoreNode, query: string): boolean {
  if (!query) return true;
  return node.label.toLowerCase().includes(query)
    || node.id.toLowerCase().includes(query)
    || node.hubSymbols.some(sym => sym.toLowerCase().includes(query))
    || node.sampleFiles.some(file => file.toLowerCase().includes(query))
    || node.unitIds.some(unitId => unitId.toLowerCase().includes(query));
}

function communityDetail(node: DashboardLoreNode): string {
  if (node.unitIds.length) return `→ ${node.unitIds.join(', ')}`;
  if (node.hubSymbols.length) return node.hubSymbols.slice(0, 3).join(', ');
  return node.sampleFiles.slice(0, 2).join(', ');
}

export function buildLoreModel(
  lore: DashboardLoreGraph | null,
  snapshot: Pick<DashboardSnapshot, 'units'>,
  mode: LoreViewMode,
  search: string,
): LoreModel {
  if (!lore) return { items: [], links: [] };
  const query = normalizeSearchQuery(search);

  if (mode === 'modules') {
    const cyclic = new Set(lore.cycles.flat());
    const visible = lore.nodes.filter(node => matchesCommunity(node, query));
    const visibleIds = new Set(visible.map(node => node.id));
    const items: LoreNodeItem[] = visible.map(node => ({
      id: `comm:${node.id}`,
      kind: 'community',
      title: node.canDrillDown ? `${node.label} ▸` : node.label,
      subtitle: `${node.fileCount} files · ${node.totalLines} lines · ${node.symbolCount} syms`,
      detail: communityDetail(node),
      status: cyclic.has(node.id) ? 'failed' : node.hasEntryPoint ? 'running' : 'done',
      unitId: node.unitIds[0] ?? null,
      communityId: node.id,
      canDrillDown: node.canDrillDown,
    }));
    const links: LayoutEdgeInput[] = lore.edges
      .filter(edge => visibleIds.has(edge.from) && visibleIds.has(edge.to))
      .map(edge => ({
        id: `comm:${edge.from}->comm:${edge.to}`,
        source: `comm:${edge.from}`,
        target: `comm:${edge.to}`,
      }));
    return { items, links };
  }

  const unitMatches = new Set<string>();
  for (const unit of snapshot.units) {
    if (
      !query
      || unit.id.toLowerCase().includes(query)
      || unit.root.toLowerCase().includes(query)
      || (unit.packageName ?? '').toLowerCase().includes(query)
    ) {
      unitMatches.add(unit.id);
    }
  }

  const matchedCommunities: DashboardLoreNode[] = [];
  const visibleUnitIds = new Set<string>(unitMatches);
  for (const node of lore.nodes) {
    const directMatch = matchesCommunity(node, query);
    const linkedToMatchingUnit = node.unitIds.some(owner => unitMatches.has(owner));
    if (!directMatch && !linkedToMatchingUnit) continue;
    matchedCommunities.push(node);
    if (directMatch) {
      for (const owner of node.unitIds) visibleUnitIds.add(owner);
    }
  }

  const items: LoreNodeItem[] = [];
  const links: LayoutEdgeInput[] = [];
  const includedUnitIds = new Set<string>();

  for (const unit of snapshot.units) {
    if (!visibleUnitIds.has(unit.id)) continue;
    includedUnitIds.add(unit.id);
    const isJitPending = unit.jitPending;
    items.push({
      id: `unit:${unit.id}`,
      kind: 'unit',
      title: unit.id,
      subtitle: `target: ${unit.root}`,
      detail: isJitPending ? `JIT pending · ${unit.status}` : `${unit.taskDone}/${unit.taskTotal} tasks · ${unit.status}`,
      status: unit.status,
      unitId: unit.id,
      communityId: null,
      canDrillDown: false,
    });
  }

  for (const node of matchedCommunities) {
    const visibleOwners = node.unitIds.filter(owner => includedUnitIds.has(owner));
    const preferredUnit = visibleOwners.find(owner => unitMatches.has(owner))
      ?? visibleOwners[0]
      ?? node.unitIds[0]
      ?? null;
    items.push({
      id: `comm:${node.id}`,
      kind: 'community',
      title: node.canDrillDown ? `${node.label} ▸` : node.label,
      subtitle: `${node.fileCount} files · ${node.totalLines} lines`,
      detail: node.unitIds.length ? `→ ${node.unitIds.join(', ')}` : 'unmapped / skipped',
      status: node.unitIds.length ? 'running' : 'pending',
      unitId: preferredUnit,
      communityId: node.id,
      canDrillDown: node.canDrillDown,
    });
    for (const owner of visibleOwners) {
      links.push({ id: `comm:${node.id}->unit:${owner}`, source: `comm:${node.id}`, target: `unit:${owner}` });
    }
  }

  return { items, links };
}
