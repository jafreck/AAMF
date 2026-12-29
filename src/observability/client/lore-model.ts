import type { SourceOverview } from '../../contracts.ts';
import type { DashboardSnapshot } from '../model.ts';
import { normalizeSearchQuery } from './graph-model.ts';
import type { LayoutEdgeInput } from './layout.ts';

export type LoreViewMode = 'modules' | 'mapping';

export interface LoreNodeItem {
  readonly id: string;
  readonly kind: 'module' | 'unit' | 'source';
  readonly title: string;
  readonly subtitle: string;
  readonly detail: string;
  readonly status: string;
  readonly unitId: string | null;
}

export interface LoreModel {
  readonly items: readonly LoreNodeItem[];
  readonly links: readonly LayoutEdgeInput[];
}

export function buildLoreModel(
  lore: SourceOverview | null,
  snapshot: Pick<DashboardSnapshot, 'units' | 'tasks'>,
  mode: LoreViewMode,
  search: string,
): LoreModel {
  if (!lore) return { items: [], links: [] };
  const query = normalizeSearchQuery(search);

  if (mode === 'modules') {
    const cyclic = new Set(lore.cycles.flat());
    const entrySet = new Set(lore.entryPoints);
    const visible = lore.modules.filter(m =>
      !query
      || m.files.some(file => file.toLowerCase().includes(query))
      || `module ${m.id}`.includes(query)
      || `module-${m.id}`.includes(query),
    );
    const ids = new Set(visible.map(m => m.id));
    const items: LoreNodeItem[] = visible.map(m => {
      const hasEntry = m.files.some(f => entrySet.has(f));
      const inCycle = cyclic.has(m.id);
      return {
        id: `mod:${m.id}`,
        kind: 'module',
        title: `Module ${m.id}`,
        subtitle: `${m.files.length} files · ${m.totalLines} lines · ${m.symbolCount} syms`,
        detail: m.files.slice(0, 2).join(', '),
        status: inCycle ? 'failed' : hasEntry ? 'running' : 'done',
        unitId: null,
      };
    });
    const links = visible.flatMap(m =>
      m.dependsOn
        .filter(dep => ids.has(dep))
        .map(dep => ({ id: `mod:${m.id}->mod:${dep}`, source: `mod:${m.id}`, target: `mod:${dep}` })),
    );
    return { items, links };
  }

  const fileToUnits = new Map<string, Set<string>>();
  for (const task of snapshot.tasks) {
    for (const src of task.sources) {
      const owners = fileToUnits.get(src) ?? new Set<string>();
      owners.add(task.unitId);
      fileToUnits.set(src, owners);
    }
  }

  const unitMatches = new Set<string>();
  for (const u of snapshot.units) {
    if (
      !query
      || u.id.toLowerCase().includes(query)
      || u.root.toLowerCase().includes(query)
      || (u.packageName ?? '').toLowerCase().includes(query)
    ) {
      unitMatches.add(u.id);
    }
  }

  const matchedFiles: [string, number, readonly string[]][] = [];
  const visibleUnitIds = new Set<string>(unitMatches);
  for (const [file, lines] of Object.entries(lore.files)) {
    const owners = [...(fileToUnits.get(file) ?? [])];
    const fileMatch = !query || file.toLowerCase().includes(query);
    const linkedToMatchingUnit = owners.some(owner => unitMatches.has(owner));
    if (!fileMatch && !linkedToMatchingUnit) continue;
    matchedFiles.push([file, lines, owners]);
    if (fileMatch) {
      for (const owner of owners) visibleUnitIds.add(owner);
    }
  }

  const items: LoreNodeItem[] = [];
  const links: LayoutEdgeInput[] = [];
  const includedUnitIds = new Set<string>();

  for (const u of snapshot.units) {
    if (!visibleUnitIds.has(u.id)) continue;
    includedUnitIds.add(u.id);
    items.push({
      id: `unit:${u.id}`,
      kind: 'unit',
      title: u.id,
      subtitle: `target: ${u.root}`,
      detail: `${u.taskDone}/${u.taskTotal} tasks · ${u.status}`,
      status: u.status,
      unitId: u.id,
    });
  }

  for (const [file, lines, owners] of matchedFiles) {
    const visibleOwners = owners.filter(owner => includedUnitIds.has(owner));
    items.push({
      id: `src:${file}`,
      kind: 'source',
      title: file,
      subtitle: `${lines} lines`,
      detail: owners.length ? `→ ${owners.join(', ')}` : 'unmapped / skipped',
      status: owners.length ? 'running' : 'pending',
      unitId: visibleOwners[0] ?? owners[0] ?? null,
    });
    for (const owner of visibleOwners) {
      links.push({ id: `src:${file}->unit:${owner}`, source: `src:${file}`, target: `unit:${owner}` });
    }
  }

  return { items, links };
}
