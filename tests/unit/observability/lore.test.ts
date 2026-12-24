import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, setLoreMeta } from '@jafreck/lore';
import ELK from 'elkjs/lib/elk.bundled.js';
import { expect, test } from 'vitest';
import { sourceOverview, type SourceOverview } from '../../../src/contracts.ts';
import { lorePathForRun, readLoreOverview } from '../../../src/knowledge/index.ts';
import { offlinePage } from '../../../src/observability/page.ts';
import type { Engine } from '../../../src/observability/scene/layout.ts';
import {
  buildLoreModel, loreFileId, loreIndexScene, loreIndexSignature, loreMappingScene, loreMappingSignature,
  rebindLoreIndex,
} from '../../../src/observability/scene/lore.ts';
import {
  centerRegion, fitRegion, normalizeWheelDelta, pinchTransform, visibleBounds, wheelZoomFactor, zoomAround,
} from '../../../src/observability/scene/viewport.ts';
import { accept } from '../../../src/state/accept.ts';
import { queryRun } from '../../../src/state/read-model.ts';
import { claim, open, write } from '../../../src/state/schema.ts';
import { begin, recordCandidate } from '../../../src/state/work.ts';
import type { PlanGraph } from '../../../src/state/query-projections.ts';

const elk = new ELK.default();
const engine: Engine = { layout: graph => elk.layout(graph) };

const sampleLore: SourceOverview = {
  files: {
    'src/entry.ts': 40,
    'src/a.ts': 80,
    'src/b.ts': 60,
    'src/orphan.ts': 10,
  },
  entryPoints: ['src/entry.ts'],
  declarations: {
    'src/entry.ts': [
      { id: 'sym-entry-1', name: 'main', kind: 'function', signature: null, startLine: 1, endLine: 19 },
      { id: 'sym-entry-2', name: 'run', kind: 'function', signature: null, startLine: 20, endLine: 40 },
    ],
    'src/a.ts': [
      { id: 'sym-a-1', name: 'AlphaConfig', kind: 'interface', signature: null, startLine: 1, endLine: 14 },
      { id: 'sym-a-2', name: 'alpha', kind: 'function', signature: null, startLine: 15, endLine: 39 },
      { id: 'sym-a-3', name: 'AlphaState', kind: 'type', signature: null, startLine: 40, endLine: 80 },
    ],
    'src/b.ts': [
      { id: 'sym-b-beta', name: 'beta', kind: 'function', signature: null, startLine: 1, endLine: 29 },
      { id: 'sym-b-gamma', name: 'gamma', kind: 'function', signature: null, startLine: 30, endLine: 60 },
    ],
    'src/orphan.ts': [
      { id: 'sym-orphan-1', name: 'orphan', kind: 'function', signature: null, startLine: 1, endLine: 10 },
    ],
  },
  modules: [
    { id: 0, files: ['src/entry.ts'], symbolCount: 2, symbols: ['main'], totalLines: 40, dependsOn: [1], dependedOnBy: [] },
    { id: 1, files: ['src/a.ts', 'src/b.ts'], symbolCount: 5, symbols: ['alpha', 'beta'], totalLines: 140, dependsOn: [2], dependedOnBy: [0] },
    { id: 2, files: ['src/b.ts'], symbolCount: 2, symbols: ['gamma'], totalLines: 60, dependsOn: [1], dependedOnBy: [1] },
  ],
  cycles: [[1, 2]],
  seams: [
    { id: 's1', from: 'src/entry.ts', to: 'src/a.ts', kind: 'call', name: 'alpha', lines: [10] },
    { id: 's2', from: 'src/entry.ts', to: 'src/a.ts', kind: 'type', name: 'AlphaConfig', lines: [2] },
    { id: 's3', from: 'src/a.ts', to: 'src/b.ts', kind: 'call', name: 'beta', lines: [22] },
    { id: 's4', from: 'src/b.ts', to: 'src/a.ts', kind: 'type', name: 'AlphaState', lines: [5] },
  ],
  unresolved: [['src/a.ts', 2]],
};

