import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api.js';
import type { Plan, SourceOverview, SourceOverviewSeam, SourceRange, SymbolOwnershipEntry } from '../../contracts.ts';
import type { CheckpointRecord, PlanRecord, TaskStateRecord, UnitStateRecord } from '../../state/read-model.ts';
import type { Engine, Point } from './layout.ts';

export type LoreMode = 'index' | 'mapping';

export interface LorePlanView {
  fileMappings: Record<string, string>;
  seamBreaks: NonNullable<Plan['seamBreaks']>;
  units: {
    id: string;
    root: string;
    dependsOn: string[];
    published: boolean;
    retained: boolean;
    symbolOwnership?: Record<string, SymbolOwnershipEntry>;
    tasks: {
      id: string;
      paths: string[];
      sources: string[];
      ranges: SourceRange[];
      accepted: boolean;
    }[];
  }[];
}

export function lorePlanFromFacts(
  activePlan: PlanRecord | null,
  checkpoints: readonly CheckpointRecord[],
  unitStates: readonly UnitStateRecord[],
  taskStates: readonly TaskStateRecord[],
): LorePlanView | null {
  if (!activePlan) return null;
  const doneCheckpoints = new Set(checkpoints.map(c => c.name));
  const unitById = new Map(unitStates.map(u => [u.unitId, u]));
  const taskByKey = new Map(taskStates.map(t => [`${t.unitId}:${t.taskId}`, t]));
  return {
    fileMappings: activePlan.plan.fileMappings ?? {},
    seamBreaks: activePlan.plan.seamBreaks ?? [],
    units: activePlan.plan.units.map(unit => ({
      id: unit.id,
      root: unit.root,
      dependsOn: unit.dependsOn,
      published: doneCheckpoints.has(`unit:${unit.id}`) || unitById.get(unit.id)?.phase === 'done',
      retained: false,
      symbolOwnership: unit.symbolOwnership,
      tasks: unit.tasks.map(task => ({
        id: task.id,
        paths: task.paths,
        sources: task.sources,
        ranges: task.ranges ?? [],
        accepted: taskByKey.get(`${unit.id}:${task.id}`)?.status === 'done',
      })),
    })),
  };
}

export interface LoreFileNode {
  id: string;
  file: string;
  label: string;
  dir: string;
  moduleId: number | null;
  lines: number;
  declarations: number;
  entryPoint: boolean;
  unresolved: number;
  inCycle: boolean;
  incoming: number;
  outgoing: number;
  unitId: string | null;
  unitIds: string[];
}

export interface LoreModuleFrame {
  id: string;
  moduleId: number | null;
  label: string;
  files: string[];
  symbolCount: number;
  symbols: string[];
  totalLines: number;
  inCycle: boolean;
  dependsOn: number[];
  dependedOnBy: number[];
}

export interface LoreSeamEdge {
  id: string;
  from: string;
  to: string;
  fromFile: string;
  toFile: string;
  kinds: string[];
  seams: SourceOverviewSeam[];
  cycle: boolean;
  broken: boolean;
  crossUnit: boolean;
}

export interface LoreTaskMapping {
  id: string;
  unitId: string;
  paths: string[];
  ranges: SourceRange[];
  accepted: boolean;
}

export interface LoreSymbolOwnership {
  unitId: string;
  symbols: string[];
  symbolNames: string[];
  includeRemainder: boolean;
  ranges: SourceRange[];
}

export interface LoreFileMapping {
  file: string;
  fileId: string;
  unitId: string | null;
  unitIds: string[];
  mappedPath: string | null;
  ownerships: LoreSymbolOwnership[];
  tasks: LoreTaskMapping[];
  targetPaths: string[];
  crossUnitSeams: number;
  brokenSeams: number;
}

export interface LoreUnitSummary {
  id: string;
  nodeId: string;
  root: string;
  dependsOn: string[];
  published: boolean;
  retained: boolean;
  sources: string[];
  crossUnitIn: number;
  crossUnitOut: number;
  brokenCount: number;
  tasks: { id: string; nodeId: string; paths: string[]; sources: string[]; ranges: SourceRange[]; accepted: boolean }[];
}

