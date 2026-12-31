import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import type { Plan, Source, SourceRange } from '../../../src/contracts.ts';
import {
  indexSource,
  lorePathForRun,
  readLoreCommunityDetail,
  readLoreCommunityGraph,
  releaseSource,
  reuseSource,
  sourceManifest,
  validatePlan,
  validateUnitTaskPlan,
} from '../../../src/knowledge/index.ts';
import { canInlineTasks } from '../../../src/migration/planning.ts';
import { claim, finish, open } from '../../../src/state/schema.ts';
import { queryRun, readFacts, readLoreRunState } from '../../../src/state/read-model.ts';
import { listWorkIds, savePlan, saveUnitTasks } from '../../../src/state/store.ts';

async function writeFixtureFile(baseDir: string, relPath: string, content: string): Promise<void> {
  const full = join(baseDir, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
}

async function writeScalingFixture(sourceDir: string): Promise<void> {
  await writeFixtureFile(
    sourceDir,
    'package.json',
    JSON.stringify({ name: 'scaling-fixture-source', private: true, type: 'module' }, null, 2) + '\n',
  );
  await writeFixtureFile(
    sourceDir,
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
      },
      include: ['src/**/*.ts'],
    }, null, 2) + '\n',
  );

  const domains = [
    { dir: 'orders', prefix: 'order', base: 10 },
    { dir: 'auth', prefix: 'auth', base: 20 },
    { dir: 'billing', prefix: 'bill', base: 30 },
    { dir: 'shipping', prefix: 'ship', base: 40 },
  ] as const;

  for (const { dir, prefix, base } of domains) {
    await writeFixtureFile(sourceDir, `src/${dir}/core/base.ts`, `export function ${prefix}Base(x: number): number { return x + ${base}; }\n`);
    await writeFixtureFile(sourceDir, `src/${dir}/core/scale.ts`, `import { ${prefix}Base } from './base.ts';\nexport function ${prefix}Scale(x: number): number { return ${prefix}Base(x) * 2; }\n`);
    await writeFixtureFile(sourceDir, `src/${dir}/core/index.ts`, `import { ${prefix}Base } from './base.ts';\nimport { ${prefix}Scale } from './scale.ts';\nexport function ${prefix}Core(x: number): number { return ${prefix}Base(x) + ${prefix}Scale(x); }\n`);
    await writeFixtureFile(sourceDir, `src/${dir}/ext/fee.ts`, `import { ${prefix}Core } from '../core/index.ts';\nexport function ${prefix}Fee(x: number): number { return ${prefix}Core(x) + 1; }\n`);
    await writeFixtureFile(sourceDir, `src/${dir}/ext/tax.ts`, `import { ${prefix}Fee } from './fee.ts';\nexport function ${prefix}Tax(x: number): number { return ${prefix}Fee(x) + 2; }\n`);
    await writeFixtureFile(sourceDir, `src/${dir}/ext/index.ts`, `import { ${prefix}Core } from '../core/index.ts';\nimport { ${prefix}Fee } from './fee.ts';\nimport { ${prefix}Tax } from './tax.ts';\nexport function ${prefix}Total(x: number): number { return ${prefix}Core(x) + ${prefix}Fee(x) + ${prefix}Tax(x); }\n`);
  }

  await writeFixtureFile(
    sourceDir,
    'src/legacy.ts',
    [
      "import { orderBase } from './orders/core/base.ts';",
      "import { orderScale } from './orders/core/scale.ts';",
      "import { orderCore } from './orders/core/index.ts';",
      "import { orderFee } from './orders/ext/fee.ts';",
      "import { orderTax } from './orders/ext/tax.ts';",
      "import { orderTotal } from './orders/ext/index.ts';",
      "import { authBase } from './auth/core/base.ts';",
      "import { authScale } from './auth/core/scale.ts';",
      "import { authCore } from './auth/core/index.ts';",
      "import { authFee } from './auth/ext/fee.ts';",
      "import { authTax } from './auth/ext/tax.ts';",
      "import { authTotal } from './auth/ext/index.ts';",
      '',
      'export function legacyOrderAdjust(x: number): number {',
      '  return orderBase(x) + orderScale(x) + orderCore(x);',
      '}',
      'export function legacyOrderPipeline(x: number): number {',
      '  return legacyOrderAdjust(x) + orderFee(x) + orderTax(x) + orderTotal(x) - orderScale(x) - orderFee(x) - orderTax(x);',
      '}',
      'export function legacyAuthAudit(x: number): number {',
      '  return authBase(x) + authScale(x) + authCore(x);',
      '}',
      'export function legacyAuthVerify(x: number): number {',
      '  return legacyAuthAudit(x) + authFee(x) + authTax(x) + authTotal(x) - authScale(x) - authFee(x) - authTax(x);',
      '}',
    ].join('\n') + '\n',
  );
  await writeFixtureFile(
    sourceDir,
    'src/app.ts',
    [
      "import { legacyOrderPipeline, legacyAuthVerify } from './legacy.ts';",
      "import { billTotal } from './billing/ext/index.ts';",
      "import { shipTotal } from './shipping/ext/index.ts';",
      'export function runSummary(x: number): number {',
      '  return legacyOrderPipeline(x) + legacyAuthVerify(x) + billTotal(x) + shipTotal(x);',
      '}',
    ].join('\n') + '\n',
  );
  await writeFixtureFile(sourceDir, 'src/dead.ts', 'export function unusedLegacyCode(): number { return 999; }\n');
  await writeFixtureFile(sourceDir, 'src/banner.ts', '');
}