const samplePlan: PlanGraph = {
  id: 'plan-1',
  source: 'src-fp',
  attempt: 2,
  acceptance: 2,
  fileMappings: {
    'src/entry.ts': 'out/main.ts',
    'src/a.ts': 'out/a.ts',
  },
  seamBreaks: [
    { from: 'core', to: 'app', obligation: 'break-cycle', seams: ['s4'] },
  ],
  units: [
    {
      id: 'app', root: 'out', dependsOn: ['core'], mode: 'serial', spine: [], retained: null,
      integrated: null, published: null,
      symbolOwnership: {
        'src/b.ts': { symbols: ['sym-b-gamma'] },
      },
      tasks: [
        { id: 't-entry', acceptance: 3, dependsOn: [], paths: ['out/main.ts'], sources: ['src/entry.ts'], obligations: ['ob1'], ranges: [] },
        { id: 't-b2', acceptance: null, dependsOn: [], paths: ['out/b2.ts'], sources: ['src/b.ts'], obligations: [], ranges: [{ path: 'src/b.ts', start: 31, end: 60 }] },
      ],
    },
    {
      id: 'core', root: 'out', dependsOn: [], mode: 'wide', spine: [], retained: null,
      integrated: null, published: null,
      symbolOwnership: {
        'src/b.ts': { symbols: ['sym-b-beta'], includeRemainder: true },
      },
      tasks: [
        { id: 't-a', acceptance: null, dependsOn: [], paths: ['out/a.ts'], sources: ['src/a.ts'], obligations: ['ob1'], ranges: [{ path: 'src/a.ts', start: 1, end: 80 }] },
        { id: 't-b1', acceptance: null, dependsOn: [], paths: ['out/b1.ts'], sources: ['src/b.ts'], obligations: [], ranges: [{ path: 'src/b.ts', start: 1, end: 30 }] },
      ],
    },
  ],
};

test('viewport zooms on wheel and pinch around the focal point while clamping extremes', () => {
  expect(normalizeWheelDelta(3, 1, 800)).toBe(48);
  expect(normalizeWheelDelta(1, 2, 600)).toBe(240);
  expect(wheelZoomFactor(-50, 0, 800, false)).toBeGreaterThan(1);
  expect(wheelZoomFactor(50, 0, 800, false)).toBeLessThan(1);
  expect(wheelZoomFactor(0, 0, 800, true)).toBe(1);
  expect(wheelZoomFactor(-50, 0, 800, true)).toBeGreaterThan(wheelZoomFactor(-50, 0, 800, false));

  const start = { x: 100, y: 50, k: 1 };
  const worldBefore = (100 - start.x) / start.k;
  const zoomed = zoomAround(start, 1.5, 100, 50);
  expect((100 - zoomed.x) / zoomed.k).toBeCloseTo(worldBefore);
  expect(zoomAround(start, 100, 0, 0).k).toBe(1.6);
  expect(zoomAround(start, 0.001, 0, 0).k).toBe(0.04);

  const pinched = pinchTransform(
    { x: 0, y: 0, k: 1 },
    [{ x: 100, y: 100 }, { x: 200, y: 100 }],
    [{ x: 90, y: 120 }, { x: 230, y: 120 }],
  );
  expect(pinched.k).toBeCloseTo(1.4);
  expect(pinched.x).toBeLessThan(10);
  expect(pinched.y).toBeGreaterThan(-100);
  expect(pinchTransform(
    { x: 0, y: 0, k: 1 },
    [{ x: 100, y: 100 }, { x: 200, y: 100 }],
    [{ x: 0, y: 100 }, { x: 400, y: 100 }],
  ).k).toBe(1.6);

  const fitted = fitRegion({ left: 0, top: 0, right: 1000, bottom: 500 }, 600, 400);
  expect(fitted.k).toBeCloseTo((600 - 96) / 1000);
  const centered = centerRegion({ left: 200, top: 100, right: 400, bottom: 200 }, 800, 600, 0.5);
  expect(centered.k).toBe(0.7);
  expect(visibleBounds(centered, 800, 600).left).toBeLessThan(300);
});

