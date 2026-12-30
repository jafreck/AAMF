import { execFile as execFileCb } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { openLore } from '@jafreck/lore';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { parseConfig } from '../../../src/config.ts';
import type { Dispatch, Plan, SourceRange } from '../../../src/contracts.ts';
import { lorePathForRun } from '../../../src/knowledge/index.ts';
import { projectFacts } from '../../../src/observability/projection.ts';
import { serve } from '../../../src/observability/server.ts';
import { preservesPosixMode } from '../../../src/platform.ts';
import { database, deliver, migrate, replan } from '../../../src/run.ts';
import { queryRun, readFacts } from '../../../src/state/read-model.ts';

const execFile = promisify(execFileCb);

const unitGraphJsonSchema = z.object({
  files: z.array(z.object({
    file: z.string(),
    lines: z.number(),
    ranges: z.array(z.object({ start: z.number(), end: z.number() })).optional(),
    declarations: z.array(z.object({ name: z.string(), startLine: z.number(), endLine: z.number() })).optional(),
  })),
});

const contextSnippetSchema = z.array(z.object({
  file: z.string(),
  text: z.string(),
  ranges: z.array(z.object({ path: z.string(), start: z.number(), end: z.number() })),
}));

const dashboardLoreSchema = z.object({
  parentId: z.string().nullable(),
  level: z.number(),
  scope: z.array(z.object({ id: z.string(), label: z.string() })),
  nodes: z.array(z.object({
    id: z.string(),
    label: z.string(),
    canDrillDown: z.boolean(),
    hasEntryPoint: z.boolean(),
    unitIds: z.array(z.string()),
  })),
  totals: z.object({ files: z.number() }),
});

async function writeFixtureFile(baseDir: string, relPath: string, content: string): Promise<void> {
  const full = join(baseDir, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
}

async function writeScalingSourceFixture(sourceDir: string): Promise<void> {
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

  const domains: ReadonlyArray<{
    readonly dir: string;
    readonly prefix: string;
    readonly base: number;
  }> = [
    { dir: 'orders', prefix: 'order', base: 10 },
    { dir: 'auth', prefix: 'auth', base: 20 },
    { dir: 'billing', prefix: 'bill', base: 30 },
    { dir: 'shipping', prefix: 'ship', base: 40 },
  ];

  for (const domain of domains) {
    const { dir, prefix, base } = domain;
    await writeFixtureFile(
      sourceDir,
      `src/${dir}/core/base.ts`,
      `export function ${prefix}Base(x: number): number {\n  return x + ${base};\n}\n`,
    );
    await writeFixtureFile(
      sourceDir,
      `src/${dir}/core/scale.ts`,
      `import { ${prefix}Base } from './base.ts';\nexport function ${prefix}Scale(x: number): number {\n  return ${prefix}Base(x) * 2;\n}\n`,
    );
    await writeFixtureFile(
      sourceDir,
      `src/${dir}/core/index.ts`,
      `import { ${prefix}Base } from './base.ts';\nimport { ${prefix}Scale } from './scale.ts';\nexport function ${prefix}Core(x: number): number {\n  return ${prefix}Base(x) + ${prefix}Scale(x);\n}\n`,
    );
    await writeFixtureFile(
      sourceDir,
      `src/${dir}/ext/fee.ts`,
      `import { ${prefix}Core } from '../core/index.ts';\nexport function ${prefix}Fee(x: number): number {\n  return ${prefix}Core(x) + 1;\n}\n`,
    );
    await writeFixtureFile(
      sourceDir,
      `src/${dir}/ext/tax.ts`,
      `import { ${prefix}Fee } from './fee.ts';\nexport function ${prefix}Tax(x: number): number {\n  return ${prefix}Fee(x) + 2;\n}\n`,
    );
    await writeFixtureFile(
      sourceDir,
      `src/${dir}/ext/index.ts`,
      `import { ${prefix}Core } from '../core/index.ts';\nimport { ${prefix}Fee } from './fee.ts';\nimport { ${prefix}Tax } from './tax.ts';\nexport function ${prefix}Total(x: number): number {\n  return ${prefix}Core(x) + ${prefix}Fee(x) + ${prefix}Tax(x);\n}\n`,
    );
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
      '',
      'export function legacyOrderPipeline(x: number): number {',
      '  return legacyOrderAdjust(x) + orderFee(x) + orderTax(x) + orderTotal(x) - orderScale(x) - orderFee(x) - orderTax(x);',
      '}',
      '',
      'export function legacyAuthAudit(x: number): number {',
      '  return authBase(x) + authScale(x) + authCore(x);',
      '}',
      '',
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
      '',
      'export function runSummary(x: number): number {',
      '  return legacyOrderPipeline(x) + legacyAuthVerify(x) + billTotal(x) + shipTotal(x);',
      '}',
    ].join('\n') + '\n',
  );

  await writeFixtureFile(
    sourceDir,
    'src/dead.ts',
    'export function unusedLegacyCode(): number {\n  return 999;\n}\n',
  );

  await writeFixtureFile(sourceDir, 'src/banner.ts', '');

  await writeFixtureFile(
    sourceDir,
    'oracle.mjs',
    [
      "import { join } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const { runSummary } = await import(pathToFileURL(join(process.env.RAA_TARGET_PATH, 'src', 'app', 'app.js')).href);",
      'const actual = runSummary(1);',
      'const expected = 1080;',
      'if (actual !== expected) {',
      '  console.error(`ORACLE_MISMATCH: expected ${expected}, got ${actual}`);',
      '  process.exit(1);',
      '}',
    ].join('\n') + '\n',
  );
}