function findLegacySplitCommunities(source: Source): {
  readonly orderClusterIds: readonly string[];
  readonly authClusterIds: readonly string[];
  readonly orderLegacyRanges: readonly SourceRange[];
  readonly authLegacyRanges: readonly SourceRange[];
} {
  const leafIds: string[] = [];
  const walk = (parentId?: string) => {
    const graph = source.communityGraph({ parentId, maxNodes: 200 });
    for (const node of graph.nodes) {
      if (node.canDrillDown) walk(node.id);
      else leafIds.push(node.id);
    }
  };
  walk(undefined);

  const orderClusterIds: string[] = [];
  const authClusterIds: string[] = [];
  const orderLegacyRanges: SourceRange[] = [];
  const authLegacyRanges: SourceRange[] = [];

  for (const id of leafIds) {
    const resolved = source.resolveCommunity(id);
    const legacyPartial = resolved.partialFiles.find(pf => pf.filePath === 'src/legacy.ts');
    if (!legacyPartial) continue;
    const names = resolved.symbols.filter(sym => sym.filePath === 'src/legacy.ts').map(sym => sym.name);
    const hasOrder = names.some(name => name.startsWith('legacyOrder'));
    const hasAuth = names.some(name => name.startsWith('legacyAuth'));
    expect(hasOrder && hasAuth).toBe(false);
    const ranges = legacyPartial.ranges.map(r => ({ path: 'src/legacy.ts', start: r.start, end: r.end }));
    if (hasOrder) {
      orderClusterIds.push(id);
      orderLegacyRanges.push(...ranges);
    }
    if (hasAuth) {
      authClusterIds.push(id);
      authLegacyRanges.push(...ranges);
    }
  }
  expect(orderClusterIds.length).toBeGreaterThan(0);
  expect(authClusterIds.length).toBeGreaterThan(0);
  return { orderClusterIds, authClusterIds, orderLegacyRanges, authLegacyRanges };
}