test('buildLoreModel groups files by module, aggregates seams, marks cycles and maps to plan units', () => {
  const model = buildLoreModel(sampleLore, samplePlan);
  expect(model.modules.map(m => [m.label, m.files.length, m.inCycle])).toEqual([
    ['module 0', 1, false],
    ['module 1', 2, true],
    ['unassigned', 1, false],
  ]);

  const survivingIds = new Set(model.modules.map(m => m.moduleId).filter(id => id !== null));
  for (const mod of model.modules) {
    for (const dep of [...mod.dependsOn, ...mod.dependedOnBy]) {
      expect(survivingIds.has(dep)).toBe(true);
      expect(dep).not.toBe(mod.moduleId);
    }
  }
  expect(model.modules.find(m => m.moduleId === 1)!.dependsOn).toEqual([]);

  const entryToA = model.edges.find(e => e.fromFile === 'src/entry.ts' && e.toFile === 'src/a.ts')!;
  expect(entryToA.kinds).toEqual(['call', 'type']);
  expect(entryToA.seams).toHaveLength(2);
  expect(entryToA.crossUnit).toBe(true);
  expect(entryToA.broken).toBe(false);
  expect(entryToA.cycle).toBe(false);

  const bToA = model.edges.find(e => e.fromFile === 'src/b.ts' && e.toFile === 'src/a.ts')!;
  expect(bToA.broken).toBe(true);
  expect(bToA.cycle).toBe(true);

  const fileA = model.files.find(f => f.file === 'src/a.ts')!;
  expect(fileA).toMatchObject({ inCycle: true, unresolved: 2, entryPoint: false, unitId: 'core', incoming: 2, outgoing: 1 });
  expect(model.files.find(f => f.file === 'src/entry.ts')!.entryPoint).toBe(true);

  const mapB = model.mappings.find(m => m.file === 'src/b.ts')!;
  expect(mapB.unitIds).toEqual(['app', 'core']);
  expect(mapB.ownerships).toEqual([
    { unitId: 'app', symbols: ['sym-b-gamma'], symbolNames: ['gamma'], includeRemainder: false, ranges: [] },
    { unitId: 'core', symbols: ['sym-b-beta'], symbolNames: ['beta'], includeRemainder: true, ranges: [] },
  ]);
  expect(mapB.targetPaths).toEqual(['out/b1.ts', 'out/b2.ts']);
  expect(mapB.brokenSeams).toBe(1);
  expect(model.units.find(u => u.id === 'core')!.brokenCount).toBe(1);
  expect(model.units.find(u => u.id === 'app')!.brokenCount).toBe(1);
  expect(model.units.find(u => u.id === 'app')!.crossUnitOut).toBe(2);
});

test('loreIndexScene places files inside module frames and routes seam edges', async () => {
  const withoutPlan = buildLoreModel(sampleLore, null);
  const built = await loreIndexScene(withoutPlan, engine);
  expect(built.modules).toHaveLength(3);
  expect(built.files).toHaveLength(4);
  expect(built.edges).toHaveLength(3);
  const modBox = new Map(built.modules.map(m => [m.module.id, m]));
  for (const placed of built.files) {
    const parent = modBox.get(`lore:mod:${placed.file.moduleId ?? 'unassigned'}`)!;
    expect(placed.x).toBeGreaterThanOrEqual(parent.x);
    expect(placed.y).toBeGreaterThanOrEqual(parent.y);
    expect(placed.x + placed.w).toBeLessThanOrEqual(parent.x + parent.w);
    expect(placed.y + placed.h).toBeLessThanOrEqual(parent.y + parent.h);
  }
  for (const edge of built.edges) {
    expect(edge.points.length).toBeGreaterThanOrEqual(2);
    const fromMod = built.files.find(f => f.file.id === edge.edge.from)?.file.moduleId;
    const toMod = built.files.find(f => f.file.id === edge.edge.to)?.file.moduleId;
    if (fromMod !== null && fromMod === toMod) {
      const parent = modBox.get(`lore:mod:${fromMod}`)!;
      for (const point of edge.points) {
        expect(point.x).toBeGreaterThanOrEqual(parent.x - 1);
        expect(point.x).toBeLessThanOrEqual(parent.x + parent.w + 1);
        expect(point.y).toBeGreaterThanOrEqual(parent.y - 1);
        expect(point.y).toBeLessThanOrEqual(parent.y + parent.h + 1);
      }
    }
  }
  expect(loreIndexSignature(withoutPlan)).toContain(loreFileId('src/a.ts'));

  const withPlan = buildLoreModel(sampleLore, samplePlan);
  const rebound = rebindLoreIndex(built, withPlan);
  expect(rebound.files.find(f => f.file.file === 'src/a.ts')!.file.unitId).toBe('core');
  expect(rebound.edges.find(e => e.edge.fromFile === 'src/b.ts' && e.edge.toFile === 'src/a.ts')!.edge.broken).toBe(true);
  expect(rebound.edges.find(e => e.edge.fromFile === 'src/entry.ts' && e.edge.toFile === 'src/a.ts')!.edge.crossUnit).toBe(true);

  const empty = await loreIndexScene(buildLoreModel({
    files: {}, entryPoints: [], declarations: {}, modules: [], cycles: [], seams: [], unresolved: [],
  }, null), engine);
  expect(empty).toEqual({ modules: [], files: [], edges: [], width: 0, height: 0 });
});