export interface LoreModel {
  modules: LoreModuleFrame[];
  files: LoreFileNode[];
  edges: LoreSeamEdge[];
  mappings: LoreFileMapping[];
  units: LoreUnitSummary[];
  seamBreaks: LorePlanView['seamBreaks'];
  hasPlan: boolean;
}

export interface PlacedLoreModule {
  module: LoreModuleFrame;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PlacedLoreFile {
  file: LoreFileNode;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PlacedLoreEdge {
  edge: LoreSeamEdge;
  points: Point[];
}

export interface LoreIndexScene {
  modules: PlacedLoreModule[];
  files: PlacedLoreFile[];
  edges: PlacedLoreEdge[];
  width: number;
  height: number;
}

export interface PlacedMappingSource {
  mapping: LoreFileMapping;
  file: LoreFileNode;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PlacedMappingModule {
  module: LoreModuleFrame;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PlacedMappingUnit {
  unit: LoreUnitSummary;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PlacedMappingTask {
  task: LoreUnitSummary['tasks'][number];
  unitId: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PlacedMappingWire {
  id: string;
  from: string;
  to: string;
  kind: 'direct' | 'split' | 'seam-break' | 'task';
  label: string;
  points: Point[];
}

export interface LoreMappingScene {
  modules: PlacedMappingModule[];
  sources: PlacedMappingSource[];
  units: PlacedMappingUnit[];
  tasks: PlacedMappingTask[];
  wires: PlacedMappingWire[];
  width: number;
  height: number;
}

export const loreSize = {
  file: { w: 204, h: 52 },
  pad: 14,
  head: 34,
  unit: { w: 224, h: 64 },
  task: { w: 214, h: 42 },
};

export const loreFileId = (file: string) => `lore:file:${file}`;
export const loreModuleId = (moduleId: number | null) => `lore:mod:${moduleId === null ? 'unassigned' : moduleId}`;

function splitPath(file: string) {
  const slash = file.lastIndexOf('/');
  return slash < 0 ? { dir: '', label: file } : { dir: file.slice(0, slash), label: file.slice(slash + 1) };
}

export function buildLoreModel(lore: SourceOverview, plan: LorePlanView | null): LoreModel {
  const cycleGroups = lore.cycles.filter(group => group.length > 0);
  const cycleModules = new Set(cycleGroups.flatMap(group => group));
  const cycleGroupOf = new Map<number, Set<number>>();
  cycleGroups.forEach((group, index) => {
    for (const id of group) {
      const set = cycleGroupOf.get(id) ?? new Set<number>();
      set.add(index);
      cycleGroupOf.set(id, set);
    }
  });

  const moduleOfFile = new Map<string, number>();
  const reassigned = new Map<number, number>();
  const rawModules = [...lore.modules].sort((a, b) => a.id - b.id);
  const modules: LoreModuleFrame[] = [];
  for (const mod of rawModules) {
    const uniqueFiles = [...new Set(mod.files)].sort();
    const files = uniqueFiles.filter(file => !moduleOfFile.has(file));
    for (const file of files) moduleOfFile.set(file, mod.id);
    if (!files.length) {
      const owner = uniqueFiles.map(file => moduleOfFile.get(file)).find((id): id is number => id !== undefined);
      if (owner !== undefined) reassigned.set(mod.id, owner);
      continue;
    }
    const trimmed = files.length !== uniqueFiles.length;
    const totalLines = trimmed ? files.reduce((sum, file) => sum + (lore.files[file] ?? 0), 0) : mod.totalLines;
    const symbolCount = trimmed ? files.reduce((sum, file) => sum + (lore.declarations[file]?.length ?? 0), 0) : mod.symbolCount;
    modules.push({
      id: loreModuleId(mod.id),
      moduleId: mod.id,
      label: `module ${mod.id}`,
      files,
      symbolCount,
      symbols: mod.symbols,
      totalLines,
      inCycle: cycleModules.has(mod.id),
      dependsOn: mod.dependsOn,
      dependedOnBy: mod.dependedOnBy,
    });
  }
  const surviving = new Set(modules.flatMap(mod => mod.moduleId === null ? [] : [mod.moduleId]));
  const remapIds = (ids: readonly number[], self: number | null) => {
    const out = new Set<number>();
    for (const raw of ids) {
      const target = reassigned.get(raw) ?? raw;
      if (target !== self && surviving.has(target)) out.add(target);
    }
    return [...out].sort((a, b) => a - b);
  };
  for (const mod of modules) {
    mod.dependsOn = remapIds(mod.dependsOn, mod.moduleId);
    mod.dependedOnBy = remapIds(mod.dependedOnBy, mod.moduleId);
  }

  const allFiles = new Set([...Object.keys(lore.files), ...moduleOfFile.keys()]);
  for (const seam of lore.seams) {
    allFiles.add(seam.from);
    allFiles.add(seam.to);
  }
  const unassigned = [...allFiles].filter(file => !moduleOfFile.has(file)).sort();
  if (unassigned.length) {
    modules.push({
      id: loreModuleId(null),
      moduleId: null,
      label: 'unassigned',
      files: unassigned,
      symbolCount: 0,
      symbols: [],
      totalLines: unassigned.reduce((sum, file) => sum + (lore.files[file] ?? 0), 0),
      inCycle: false,
      dependsOn: [],
      dependedOnBy: [],
    });
  }

  const entrySet = new Set(lore.entryPoints);
  const unresolvedMap = new Map(lore.unresolved);
  const brokenSeamIds = new Set((plan?.seamBreaks ?? []).flatMap(item => item.seams));
  const unitsOfFile = new Map<string, Set<string>>();
  const ownershipsOfFile = new Map<string, LoreSymbolOwnership[]>();
  const tasksOfFile = new Map<string, LoreTaskMapping[]>();
  const units: LoreUnitSummary[] = [];

  const addUnitFile = (file: string, unitId: string) => {
    const set = unitsOfFile.get(file) ?? new Set<string>();
    set.add(unitId);
    unitsOfFile.set(file, set);
  };

  for (const unit of plan?.units ?? []) {
    const sources = new Set<string>();
    for (const [file, entry] of Object.entries(unit.symbolOwnership ?? {})) {
      sources.add(file);
      addUnitFile(file, unit.id);
      const declById = new Map((lore.declarations[file] ?? []).map(decl => [decl.id, decl.name]));
      const list = ownershipsOfFile.get(file) ?? [];
      list.push({
        unitId: unit.id,
        symbols: entry.symbols,
        symbolNames: entry.symbols.map(symId => declById.get(symId) ?? symId),
        includeRemainder: entry.includeRemainder === true,
        ranges: entry.ranges ?? [],
      });
      ownershipsOfFile.set(file, list);
    }
    const unitTasks: LoreUnitSummary['tasks'] = [];
    for (const task of unit.tasks) {
      unitTasks.push({
        id: task.id,
        nodeId: `task:${task.id}`,
        paths: task.paths,
        sources: task.sources,
        ranges: task.ranges,
        accepted: task.accepted,
      });
      for (const file of task.sources) {
        sources.add(file);
        addUnitFile(file, unit.id);
        const list = tasksOfFile.get(file) ?? [];
        list.push({
          id: task.id,
          unitId: unit.id,
          paths: task.paths,
          ranges: task.ranges.filter(range => range.path === file),
          accepted: task.accepted,
        });
        tasksOfFile.set(file, list);
      }
    }
    units.push({
      id: unit.id,
      nodeId: `unit:${unit.id}`,
      root: unit.root,
      dependsOn: unit.dependsOn,
      published: unit.published,
      retained: unit.retained,
      sources: [...sources].sort(),
      crossUnitIn: 0,
      crossUnitOut: 0,
      brokenCount: 0,
      tasks: unitTasks,
    });
  }

  const unitById = new Map(units.map(unit => [unit.id, unit]));
  const groupedSeams = new Map<string, SourceOverviewSeam[]>();
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  for (const seam of lore.seams) {
    if (seam.from === seam.to) continue;
    const key = `${seam.from}\0${seam.to}`;
    const list = groupedSeams.get(key) ?? [];
    list.push(seam);
    groupedSeams.set(key, list);
  }

  const edges: LoreSeamEdge[] = [];
  const crossByFile = new Map<string, number>();
  const brokenByFile = new Map<string, number>();
  for (const [key, seams] of [...groupedSeams].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const [fromFile, toFile] = key.split('\0');
    const fromMod = moduleOfFile.get(fromFile);
    const toMod = moduleOfFile.get(toFile);
    const fromGroups = fromMod === undefined ? undefined : cycleGroupOf.get(fromMod);
    const toGroups = toMod === undefined ? undefined : cycleGroupOf.get(toMod);
    const cycle = Boolean(fromGroups && toGroups && [...fromGroups].some(group => toGroups.has(group)));
    const broken = seams.some(seam => brokenSeamIds.has(seam.id));
    const fromUnits = unitsOfFile.get(fromFile);
    const toUnits = unitsOfFile.get(toFile);
    const crossUnit = Boolean(
      fromUnits?.size && toUnits?.size && ![...fromUnits].some(unitId => toUnits.has(unitId)),
    );
    incoming.set(toFile, (incoming.get(toFile) ?? 0) + 1);
    outgoing.set(fromFile, (outgoing.get(fromFile) ?? 0) + 1);
    if (crossUnit) {
      crossByFile.set(fromFile, (crossByFile.get(fromFile) ?? 0) + seams.length);
      crossByFile.set(toFile, (crossByFile.get(toFile) ?? 0) + seams.length);
      for (const unitId of fromUnits!) {
        const sourceUnit = unitById.get(unitId);
        if (sourceUnit) sourceUnit.crossUnitOut += seams.length;
      }
      for (const unitId of toUnits!) {
        const targetUnit = unitById.get(unitId);
        if (targetUnit) targetUnit.crossUnitIn += seams.length;
      }
    }
    if (broken) {
      const count = seams.filter(seam => brokenSeamIds.has(seam.id)).length;
      brokenByFile.set(fromFile, (brokenByFile.get(fromFile) ?? 0) + count);
      brokenByFile.set(toFile, (brokenByFile.get(toFile) ?? 0) + count);
    }
    edges.push({
      id: `lore:edge:${fromFile}>${toFile}`,
      from: loreFileId(fromFile),
      to: loreFileId(toFile),
      fromFile,
      toFile,
      kinds: [...new Set(seams.map(seam => seam.kind))].sort(),
      seams,
      cycle,
      broken,
      crossUnit,
    });
  }

  for (const item of plan?.seamBreaks ?? []) {
    const consumer = unitById.get(item.from);
    if (consumer) consumer.brokenCount += item.seams.length;
    if (item.to !== item.from) {
      const provider = unitById.get(item.to);
      if (provider) provider.brokenCount += item.seams.length;
    }
  }

  const files: LoreFileNode[] = [...allFiles].sort().map(file => {
    const modId = moduleOfFile.get(file) ?? null;
    const { dir, label } = splitPath(file);
    const unitIds = [...(unitsOfFile.get(file) ?? [])].sort();
    return {
      id: loreFileId(file),
      file,
      label,
      dir,
      moduleId: modId,
      lines: lore.files[file] ?? 0,
      declarations: lore.declarations[file]?.length ?? 0,
      entryPoint: entrySet.has(file),
      unresolved: unresolvedMap.get(file) ?? 0,
      inCycle: modId !== null && cycleModules.has(modId),
      incoming: incoming.get(file) ?? 0,
      outgoing: outgoing.get(file) ?? 0,
      unitId: unitIds[0] ?? null,
      unitIds,
    };
  });

  const mappings: LoreFileMapping[] = files.map(file => {
    const mappedPath = plan?.fileMappings[file.file] ?? null;
    const ownerships = (ownershipsOfFile.get(file.file) ?? []).sort((a, b) => a.unitId.localeCompare(b.unitId));
    const tasks = tasksOfFile.get(file.file) ?? [];
    const targets = new Set<string>();
    if (mappedPath) targets.add(mappedPath);
    for (const task of tasks) for (const target of task.paths) targets.add(target);
    return {
      file: file.file,
      fileId: file.id,
      unitId: file.unitId,
      unitIds: file.unitIds,
      mappedPath,
      ownerships,
      tasks,
      targetPaths: [...targets].sort(),
      crossUnitSeams: crossByFile.get(file.file) ?? 0,
      brokenSeams: brokenByFile.get(file.file) ?? 0,
    };
  });

  return { modules, files, edges, mappings, units, seamBreaks: plan?.seamBreaks ?? [], hasPlan: plan !== null };
}

export function loreIndexSignature(model: LoreModel) {
  return [
    model.modules.map(mod => `${mod.id}:${mod.files.length}`).join(),
    model.files.map(file => file.id).join(),
    model.edges.map(edge => `${edge.from}>${edge.to}`).join(),
  ].join('|');
}

export function loreMappingSignature(model: LoreModel, showTasks: boolean) {
  return [
    showTasks ? 'tasks' : 'units',
    model.modules.map(mod => mod.id).join(),
    model.files.map(file => file.id).join(),
    model.units.map(unit => `${unit.id}:${unit.tasks.length}`).join(),
    model.mappings.map(mapping => `${mapping.fileId}:${mapping.unitIds.join(',')}`).join(),
  ].join('|');
}

export function rebindLoreIndex(previous: LoreIndexScene, model: LoreModel): LoreIndexScene {
  const modules = new Map(model.modules.map(mod => [mod.id, mod]));
  const files = new Map(model.files.map(file => [file.id, file]));
  const edges = new Map(model.edges.map(edge => [edge.id, edge]));
  return {
    ...previous,
    modules: previous.modules.map(placed => ({ ...placed, module: modules.get(placed.module.id) ?? placed.module })),
    files: previous.files.map(placed => ({ ...placed, file: files.get(placed.file.id) ?? placed.file })),
    edges: previous.edges.map(placed => ({ ...placed, edge: edges.get(placed.edge.id) ?? placed.edge })),
  };
}

function readElkEdge(edge: ElkExtendedEdge) {
  const container = 'container' in edge && typeof edge.container === 'string' ? edge.container : undefined;
  return { container, sections: edge.sections ?? [] };
}

export async function loreIndexScene(model: LoreModel, engine: Engine): Promise<LoreIndexScene> {
  if (!model.files.length) return { modules: [], files: [], edges: [], width: 0, height: 0 };
  const fileById = new Map(model.files.map(file => [file.id, file]));
  const modChildren: ElkNode[] = model.modules.map(mod => ({
    id: mod.id,
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'DOWN',
      'elk.layered.spacing.nodeNodeBetweenLayers': '26',
      'elk.spacing.nodeNode': '14',
      'elk.padding': `[top=${loreSize.head + loreSize.pad},left=${loreSize.pad},bottom=${loreSize.pad},right=${loreSize.pad}]`,
    },
    children: mod.files.map(file => ({ id: loreFileId(file), width: loreSize.file.w, height: loreSize.file.h })),
  }));
  const elkEdges: ElkExtendedEdge[] = model.edges.map(edge => ({
    id: edge.id,
    sources: [edge.from],
    targets: [edge.to],
  }));
  const result = await engine.layout({
    id: 'lore-root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
      'elk.layered.spacing.nodeNodeBetweenLayers': '72',
      'elk.spacing.nodeNode': '28',
      'elk.spacing.componentComponent': '44',
      'elk.padding': '[top=24,left=24,bottom=24,right=24]',
    },
    children: modChildren,
    edges: elkEdges,
  });

  const modules: PlacedLoreModule[] = [];
  const files: PlacedLoreFile[] = [];
  const modById = new Map(model.modules.map(mod => [mod.id, mod]));
  const modOrigin = new Map<string, Point>();
  for (const child of result.children ?? []) {
    const mod = modById.get(child.id);
    if (!mod) continue;
    const x = child.x ?? 0;
    const y = child.y ?? 0;
    const w = child.width ?? loreSize.file.w + 2 * loreSize.pad;
    const h = child.height ?? loreSize.head + loreSize.file.h + 2 * loreSize.pad;
    modOrigin.set(mod.id, { x, y });
    modules.push({ module: mod, x, y, w, h });
    for (const leaf of child.children ?? []) {
      const file = fileById.get(leaf.id);
      if (!file) continue;
      files.push({
        file,
        x: x + (leaf.x ?? 0),
        y: y + (leaf.y ?? 0),
        w: leaf.width ?? loreSize.file.w,
        h: leaf.height ?? loreSize.file.h,
      });
    }
  }

  const filePos = new Map(files.map(placed => [placed.file.id, placed]));
  const edgeById = new Map(model.edges.map(edge => [edge.id, edge]));
  const edges: PlacedLoreEdge[] = [];
  for (const edge of result.edges ?? []) {
    const modelEdge = edgeById.get(edge.id);
    if (!modelEdge) continue;
    const { container, sections } = readElkEdge(edge);
    const origin = container ? modOrigin.get(container) ?? { x: 0, y: 0 } : { x: 0, y: 0 };
    const points: Point[] = [];
    for (const section of sections) {
      for (const point of [section.startPoint, ...(section.bendPoints ?? []), section.endPoint]) {
        const px = origin.x + point.x;
        const py = origin.y + point.y;
        const last = points.at(-1);
        if (!last || last.x !== px || last.y !== py) points.push({ x: px, y: py });
      }
    }
    if (points.length < 2) {
      const a = filePos.get(modelEdge.from);
      const b = filePos.get(modelEdge.to);
      if (a && b) points.push({ x: a.x + a.w, y: a.y + a.h / 2 }, { x: b.x, y: b.y + b.h / 2 });
    }
    edges.push({ edge: modelEdge, points });
  }

  return {
    modules,
    files,
    edges,
    width: result.width ?? 0,
    height: result.height ?? 0,
  };
}

function ownershipLabel(ownership: LoreSymbolOwnership) {
  const suffix = ownership.includeRemainder ? ' +rem' : '';
  if (ownership.ranges.length) {
    return `${ownership.ranges.length} range${ownership.ranges.length === 1 ? '' : 's'}${suffix}`;
  }
  if (ownership.symbols.length) {
    return `${ownership.symbols.length} sym${ownership.symbols.length === 1 ? '' : 's'}${suffix}`;
  }
  return ownership.includeRemainder ? 'remainder' : '';
}

function curve(x1: number, y1: number, x2: number, y2: number): Point[] {
  const dx = Math.max(48, Math.abs(x2 - x1) * 0.45);
  return [{ x: x1, y: y1 }, { x: x1 + dx, y: y1 }, { x: x2 - dx, y: y2 }, { x: x2, y: y2 }];
}

export function loreMappingScene(model: LoreModel, showTasks: boolean): LoreMappingScene {
  const fileById = new Map(model.files.map(file => [file.id, file]));
  const mappingByFile = new Map(model.mappings.map(mapping => [mapping.file, mapping]));
  const pad = loreSize.pad;
  const head = loreSize.head;
  const fileGap = 10;
  const modGap = 20;
  const sourceX = 24;
  const unitX = sourceX + loreSize.file.w + 2 * pad + 180;
  const taskX = unitX + loreSize.unit.w + 150;

  const modules: PlacedMappingModule[] = [];
  const sources: PlacedMappingSource[] = [];
  let sy = 24;
  for (const mod of model.modules) {
    if (!mod.files.length) continue;
    const modTop = sy;
    let fy = sy + head + pad;
    for (const fileName of mod.files) {
      const file = fileById.get(loreFileId(fileName));
      const mapping = mappingByFile.get(fileName);
      if (!file || !mapping) continue;
      sources.push({ mapping, file, x: sourceX + pad, y: fy, w: loreSize.file.w, h: loreSize.file.h });
      fy += loreSize.file.h + fileGap;
    }
    const modHeight = fy - fileGap + pad - modTop;
    modules.push({ module: mod, x: sourceX, y: modTop, w: loreSize.file.w + 2 * pad, h: modHeight });
    sy = modTop + modHeight + modGap;
  }

  const units: PlacedMappingUnit[] = [];
  const tasks: PlacedMappingTask[] = [];
  const unitGap = 22;
  const taskGap = 8;
  let uy = 24;
  let ty = 24;
  for (const unit of model.units) {
    if (showTasks && unit.tasks.length) {
      const taskTop = ty;
      for (const task of unit.tasks) {
        tasks.push({ task, unitId: unit.id, x: taskX, y: ty, w: loreSize.task.w, h: loreSize.task.h });
        ty += loreSize.task.h + taskGap;
      }
      const taskBottom = ty - taskGap;
      const mid = (taskTop + taskBottom) / 2;
      units.push({ unit, x: unitX, y: Math.max(uy, mid - loreSize.unit.h / 2), w: loreSize.unit.w, h: loreSize.unit.h });
      const unitBottom = units.at(-1)!.y + loreSize.unit.h;
      ty = Math.max(taskBottom, unitBottom) + unitGap;
      uy = unitBottom + unitGap;
    } else {
      units.push({ unit, x: unitX, y: uy, w: loreSize.unit.w, h: loreSize.unit.h });
      uy += loreSize.unit.h + unitGap;
    }
  }

  const unitPos = new Map(units.map(placed => [placed.unit.id, placed]));
  const taskPos = new Map(tasks.map(placed => [placed.task.id, placed]));
  const wires: PlacedMappingWire[] = [];
  const emittedTaskWires = new Set<string>();
  for (const placed of sources) {
    const { mapping } = placed;
    if (!mapping.unitIds.length) continue;
    const ownershipByUnit = new Map(mapping.ownerships.map(item => [item.unitId, item]));
    const isSplit = mapping.ownerships.length > 0 || mapping.unitIds.length > 1;
    for (const targetUnitId of mapping.unitIds) {
      const unit = unitPos.get(targetUnitId);
      if (!unit) continue;
      const ownership = ownershipByUnit.get(targetUnitId);
      const label = ownership ? ownershipLabel(ownership) : mapping.mappedPath ?? '';
      wires.push({
        id: `map:${mapping.file}>unit:${targetUnitId}`,
        from: mapping.fileId,
        to: unit.unit.nodeId,
        kind: isSplit ? 'split' : 'direct',
        label,
        points: curve(placed.x + placed.w, placed.y + placed.h / 2, unit.x, unit.y + unit.h / 2),
      });
    }
    if (showTasks) {
      for (const task of mapping.tasks) {
        const unit = unitPos.get(task.unitId);
        const dest = taskPos.get(task.id);
        if (!unit || !dest) continue;
        const wireId = `map-task:${unit.unit.id}>${task.id}`;
        if (emittedTaskWires.has(wireId)) continue;
        emittedTaskWires.add(wireId);
        const rangeLabel = task.ranges.length ? `${task.ranges[0].start}-${task.ranges[0].end}` : '';
        wires.push({
          id: wireId,
          from: unit.unit.nodeId,
          to: dest.task.nodeId,
          kind: 'task',
          label: rangeLabel,
          points: curve(unit.x + unit.w, unit.y + unit.h / 2, dest.x, dest.y + dest.h / 2),
        });
      }
    }
  }

  model.seamBreaks.forEach((item, index) => {
    const from = unitPos.get(item.from);
    const to = unitPos.get(item.to);
    if (!from || !to) return;
    const arc = 36 + (index % 4) * 18;
    const x1 = from.x;
    const y1 = from.y + from.h * 0.65;
    const x2 = to.x;
    const y2 = to.y + to.h * 0.35;
    wires.push({
      id: `break:${item.from}>${item.to}:${item.obligation}`,
      from: from.unit.nodeId,
      to: to.unit.nodeId,
      kind: 'seam-break',
      label: `${item.seams.length} seam break${item.seams.length === 1 ? '' : 's'}`,
      points: [{ x: x1, y: y1 }, { x: x1 - arc, y: y1 }, { x: x2 - arc, y: y2 }, { x: x2, y: y2 }],
    });
  });

  const maxRight = Math.max(
    sourceX + loreSize.file.w + 2 * pad,
    units.length ? unitX + loreSize.unit.w : 0,
    tasks.length ? taskX + loreSize.task.w : 0,
  ) + 24;
  const maxBottom = Math.max(
    sy,
    units.reduce((max, u) => Math.max(max, u.y + u.h), 0),
    tasks.reduce((max, t) => Math.max(max, t.y + t.h), 0),
  ) + 24;

  return { modules, sources, units, tasks, wires, width: maxRight, height: maxBottom };
}