describe('real-Lore large-codebase scaling integration', () => {
  it('indexes real SCIP split-file communities, derives symbol-level plan deps, slices unitGraph/context, and joins SQLite v302 community ownership', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-lore-scaling-'));
    let source: Source | undefined;
    let reused: Source | null = null;
    try {
      const sourceDir = join(root, 'source');
      const stateDir = join(root, 'state');
      const dbPath = join(stateDir, 'run.db');
      await writeScalingFixture(sourceDir);

      const spec = parseConfig({
        name: 'lore-scaling',
        stateDir,
        source: {
          path: sourceDir,
          languages: ['typescript'],
          entryPoints: ['src/app.ts'],
          assets: [
            { path: 'package.json', role: 'reference' },
            { path: 'tsconfig.json', role: 'reference' },
          ],
        },
        target: { path: join(root, 'target'), language: 'javascript' },
        planning: { maxUnitFiles: 8, maxUnitLines: 500 },
      }, root);

      const signal = new AbortController().signal;
      source = await indexSource(spec, signal);
      expect(source.files).toHaveLength(28);
      expect(canInlineTasks(source)).toBe(false);

      const rootGraph = source.communityGraph();
      expect(rootGraph.totals.files).toBe(28);
      expect(rootGraph.nodes.some(node => node.canDrillDown)).toBe(true);

      const splitInfo = findLegacySplitCommunities(source);
      const rawPlan: Plan = {
        architecture: 'Six JIT units using real Lore split-file clusters and globs',
        skippedSources: [],
        units: [
          {
            id: 'orders',
            root: 'src/orders',
            contract: 'Orders + legacyOrder slice',
            dependsOn: [],
            clusters: [...splitInfo.orderClusterIds],
            sources: ['src/orders/**/*.ts', 'src/dead.ts'],
            excludeSources: ['src/dead.ts'],
            tasks: [],
          },
          {
            id: 'auth',
            root: 'src/auth',
            contract: 'Auth + legacyAuth slice',
            dependsOn: [],
            clusters: [...splitInfo.authClusterIds],
            sources: ['src/auth/**/*.ts'],
            tasks: [],
          },
          { id: 'billing', root: 'src/billing', contract: 'Billing', dependsOn: [], sources: ['src/billing/**/*.ts', 'src/dead.ts'], tasks: [] },
          { id: 'shipping', root: 'src/shipping', contract: 'Shipping', dependsOn: [], sources: ['src/shipping/**/*.ts'], tasks: [] },
          { id: 'banner', root: 'src/banner', contract: 'Zero-line banner', dependsOn: [], sources: ['src/banner.ts'], tasks: [] },
          { id: 'app', root: 'src/app', contract: 'App entry point', dependsOn: [], sources: ['src/app.ts'], tasks: [] },
        ],
      };

      const validated = validatePlan(spec, source, rawPlan);
      expect(validated.units.find(u => u.id === 'app')?.dependsOn).toEqual(['auth', 'billing', 'orders', 'shipping']);
      expect(validated.units.find(u => u.id === 'banner')?.sourceLines).toBe(0);

      const ordersUnit = validated.units.find(u => u.id === 'orders')!;
      const authUnit = validated.units.find(u => u.id === 'auth')!;
      expect(ordersUnit.ranges?.every(r => r.path === 'src/legacy.ts')).toBe(true);
      expect(authUnit.ranges?.every(r => r.path === 'src/legacy.ts')).toBe(true);

      const ordersDecls = source.unitGraph(ordersUnit.sources!, ordersUnit.ranges).files
        .find(f => f.file === 'src/legacy.ts')?.declarations?.map(d => d.name) ?? [];
      expect(ordersDecls).toContain('legacyOrderPipeline');
      expect(ordersDecls).not.toContain('legacyAuthVerify');

      const authDecls = source.unitGraph(authUnit.sources!, authUnit.ranges).files
        .find(f => f.file === 'src/legacy.ts')?.declarations?.map(d => d.name) ?? [];
      expect(authDecls).toContain('legacyAuthVerify');
      expect(authDecls).not.toContain('legacyOrderPipeline');

      const ordersSnippets = JSON.parse(await source.context(ordersUnit.sources!, ordersUnit.ranges)) as Array<{ file: string; text: string }>;
      const legacySnippet = ordersSnippets.find(s => s.file === 'src/legacy.ts')!;
      expect(legacySnippet.text).toContain('legacyOrderPipeline');
      expect(legacySnippet.text).not.toContain('legacyAuthVerify');
      expect(ordersSnippets.some(s => s.file === 'src/orders/core/base.ts')).toBe(true);

      const billingUnit = validated.units.find(u => u.id === 'billing')!;
      const billingTasks = validateUnitTaskPlan(
        spec,
        source,
        validated,
        billingUnit,
        {
          tasks: [{
            id: 'billing-t1',
            description: 'Port billing',
            sources: billingUnit.sources!.filter(f => f !== 'src/dead.ts'),
            paths: ['src/billing/billing.js'],
            dependsOn: [],
          }],
          skippedSources: [{ path: 'src/dead.ts', reason: 'Unreferenced dead code' }],
        },
        new Set(validated.units.map(u => u.id)),
      );
      expect(billingTasks.remainingSources).not.toContain('src/dead.ts');
      expect(billingTasks.remainingSourceLines).toBeLessThan(billingUnit.sourceLines!);

      {
        using db = open(dbPath);
        const writer = claim(db, spec);
        savePlan(writer, validated);
        expect(listWorkIds(db).size).toBe(6);
        saveUnitTasks(writer, 'billing', billingTasks.tasks, billingTasks.skippedSources, billingTasks.remainingSourceLines);
        expect(listWorkIds(db, 'billing').has('billing-t1')).toBe(false);
        expect(listWorkIds(db).has('billing-t1')).toBe(true);
        finish(writer, 'paused');
      }

      const facts = queryRun(dbPath, readFacts)!;
      expect(facts.run.skippedSources.map(s => s.path)).toEqual(['src/dead.ts']);
      expect(facts.units.find(u => u.id === 'billing')?.sourceLines).toBe(billingTasks.remainingSourceLines);

      const lorePath = lorePathForRun(dbPath);
      const { state: loreRunState } = readLoreRunState(dbPath);
      const dashboardGraph = readLoreCommunityGraph(lorePath, {
        entryPoints: ['src/app.ts'],
        ownership: loreRunState.ownership,
        skippedPaths: loreRunState.skippedPaths,
      })!;
      expect(dashboardGraph.nodes.some(n => n.hasEntryPoint)).toBe(true);
      expect(dashboardGraph.nodes.some(n => n.hasSplitFile)).toBe(true);

      const orderClusterDetail = readLoreCommunityDetail(lorePath, splitInfo.orderClusterIds[0]!, {
        ownership: loreRunState.ownership,
        entryPoints: ['src/app.ts'],
      })!;
      expect(orderClusterDetail.hasSplitFile).toBe(true);
      expect(orderClusterDetail.unitIds).toContain('orders');
      expect(orderClusterDetail.unitOwnership.find(o => o.unitId === 'orders')?.partialFiles[0]?.filePath).toBe('src/legacy.ts');

      reused = await reuseSource(spec, { fingerprint: source.fingerprint, manifest: sourceManifest(source)! }, signal);
      expect(reused?.fingerprint).toBe(source.fingerprint);
    } finally {
      if (reused) await releaseSource(reused);
      if (source) await releaseSource(source);
      await rm(root, { recursive: true, force: true });
    }
  });
});