test('loreMappingScene links source files to units, expands tasks and marks splits and seam breaks', () => {
  const model = buildLoreModel(sampleLore, samplePlan);
  const unitOnly = loreMappingScene(model, false);
  expect(unitOnly.sources).toHaveLength(4);
  expect(unitOnly.units).toHaveLength(2);
  expect(unitOnly.tasks).toEqual([]);
  expect(unitOnly.wires.some(w => w.kind === 'direct')).toBe(true);
  expect(unitOnly.wires.filter(w => w.kind === 'split').map(w => w.label)).toEqual(['1 sym', '1 sym +rem']);
  expect(unitOnly.wires.some(w => w.kind === 'seam-break')).toBe(true);
  const seamBreak = unitOnly.wires.find(w => w.kind === 'seam-break')!;
  expect(seamBreak.points[1].x).toBeLessThan(seamBreak.points[0].x);
  expect(seamBreak.points[2].x).toBeLessThan(seamBreak.points[3].x);
  expect(loreMappingSignature(model, false)).not.toBe(loreMappingSignature(model, true));

  const withTasks = loreMappingScene(model, true);
  expect(withTasks.tasks).toHaveLength(4);
  expect(withTasks.wires.some(w => w.kind === 'task' && w.label === '1-30')).toBe(true);
  for (const task of withTasks.tasks) {
    expect(task.x + task.w).toBeLessThanOrEqual(withTasks.width);
    expect(task.y + task.h).toBeLessThanOrEqual(withTasks.height);
  }
});

test('run.db stays v109 without lore payload while exposing plan mapping metadata and offline lore embedding', () => {
  const db = open(':memory:');
  try {
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(109);
    const writer = claim(db, {});
    const init = begin(writer, { stage: 0, name: 'init', policy: 'init', stream: 'head', scope: [], dependencies: [] });
    recordCandidate(writer, init, { commit: 'c0', tree: 't0' }, { commit: 'c0', tree: 't0' });
    const initDecision = accept(writer, init, {
      disposition: 'administrative',
      boundary: 'init',
      source: { fingerprint: 'src-fp', baseline: null },
    });
    const planAttempt = begin(writer, { stage: 2, name: 'skeleton', policy: 'scaffold', stream: 'head',
      base: initDecision,
      plan: 'prop', scope: [], dependencies: [] });
    const planDef = {
      architecture: 'PRIVATE',
      obligations: [{ id: 'ob1', description: 'PRIVATE' }],
      finalization: { tests: ['tests'], documentation: ['docs'] },
      fileMappings: samplePlan.fileMappings,
      seamBreaks: samplePlan.seamBreaks,
      units: [
        { id: 'app', root: 'out', contract: 'PRIVATE', dependsOn: ['core'], mode: 'serial', spine: [], wiring: {},
          symbolOwnership: { 'src/b.ts': { symbols: ['sym-b-gamma'] } },
          tasks: [{ id: 't-entry', description: 'PRIVATE', sources: ['src/entry.ts'], paths: ['out/main.ts'], dependsOn: [], obligations: ['ob1'] }] },
        { id: 'core', root: 'out', contract: 'PRIVATE', dependsOn: [], mode: 'wide', spine: [], wiring: {},
          symbolOwnership: { 'src/b.ts': { symbols: ['sym-b-beta'], includeRemainder: true } },
          tasks: [{ id: 't-b1', description: 'PRIVATE', sources: ['src/b.ts'], paths: ['out/b1.ts'], dependsOn: [], obligations: [],
            ranges: [{ path: 'src/b.ts', start: 1, end: 30 }] }] },
      ],
    };
    write(writer, tx => {
      tx.prepare('INSERT INTO plans VALUES(?,?,?,?)').run('plan-1', 'src-fp', JSON.stringify(planDef), planAttempt.attempt);
      tx.prepare('INSERT INTO acceptances(id,attempt,disposition,oid,decided,command,request) VALUES(2,?,?,?,?,?,?)')
        .run(planAttempt.attempt, 'administrative', 'c0', 2, 'plan', 'req-plan-1');
      tx.prepare('INSERT INTO applicable VALUES(2)').run();
    });
    const facts = queryRun(db).dashboard.bootstrap();
    expect('lore' in facts).toBe(false);
    expect(facts.sources).toEqual([{ fingerprint: 'src-fp', hasBaseline: 0, digest: expect.any(String) }]);
    expect(facts.plan?.fileMappings).toEqual(samplePlan.fileMappings);
    expect(facts.plan?.units[0].symbolOwnership).toEqual({ 'src/b.ts': { symbols: ['sym-b-gamma'] } });
    expect(facts.plan?.units[1].symbolOwnership).toEqual({ 'src/b.ts': { symbols: ['sym-b-beta'], includeRemainder: true } });
    expect(facts.plan?.seamBreaks).toEqual(samplePlan.seamBreaks);
    expect(facts.plan?.units[1].tasks[0].ranges).toEqual([{ path: 'src/b.ts', start: 1, end: 30 }]);

    const html = offlinePage(facts.marker, [{ marker: facts.marker, records: [] }], { arrays: [], flow: false }, sampleLore);
    const embedded = html.match(/id="lore">([^<]+)<\/script>/)?.[1];
    expect(embedded ? JSON.parse(embedded) : null).toEqual(sampleLore);
    expect(() => sourceOverview.parse({ ...sampleLore, unexpected: true })).toThrow();
  } finally {
    db.close();
  }
});