function findLegacySplitCommunities(lorePath: string): {
  readonly orderClusterIds: readonly string[];
  readonly authClusterIds: readonly string[];
  readonly orderLegacyRanges: readonly SourceRange[];
  readonly authLegacyRanges: readonly SourceRange[];
} {
  const lore = openLore(lorePath);
  try {
    const leafIds: string[] = [];
    const walk = (parentId?: string) => {
      const graph = lore.communityGraph({ parentId, maxNodes: 200 });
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
      const resolved = lore.resolveCommunity(id);
      const legacyPartial = resolved.partialFiles.find(pf => pf.filePath === 'src/legacy.ts');
      if (!legacyPartial) continue;
      const legacySymNames = resolved.symbols
        .filter(sym => sym.filePath === 'src/legacy.ts')
        .map(sym => sym.name);
      const hasOrder = legacySymNames.some(name => name.startsWith('legacyOrder'));
      const hasAuth = legacySymNames.some(name => name.startsWith('legacyAuth'));
      if (hasOrder && hasAuth) {
        throw new Error(`Expected Lore to split legacyOrder and legacyAuth into distinct communities (mixed in ${id})`);
      }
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

    if (!orderClusterIds.length || !authClusterIds.length) {
      throw new Error(`Expected Lore to split src/legacy.ts across order and auth communities (order=${orderClusterIds.length}, auth=${authClusterIds.length})`);
    }
    return { orderClusterIds, authClusterIds, orderLegacyRanges, authLegacyRanges };
  } finally {
    lore.close();
  }
}

describe('end-to-end large-codebase scaling verification', () => {
  it('runs real Lore 0.12.0 indexing, multi-level drill-down, split-file clusters, JIT plan-unit, scoped replan, sliced repair/review, finalize, and oracle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-scaling-e2e-'));
    try {
      const sourceDir = join(root, 'source');
      const stateDir = join(root, 'state');
      const targetDir = join(root, 'target');
      await writeScalingSourceFixture(sourceDir);

      const spec = parseConfig({
        name: 'scaling-e2e',
        stateDir,
        source: {
          path: sourceDir,
          languages: ['typescript'],
          entryPoints: ['src/app.ts'],
          assets: [
            { path: 'oracle.mjs', role: 'reference' },
            { path: 'package.json', role: 'reference' },
            { path: 'tsconfig.json', role: 'reference' },
          ],
        },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: {
            build: 'node -e "const fs=require(\'node:fs\'),cp=require(\'node:child_process\');for(const p of fs.readdirSync(\'src\',{recursive:true})){if(String(p).endsWith(\'.js\')){const r=cp.spawnSync(process.execPath,[\'--check\',\'src/\'+p],{stdio:\'inherit\'});if(r.status!==0)process.exit(r.status||1);}}"',
            test: 'node src/app/test.js',
          },
          oracle: {
            command: preservesPosixMode()
              ? 'node "$RAA_SOURCE_PATH/oracle.mjs"'
              : 'node "%RAA_SOURCE_PATH%\\oracle.mjs"',
          },
        },
        checks: {
          lint: 'off',
          review: 'unit',
          offline: true,
        },
        budgets: {
          maxRepairAttempts: 2,
          maxReviewRounds: 1,
          maxUnitFiles: 8,
          maxUnitLines: 500,
          onExhausted: 'pause',
        },
        agents: {
          concurrency: 2,
        },
      }, root);

      const lorePath = lorePathForRun(database(spec));
      let planAttempts = 0;
      let sawOversizedRejection = false;
      let planDetailsCanInline: unknown;
      const planUnitGraphs = new Map<string, ReturnType<typeof unitGraphJsonSchema.parse>>();
      let replanDetailsKeys: string[] = [];
      let replanSourceFiles: string[] = [];
      let legacyOrderRepairContext = '';
      let legacyOrderReviewContext = '';
      let brokeLegacyOrderOnce = false;
      let splitInfo: ReturnType<typeof findLegacySplitCommunities> | undefined;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') {
          planAttempts++;
          planDetailsCanInline = assignment.details?.canInlineTasks;
          splitInfo ??= findLegacySplitCommunities(lorePath);

          if (planAttempts === 1) {
            const oversizedPlan: Plan = {
              architecture: 'Intentionally oversized unit to test maxUnitFiles SemanticCorrection',
              skippedSources: [],
              units: [
                {
                  id: 'too-big',
                  root: 'src/too-big',
                  contract: 'Over budget',
                  dependsOn: [],
                  sources: ['src/orders/**/*.ts', 'src/billing/**/*.ts'],
                  tasks: [],
                },
                {
                  id: 'rest',
                  root: 'src/rest',
                  contract: 'Rest',
                  dependsOn: [],
                  sources: ['src/auth/**/*.ts', 'src/shipping/**/*.ts', 'src/legacy.ts', 'src/app.ts', 'src/dead.ts', 'src/banner.ts'],
                  tasks: [],
                },
              ],
            };
            const badResult = {
              status: 'pass' as const,
              summary: 'Oversized initial attempt',
              findings: [],
              plan: oversizedPlan,
            };
            try {
              await env.validateResponse?.(badResult);
            } catch (error) {
              if (error instanceof Error && /exceeds maxUnitFiles/i.test(error.message)) {
                sawOversizedRejection = true;
              }
              throw error;
            }
            return badResult;
          }

          const plan: Plan = {
            architecture: 'Six JIT units using Lore split-file clusters, globs, and derived dependencies.',
            skippedSources: [],
            units: [
              {
                id: 'orders',
                root: 'src/orders',
                contract: 'Order domain and legacy order pipeline',
                dependsOn: [],
                clusters: [...splitInfo.orderClusterIds],
                sources: ['src/orders/**/*.ts', 'src/dead.ts'],
                excludeSources: ['src/dead.ts'],
                tasks: [],
              },
              {
                id: 'auth',
                root: 'src/auth',
                contract: 'Auth domain and legacy auth verifier',
                dependsOn: [],
                clusters: [...splitInfo.authClusterIds],
                sources: ['src/auth/**/*.ts'],
                tasks: [],
              },
              {
                id: 'billing',
                root: 'src/billing',
                contract: 'Billing domain',
                dependsOn: [],
                sources: ['src/billing/**/*.ts', 'src/dead.ts'],
                tasks: [],
              },
              {
                id: 'shipping',
                root: 'src/shipping',
                contract: 'Shipping domain',
                dependsOn: [],
                sources: ['src/shipping/**/*.ts'],
                tasks: [],
              },
              {
                id: 'banner',
                root: 'src/banner',
                contract: 'Empty zero-symbol banner',
                dependsOn: [],
                sources: ['src/banner.ts'],
                tasks: [],
              },
              {
                id: 'app',
                root: 'src/app',
                contract: 'Application entry point runSummary',
                dependsOn: [],
                sources: ['src/app.ts'],
                tasks: [],
              },
            ],
          };
          const goodResult = {
            status: 'pass' as const,
            summary: 'Valid JIT plan with Lore clusters and globs',
            findings: [],
            plan,
          };
          await env.validateResponse?.(goodResult);
          return goodResult;
        }

        if (assignment.job === 'plan-unit') {
          const unitId = assignment.unit!.id;
          const parsedGraph = unitGraphJsonSchema.parse(JSON.parse(assignment.sourceContext ?? '{}'));
          planUnitGraphs.set(unitId, parsedGraph);

          if (unitId === 'orders') {
            const result = {
              status: 'pass' as const,
              summary: 'Decompose orders + legacyOrder slice',
              findings: [],
              tasks: [{
                id: 'orders-t1',
                description: 'Port orders modules and legacyOrder slice',
                sources: [
                  'src/orders/core/base.ts',
                  'src/orders/core/scale.ts',
                  'src/orders/core/index.ts',
                  'src/orders/ext/fee.ts',
                  'src/orders/ext/tax.ts',
                  'src/orders/ext/index.ts',
                  'src/legacy.ts',
                ],
                paths: ['src/orders/orders.js'],
                dependsOn: [],
                ranges: [...splitInfo!.orderLegacyRanges],
              }],
              skippedSources: [],
            };
            await env.validateResponse?.(result);
            return result;
          }

          if (unitId === 'auth') {
            const result = {
              status: 'pass' as const,
              summary: 'Decompose auth + legacyAuth slice',
              findings: [],
              tasks: [{
                id: 'auth-t1',
                description: 'Port auth modules and legacyAuth slice',
                sources: [
                  'src/auth/core/base.ts',
                  'src/auth/core/scale.ts',
                  'src/auth/core/index.ts',
                  'src/auth/ext/fee.ts',
                  'src/auth/ext/tax.ts',
                  'src/auth/ext/index.ts',
                  'src/legacy.ts',
                ],
                paths: ['src/auth/auth.js'],
                dependsOn: [],
                ranges: [...splitInfo!.authLegacyRanges],
              }],
              skippedSources: [],
            };
            await env.validateResponse?.(result);
            return result;
          }

          if (unitId === 'billing') {
            const result = {
              status: 'pass' as const,
              summary: 'Skip dead.ts and decompose billing',
              findings: [],
              tasks: [{
                id: 'billing-t1',
                description: 'Port billing modules',
                sources: [
                  'src/billing/core/base.ts',
                  'src/billing/core/scale.ts',
                  'src/billing/core/index.ts',
                  'src/billing/ext/fee.ts',
                  'src/billing/ext/tax.ts',
                  'src/billing/ext/index.ts',
                ],
                paths: ['src/billing/billing.js'],
                dependsOn: [],
              }],
              skippedSources: [{ path: 'src/dead.ts', reason: 'Unreferenced dead code' }],
            };
            await env.validateResponse?.(result);
            return result;
          }

          if (unitId === 'shipping') {
            const result = {
              status: 'pass' as const,
              summary: 'Decompose shipping',
              findings: [],
              tasks: [{
                id: 'shipping-t1',
                description: 'Port shipping modules',
                sources: [
                  'src/shipping/core/base.ts',
                  'src/shipping/core/scale.ts',
                  'src/shipping/core/index.ts',
                  'src/shipping/ext/fee.ts',
                  'src/shipping/ext/tax.ts',
                  'src/shipping/ext/index.ts',
                ],
                paths: ['src/shipping/shipping.js'],
                dependsOn: [],
              }],
              skippedSources: [],
            };
            await env.validateResponse?.(result);
            return result;
          }

          if (unitId === 'banner') {
            const result = {
              status: 'pass' as const,
              summary: 'Decompose zero-symbol banner',
              findings: [],
              tasks: [{
                id: 'banner-t1',
                description: 'Port banner',
                sources: ['src/banner.ts'],
                paths: ['src/banner/banner.js'],
                dependsOn: [],
              }],
              skippedSources: [],
            };
            await env.validateResponse?.(result);
            return result;
          }

          const result = {
            status: 'pass' as const,
            summary: 'Decompose app',
            findings: [],
            tasks: [{
              id: 'app-t1',
              description: 'Port app entry point and smoke test',
              sources: ['src/app.ts'],
              paths: ['src/app/app.js', 'src/app/test.js'],
              dependsOn: [],
            }],
            skippedSources: [],
          };
          await env.validateResponse?.(result);
          return result;
        }

        if (assignment.job === 'scaffold') {
          await writeFixtureFile(env.cwd, 'package.json', '{"name":"scaling-e2e-out","type":"module"}\n');
          await writeFixtureFile(env.cwd, 'src/app/test.js', 'process.exit(0);\n');
          return { status: 'pass', summary: 'Scaffolded JS workspace', findings: [] };
        }

        if (assignment.job === 'task') {
          const taskId = assignment.task!.id;
          if (taskId === 'orders-t1') {
            if (!brokeLegacyOrderOnce) {
              brokeLegacyOrderOnce = true;
              await writeFixtureFile(env.cwd, 'src/orders/orders.js', 'export function legacyOrderPipeline( { syntax error\n');
            } else {
              await writeFixtureFile(
                env.cwd,
                'src/orders/orders.js',
                [
                  'const orderBase = x => x + 10;',
                  'const orderScale = x => orderBase(x) * 2;',
                  'const orderCore = x => orderBase(x) + orderScale(x);',
                  'const orderFee = x => orderCore(x) + 1;',
                  'const orderTax = x => orderFee(x) + 2;',
                  'const orderTotal = x => orderCore(x) + orderFee(x) + orderTax(x);',
                  'export const legacyOrderAdjust = x => orderBase(x) + orderCore(x);',
                  'export const legacyOrderPipeline = x => legacyOrderAdjust(x) + orderTotal(x);',
                ].join('\n') + '\n',
              );
            }
          } else if (taskId === 'auth-t1') {
            await writeFixtureFile(
              env.cwd,
              'src/auth/auth.js',
              [
                'const authBase = x => x + 20;',
                'const authScale = x => authBase(x) * 2;',
                'const authCore = x => authBase(x) + authScale(x);',
                'const authFee = x => authCore(x) + 1;',
                'const authTax = x => authFee(x) + 2;',
                'const authTotal = x => authCore(x) + authFee(x) + authTax(x);',
                'export const legacyAuthAudit = x => authBase(x) + authCore(x);',
                'export const legacyAuthVerify = x => legacyAuthAudit(x) + authTotal(x);',
              ].join('\n') + '\n',
            );
          } else if (taskId === 'billing-t1') {
            await writeFixtureFile(
              env.cwd,
              'src/billing/billing.js',
              [
                'const billBase = x => x + 30;',
                'const billScale = x => billBase(x) * 2;',
                'const billCore = x => billBase(x) + billScale(x);',
                'const billFee = x => billCore(x) + 1;',
                'const billTax = x => billFee(x) + 2;',
                'export const billTotal = x => billCore(x) + billFee(x) + billTax(x);',
              ].join('\n') + '\n',
            );
          } else if (taskId === 'shipping-t1') {
            await writeFixtureFile(
              env.cwd,
              'src/shipping/shipping.js',
              [
                'const shipBase = x => x + 40;',
                'const shipScale = x => shipBase(x) * 2;',
                'const shipCore = x => shipBase(x) + shipScale(x);',
                'const shipFee = x => shipCore(x) + 1;',
                'const shipTax = x => shipFee(x) + 2;',
                'export const shipTotal = x => shipCore(x) + shipFee(x) + shipTax(x);',
              ].join('\n') + '\n',
            );
          } else if (taskId === 'banner-t1') {
            await writeFixtureFile(env.cwd, 'src/banner/banner.js', 'export const banner = "";\n');
          } else if (taskId === 'app-t1' || taskId === 'app-t2') {
            await writeFixtureFile(
              env.cwd,
              'src/app/app.js',
              [
                "import { legacyOrderPipeline } from '../orders/orders.js';",
                "import { legacyAuthVerify } from '../auth/auth.js';",
                "import { billTotal } from '../billing/billing.js';",
                "import { shipTotal } from '../shipping/shipping.js';",
                'export function runSummary(x) {',
                '  return legacyOrderPipeline(x) + legacyAuthVerify(x) + billTotal(x) + shipTotal(x);',
                '}',
              ].join('\n') + '\n',
            );
            await writeFixtureFile(
              env.cwd,
              'src/app/test.js',
              [
                "import { runSummary } from './app.js';",
                'if (runSummary(1) !== 1080) {',
                '  console.error(`Expected 1080, got ${runSummary(1)}`);',
                '  process.exit(1);',
                '}',
              ].join('\n') + '\n',
            );
          }
          return { status: 'pass', summary: `Implemented ${taskId}`, findings: [] };
        }

        if (assignment.job === 'repair' && assignment.unit?.id === 'orders') {
          legacyOrderRepairContext = assignment.sourceContext ?? '';
          await writeFixtureFile(
            env.cwd,
            'src/orders/orders.js',
            [
              'const orderBase = x => x + 10;',
              'const orderScale = x => orderBase(x) * 2;',
              'const orderCore = x => orderBase(x) + orderScale(x);',
              'const orderFee = x => orderCore(x) + 1;',
              'const orderTax = x => orderFee(x) + 2;',
              'const orderTotal = x => orderCore(x) + orderFee(x) + orderTax(x);',
              'export const legacyOrderAdjust = x => orderBase(x) + orderCore(x);',
              'export const legacyOrderPipeline = x => legacyOrderAdjust(x) + orderTotal(x);',
            ].join('\n') + '\n',
          );
          return { status: 'pass', summary: 'Repaired orders.js syntax error', findings: [] };
        }

        if (assignment.job === 'review') {
          if (assignment.unit?.id === 'orders') {
            legacyOrderReviewContext = assignment.sourceContext ?? '';
          }
          return { status: 'pass', summary: 'Review passed', findings: [] };
        }

        if (assignment.job === 'replan') {
          replanDetailsKeys = Object.keys(assignment.details ?? {}).sort();
          const parsedGraph = unitGraphJsonSchema.parse(JSON.parse(assignment.sourceContext ?? '{}'));
          replanSourceFiles = parsedGraph.files.map(f => f.file);
          const result = {
            status: 'pass' as const,
            summary: 'Replanned app unit while leaving completed billing and banner untouched',
            findings: [],
            planPatch: {
              units: [{
                id: 'app',
                root: 'src/app',
                contract: 'Application entry point runSummary (replanned)',
                dependsOn: ['orders', 'auth', 'billing', 'shipping'],
                sources: ['src/app.ts'],
                tasks: [{
                  id: 'app-t2',
                  description: 'Port app entry point and smoke test (replanned)',
                  sources: ['src/app.ts'],
                  paths: ['src/app/app.js', 'src/app/test.js'],
                  dependsOn: [],
                }],
              }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
            },
          };
          await env.validateResponse?.(result);
          return result;
        }

        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const signal = new AbortController().signal;
      const planCp = await migrate(spec, 'run', 'plan', signal, { dispatch });
      expect(planCp.name).toBe('plan');
      expect(planDetailsCanInline).toBe(false);
      expect(sawOversizedRejection).toBe(true);
      expect(planAttempts).toBe(2);

      const postPlanFacts = queryRun(database(spec), readFacts)!;
      expect(postPlanFacts.units).toHaveLength(6);
      expect(postPlanFacts.tasks).toHaveLength(0);
      const projectedPostPlan = projectFacts(postPlanFacts);
      expect(projectedPostPlan.units.every(u => u.jitPending)).toBe(true);

      const appUnit = postPlanFacts.units.find(u => u.id === 'app')!;
      expect(appUnit.dependsOn).toEqual(['auth', 'billing', 'orders', 'shipping']);
      const ordersUnit = postPlanFacts.units.find(u => u.id === 'orders')!;
      const authUnit = postPlanFacts.units.find(u => u.id === 'auth')!;
      expect(ordersUnit.ranges?.every(r => r.path === 'src/legacy.ts')).toBe(true);
      expect(authUnit.ranges?.every(r => r.path === 'src/legacy.ts')).toBe(true);

      const server = await serve(database(spec), 0, { entryPoints: ['src/app.ts'] });
      try {
        const addr = server.address();
        if (!addr || typeof addr !== 'object') throw new Error('Expected TCP address');
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const rootRes = await fetch(`${baseUrl}/api/lore`);
        expect(rootRes.status).toBe(200);
        const rootGraph = dashboardLoreSchema.parse(await rootRes.json());
        expect(rootGraph.totals.files).toBe(28);
        expect(rootGraph.nodes.some(n => n.hasEntryPoint)).toBe(true);
        const drillable = rootGraph.nodes.find(n => n.canDrillDown);
        expect(drillable).toBeDefined();

        const childRes = await fetch(`${baseUrl}/api/lore?parent=${encodeURIComponent(drillable!.id)}`);
        expect(childRes.status).toBe(200);
        const childGraph = dashboardLoreSchema.parse(await childRes.json());
        expect(childGraph.parentId).toBe(drillable!.id);
        expect(childGraph.scope).toEqual([{ id: drillable!.id, label: drillable!.label }]);
        expect(childGraph.nodes.length).toBeGreaterThanOrEqual(2);

        const badRes = await fetch(`${baseUrl}/api/lore?parent=../bad`);
        expect(badRes.status).toBe(400);
        const missingRes = await fetch(`${baseUrl}/api/lore?parent=c-000000000000`);
        expect(missingRes.status).toBe(404);
      } finally {
        if (server.listening) {
          await new Promise<void>(resolve => server.close(() => resolve()));
        }
      }

      const billingCp = await migrate(spec, 'resume', 'unit:billing', signal, { dispatch });
      expect(billingCp.name).toBe('unit:billing');
      const bannerCp = await migrate(spec, 'resume', 'unit:banner', signal, { dispatch });
      expect(bannerCp.name).toBe('unit:banner');

      const preReplanFacts = queryRun(database(spec), readFacts)!;
      const doneBilling = preReplanFacts.units.find(u => u.id === 'billing')!;
      const doneBanner = preReplanFacts.units.find(u => u.id === 'banner')!;
      expect(doneBilling.status).toBe('done');
      expect(doneBanner.status).toBe('done');
      expect(doneBanner.sourceLines).toBe(0);
      expect(preReplanFacts.run.skippedSources.map(s => s.path)).toEqual(['src/dead.ts']);

      const replanned = await replan(spec, 'app', { reason: 'Refine app unit after billing JIT skip' }, signal, { dispatch });
      expect(replanDetailsKeys).toContain('unitSummaries');
      expect(replanDetailsKeys).not.toContain('currentPlan');
      expect(replanSourceFiles).toEqual(['src/app.ts']);
      expect(replanned.units.find(u => u.id === 'billing')?.sourceLines).toBe(doneBilling.sourceLines);
      expect(replanned.units.find(u => u.id === 'banner')?.sourceLines).toBe(0);
      expect(replanned.units.find(u => u.id === 'app')?.tasks[0]?.id).toBe('app-t2');

      const finalCp = await migrate(spec, 'resume', 'final', signal, { dispatch });
      expect(finalCp.name).toBe('final');

      const ordersGraph = planUnitGraphs.get('orders')!;
      const ordersLegacyDecls = ordersGraph.files.find(f => f.file === 'src/legacy.ts')?.declarations?.map(d => d.name) ?? [];
      expect(ordersLegacyDecls).toContain('legacyOrderPipeline');
      expect(ordersLegacyDecls).not.toContain('legacyAuthVerify');

      const authGraph = planUnitGraphs.get('auth')!;
      const authLegacyDecls = authGraph.files.find(f => f.file === 'src/legacy.ts')?.declarations?.map(d => d.name) ?? [];
      expect(authLegacyDecls).toContain('legacyAuthVerify');
      expect(authLegacyDecls).not.toContain('legacyOrderPipeline');

      const repairSnippets = contextSnippetSchema.parse(JSON.parse(legacyOrderRepairContext));
      const repairLegacy = repairSnippets.find(s => s.file === 'src/legacy.ts')!;
      expect(repairLegacy.text).toContain('legacyOrderPipeline');
      expect(repairLegacy.text).not.toContain('legacyAuthVerify');

      const reviewSnippets = contextSnippetSchema.parse(JSON.parse(legacyOrderReviewContext));
      const reviewLegacy = reviewSnippets.find(s => s.file === 'src/legacy.ts')!;
      expect(reviewLegacy.text).toContain('legacyOrderPipeline');
      expect(reviewLegacy.text).not.toContain('legacyAuthVerify');

      const finalFacts = queryRun(database(spec), readFacts)!;
      expect(finalFacts.run.status).toBe('completed');
      expect(finalFacts.units.every(u => u.status === 'done')).toBe(true);
      expect(finalFacts.attempts.filter(a => a.kind === 'plan-unit').length).toBeGreaterThanOrEqual(5);

      const exported = await deliver(spec, 'head', 'refs/heads/scaling-e2e', undefined, signal);
      expect(exported.commit).toMatch(/^[a-f0-9]{40}$/);

      const verifyDir = join(root, 'exported');
      await execFile('git', ['clone', '--quiet', '--branch', 'scaling-e2e', targetDir, verifyDir]);
      await execFile(process.execPath, [join(sourceDir, 'oracle.mjs')], {
        cwd: verifyDir,
        env: { ...process.env, RAA_TARGET_PATH: verifyDir, RAA_SOURCE_PATH: sourceDir },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