test('readLoreOverview reads retained lore.db files and returns null when absent', ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'aamf-lore-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  expect(lorePathForRun(join(dir, 'run.db'))).toBe(join(dir, 'lore.db'));
  expect(readLoreOverview(join(dir, 'missing.db'))).toBeNull();

  const dbPath = join(dir, 'lore.db');
  const loreDb = openDb(dbPath);
  try {
    loreDb.prepare(`INSERT INTO baseline_generations(branch, generation) VALUES('main', 1)`).run();
    loreDb.prepare(`INSERT INTO index_runs(mode, root_dir, branch, layer, generation, started_at, status, config_json)
      VALUES('full', ?, 'main', 'baseline', 1, 1, 'completed', '{}')`).run(dir);
    const fileId = Number(loreDb.prepare(`INSERT INTO files(path, branch, layer, generation, language, size_bytes, last_hash, source, indexed_at)
      VALUES(?, 'main', 'baseline', 1, 'typescript', 20, 'h1', 'scip', 1)`).run(join(dir, 'src/a.ts')).lastInsertRowid);
    const otherId = Number(loreDb.prepare(`INSERT INTO files(path, branch, layer, generation, language, size_bytes, last_hash, source, indexed_at)
      VALUES(?, 'main', 'baseline', 1, 'typescript', 20, 'h2', 'scip', 1)`).run(join(dir, 'src/b.ts')).lastInsertRowid);
    const symA = Number(loreDb.prepare(`INSERT INTO symbols(file_id, name, kind, start_line, end_line, layer, generation)
      VALUES(?, 'alpha', 'function', 0, 9, 'baseline', 1)`).run(fileId).lastInsertRowid);
    const symB = Number(loreDb.prepare(`INSERT INTO symbols(file_id, name, kind, start_line, end_line, layer, generation)
      VALUES(?, 'beta', 'function', 0, 9, 'baseline', 1)`).run(otherId).lastInsertRowid);
    loreDb.prepare(`INSERT INTO symbol_refs(file_id, caller_id, callee_name, callee_id, call_line, resolution_method, layer, generation)
      VALUES(?, ?, 'beta', ?, 4, 'scip_definition', 'baseline', 1)`).run(fileId, symA, symB);
    setLoreMeta(loreDb, 'aamf:entryPoints', JSON.stringify(['src/a.ts']));
    setLoreMeta(loreDb, 'aamf:lines', JSON.stringify({ 'src/a.ts': 10, 'src/b.ts': 10 }));
    setLoreMeta(loreDb, 'aamf:maxLinesPerModule', '500');
  } finally {
    loreDb.close();
  }

  const loaded = readLoreOverview(dbPath);
  expect(loaded).not.toBeNull();
  expect(loaded!.files).toEqual({ 'src/a.ts': 10, 'src/b.ts': 10 });
  expect(loaded!.entryPoints).toEqual(['src/a.ts']);
  expect(loaded!.declarations).toEqual({
    'src/a.ts': [expect.objectContaining({ id: expect.any(String), name: 'alpha', kind: 'function', startLine: 1, endLine: 10 })],
    'src/b.ts': [expect.objectContaining({ id: expect.any(String), name: 'beta', kind: 'function', startLine: 1, endLine: 10 })],
  });
  expect(loaded!.seams).toEqual([
    expect.objectContaining({ from: 'src/a.ts', to: 'src/b.ts', kind: 'call', name: 'beta', lines: [5] }),
  ]);
});
