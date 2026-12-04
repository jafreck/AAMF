import { afterEach, describe, expect, it } from 'vitest';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import {
  killAllTracked,
  listFiles,
  listResolvedEdges,
  listSymbols,
  listTypeRefs,
  openReadOnly,
  validateIndex,
} from '@jafreck/lore';
import { buildKbIndex } from '../../src/flow/steps/kb-indexing.js';
import { buildTaskGraphStep } from '../../src/flow/steps/task-graph.js';
import { createMockLauncher, setupFlowTest, type FlowTestEnv } from '../helpers/flow-mocks.js';

const environments: FlowTestEnv[] = [];

function findExecutableOnPath(command: string, pathEnv: string): string | null {
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, command);
    try {
      accessSync(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // try next entry
    }
  }
  return null;
}

async function createIsolatedToolPath(baseDir: string, originalPath: string | undefined): Promise<string> {
  const toolBinDir = join(baseDir, 'isolated-tool-bin');
  await mkdir(toolBinDir, { recursive: true });
  await symlink(process.execPath, join(toolBinDir, process.platform === 'win32' ? 'node.exe' : 'node'));

  // scip-python shells out to python/pip to inspect the interpreter environment.
  // Symlink only those interpreter tools (never scip-* or node_modules/.bin) so
  // Homebrew/pyenv Python works while proving SCIP binaries come solely from hoisted discovery.
  if (originalPath) {
    for (const pyCmd of ['python3', 'python', 'pip3', 'pip']) {
      const pyPath = findExecutableOnPath(pyCmd, originalPath);
      if (pyPath) {
        await symlink(pyPath, join(toolBinDir, pyCmd));
      }
    }
  }

  return [toolBinDir, '/usr/bin', '/bin'].join(delimiter);
}

function isCommandOnPath(command: string, pathEnv: string): boolean {
  return findExecutableOnPath(command, pathEnv) !== null;
}

afterEach(async () => {
  killAllTracked();
  for (const env of environments.splice(0)) {
    if (env.ctx.kbServer) {
      await env.ctx.kbServer.stop();
      env.ctx.kbServer = undefined;
    }
    await env.cleanup();
  }
});

describe('Real SCIP Phase 0 -> Phase 1 integration', () => {
  it(
    'indexes a multi-file TypeScript project via hoisted scip-typescript (including symlinked source.path) and builds the Phase 1 task graph',
    { timeout: 30_000 },
    async () => {
      const env = await setupFlowTest(createMockLauncher(), {
        source: {
          language: 'typescript',
          languages: ['typescript'],
          includePatterns: ['src/**/*.ts'],
          excludePatterns: ['node_modules', 'dist'],
        },
        target: { language: 'rust' },
        kb: {
          execution: { allowSubprocessExecution: true },
        },
        execution: {
          maxRetriesPerTask: 1,
        },
        pipeline: {
          maxLinesPerTask: 12,
        },
      });
      environments.push(env);

      const realSourceDir = join(env.tempDir, 'ts-real-source');
      const symlinkSourceDir = join(env.tempDir, 'ts-source-link');
      await mkdir(join(realSourceDir, 'src'), { recursive: true });
      await symlink(realSourceDir, symlinkSourceDir);
      env.ctx.config.source.path = symlinkSourceDir;

      await writeFile(join(realSourceDir, 'package.json'), JSON.stringify({
        name: 'ts-scip-fixture',
        version: '1.0.0',
        type: 'module',
      }, null, 2));
      await writeFile(join(realSourceDir, 'tsconfig.json'), JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
        },
        include: ['src/**/*.ts'],
      }, null, 2));

      await writeFile(join(realSourceDir, 'src', 'types.ts'), [
        'export interface MetricSample {',
        '  readonly name: string;',
        '  readonly value: number;',
        '}',
        '',
        'export class MetricAccumulator {',
        '  private total = 0;',
        '  private count = 0;',
        '',
        '  add(sample: MetricSample): void {',
        '    this.total += sample.value;',
        '    this.count += 1;',
        '  }',
        '',
        '  average(): number {',
        '    return this.count === 0 ? 0 : this.total / this.count;',
        '  }',
        '}',
        '',
      ].join('\n'));

      await writeFile(join(realSourceDir, 'src', 'formatter.ts'), [
        "import type { MetricSample } from './types.js';",
        '',
        'export function formatSample(sample: MetricSample): string {',
        '  const rounded = Math.round(sample.value * 100) / 100;',
        '  return `${sample.name}=${rounded}`;',
        '}',
        '',
        'export function summarizeSamples(samples: MetricSample[]): string {',
        '  const formatted = samples.map(item => formatSample(item));',
        "  return formatted.join(', ');",
        '}',
        '',
      ].join('\n'));

      await writeFile(join(realSourceDir, 'src', 'pipeline.ts'), [
        "import { MetricAccumulator, type MetricSample } from './types.js';",
        "import { summarizeSamples } from './formatter.js';",
        '',
        'export function runPipeline(samples: MetricSample[]): { summary: string; avg: number } {',
        '  const accumulator = new MetricAccumulator();',
        '  for (const sample of samples) {',
        '    accumulator.add(sample);',
        '  }',
        '  const summary = summarizeSamples(samples);',
        '  return { summary, avg: accumulator.average() };',
        '}',
        '',
      ].join('\n'));

      const originalPath = process.env.PATH;
      const strippedPath = await createIsolatedToolPath(env.tempDir, originalPath);
      expect(strippedPath).not.toContain('node_modules');
      expect(isCommandOnPath('scip-typescript', strippedPath)).toBe(false);

      try {
        process.env.PATH = strippedPath;
        const phase0 = await buildKbIndex(env.flowCtx);
        expect(phase0.success).toBe(true);
        expect(process.env.PATH).toBe(strippedPath);
      } finally {
        process.env.PATH = originalPath;
      }

      const canonicalSourceRoot = realpathSync(realSourceDir);
      const includeGlobs = [...env.ctx.config.source.includePatterns];
      const excludeGlobs = [...env.ctx.config.source.excludePatterns];
      const report = validateIndex(env.ctx.paths.kbDbFile, {
        rootDir: canonicalSourceRoot,
        branch: env.ctx.config.source.branch,
        walkerConfig: {
          rootDir: canonicalSourceRoot,
          branch: env.ctx.config.source.branch,
          includeGlobs,
          excludeGlobs,
        },
        scipScope: {
          languages: ['typescript'],
          includeGlobs,
          excludeGlobs,
        },
        policy: {
          profile: 'migration-grade',
          includeGlobs,
          excludeGlobs,
          thresholds: { minCallRefs: 1, maxSymbolLessFiles: 0 },
        },
      });

      expect(report.errors).toEqual([]);
      expect(report.ok).toBe(true);
      expect(report.provenance.indexers).toEqual(expect.arrayContaining([
        expect.objectContaining({
          provider: 'scip',
          indexer: 'scip-typescript',
          status: 'succeeded',
          attempted: true,
        }),
        expect.objectContaining({
          indexer: 'lsp',
          status: 'disabled',
          attempted: false,
        }),
      ]));

      const db = openReadOnly(env.ctx.paths.kbDbFile);
      try {
        const files = listFiles(db);
        expect(files.map(f => f.path).sort()).toEqual([
          join(canonicalSourceRoot, 'src', 'formatter.ts'),
          join(canonicalSourceRoot, 'src', 'pipeline.ts'),
          join(canonicalSourceRoot, 'src', 'types.ts'),
        ]);

        const symbols = listSymbols(db, { limit: 1_000 });
        expect(symbols.map(s => s.name)).toEqual(expect.arrayContaining([
          'MetricSample',
          'MetricAccumulator',
          'formatSample',
          'summarizeSamples',
          'runPipeline',
        ]));

        const edges = listResolvedEdges(db, { resolvedOnly: true });
        expect(edges).toEqual(expect.arrayContaining([
          expect.objectContaining({
            caller_name: 'runPipeline',
            callee_name: 'summarizeSamples',
            resolution_method: 'scip_definition',
          }),
          expect.objectContaining({
            caller_name: 'summarizeSamples',
            callee_name: 'formatSample',
            resolution_method: 'scip_definition',
          }),
        ]));

        const typeRefs = listTypeRefs(db);
        expect(typeRefs.length).toBeGreaterThan(0);
        expect(typeRefs.some(ref => ref.type_name === 'MetricSample')).toBe(true);
      } finally {
        db.close();
      }

      const phase1 = await buildTaskGraphStep(env.flowCtx);
      expect(phase1.success).toBe(true);
      expect(phase1.taskGraph).toBeDefined();
      const persistedTasks = JSON.parse(await readFile(phase1.outputPath!, 'utf8')) as Array<{
        dependencies: string[];
        sourceFiles: string[];
      }>;
      expect(persistedTasks.length).toBeGreaterThanOrEqual(2);
      expect(phase1.taskGraph!.taskCount).toBe(persistedTasks.length);
      const totalDeps = persistedTasks.reduce((sum, task) => sum + task.dependencies.length, 0);
      expect(totalDeps).toBeGreaterThan(0);

      const allTaskFiles = new Set(persistedTasks.flatMap(task => task.sourceFiles));
      expect(allTaskFiles).toContain(join(canonicalSourceRoot, 'src', 'types.ts'));
      expect(allTaskFiles).toContain(join(canonicalSourceRoot, 'src', 'formatter.ts'));
      expect(allTaskFiles).toContain(join(canonicalSourceRoot, 'src', 'pipeline.ts'));

      const depSummary = JSON.parse(await readFile(env.ctx.paths.dependencySummaryFile, 'utf8')) as {
        fileCount: number;
      };
      expect(depSummary.fileCount).toBe(3);
    },
  );

  it(
    'indexes a multi-file Python project via hoisted scip-python and builds the Phase 1 task graph',
    { timeout: 30_000 },
    async () => {
      const env = await setupFlowTest(createMockLauncher(), {
        source: {
          language: 'python',
          languages: ['python'],
          includePatterns: ['pkg/**/*.py'],
          excludePatterns: ['__pycache__', '.venv'],
        },
        target: { language: 'typescript' },
        kb: {
          execution: { allowSubprocessExecution: true },
        },
        execution: {
          maxRetriesPerTask: 1,
        },
        pipeline: {
          maxLinesPerTask: 10,
        },
      });
      environments.push(env);

      const sourceDir = join(env.tempDir, 'py-source');
      await mkdir(join(sourceDir, 'pkg'), { recursive: true });
      env.ctx.config.source.path = sourceDir;

      await writeFile(join(sourceDir, 'pyproject.toml'), [
        '[project]',
        'name = "py-scip-fixture"',
        'version = "0.1.0"',
        '',
      ].join('\n'));
      await writeFile(join(sourceDir, 'pkg', '__init__.py'), '"""Fixture package."""\n');

      await writeFile(join(sourceDir, 'pkg', 'models.py'), [
        'class OrderItem:',
        '    def __init__(self, sku: str, price: float, qty: int) -> None:',
        '        self.sku = sku',
        '        self.price = price',
        '        self.qty = qty',
        '',
        '    def line_total(self) -> float:',
        '        return self.price * self.qty',
        '',
        '',
        'def compute_subtotal(item: OrderItem) -> float:',
        '    return item.line_total()',
        '',
      ].join('\n'));

      await writeFile(join(sourceDir, 'pkg', 'pricing.py'), [
        'from pkg.models import OrderItem, compute_subtotal',
        '',
        '',
        'def calculate_total(items: list[OrderItem], tax_rate: float) -> float:',
        '    subtotal = 0.0',
        '    for item in items:',
        '        subtotal += compute_subtotal(item)',
        '    return subtotal * (1.0 + tax_rate)',
        '',
      ].join('\n'));

      await writeFile(join(sourceDir, 'pkg', 'service.py'), [
        'from pkg.models import OrderItem',
        'from pkg.pricing import calculate_total',
        '',
        '',
        'def checkout(items: list[OrderItem]) -> float:',
        '    base = calculate_total(items, 0.08)',
        '    return round(base, 2)',
        '',
      ].join('\n'));

      const originalPath = process.env.PATH;
      const strippedPath = await createIsolatedToolPath(env.tempDir, originalPath);
      expect(strippedPath).not.toContain('node_modules');
      expect(isCommandOnPath('scip-python', strippedPath)).toBe(false);

      try {
        process.env.PATH = strippedPath;
        const phase0 = await buildKbIndex(env.flowCtx);
        expect(phase0.success).toBe(true);
        expect(process.env.PATH).toBe(strippedPath);
      } finally {
        process.env.PATH = originalPath;
      }

      const canonicalSourceRoot = realpathSync(sourceDir);
      const includeGlobs = [...env.ctx.config.source.includePatterns];
      const excludeGlobs = [...env.ctx.config.source.excludePatterns];
      const report = validateIndex(env.ctx.paths.kbDbFile, {
        rootDir: canonicalSourceRoot,
        branch: env.ctx.config.source.branch,
        walkerConfig: {
          rootDir: canonicalSourceRoot,
          branch: env.ctx.config.source.branch,
          includeGlobs,
          excludeGlobs,
        },
        scipScope: {
          languages: ['python'],
          includeGlobs,
          excludeGlobs,
        },
        policy: {
          profile: 'migration-grade',
          includeGlobs,
          excludeGlobs,
          thresholds: { minCallRefs: 1, maxSymbolLessFiles: 0 },
        },
      });

      expect(report.errors).toEqual([]);
      expect(report.ok).toBe(true);
      expect(report.provenance.indexers).toEqual(expect.arrayContaining([
        expect.objectContaining({
          provider: 'scip',
          indexer: 'scip-python',
          status: 'succeeded',
          attempted: true,
        }),
        expect.objectContaining({
          indexer: 'lsp',
          status: 'disabled',
          attempted: false,
        }),
      ]));

      const db = openReadOnly(env.ctx.paths.kbDbFile);
      try {
        const symbols = listSymbols(db, { limit: 1_000 });
        expect(symbols.map(s => s.name)).toEqual(expect.arrayContaining([
          'OrderItem',
          'compute_subtotal',
          'calculate_total',
          'checkout',
        ]));

        const edges = listResolvedEdges(db, { resolvedOnly: true });
        expect(edges).toEqual(expect.arrayContaining([
          expect.objectContaining({
            caller_name: 'checkout',
            callee_name: 'calculate_total',
            resolution_method: 'scip_definition',
          }),
          expect.objectContaining({
            caller_name: 'calculate_total',
            callee_name: 'compute_subtotal',
            resolution_method: 'scip_definition',
          }),
        ]));

        const typeRefs = listTypeRefs(db);
        expect(typeRefs.length).toBeGreaterThan(0);
        expect(typeRefs.some(ref => ref.type_name === 'OrderItem')).toBe(true);
      } finally {
        db.close();
      }

      const phase1 = await buildTaskGraphStep(env.flowCtx);
      expect(phase1.success).toBe(true);
      expect(phase1.taskGraph).toBeDefined();
      const persistedTasks = JSON.parse(await readFile(phase1.outputPath!, 'utf8')) as Array<{
        dependencies: string[];
        sourceFiles: string[];
      }>;
      expect(persistedTasks.length).toBeGreaterThanOrEqual(2);
      expect(phase1.taskGraph!.taskCount).toBe(persistedTasks.length);
      const totalDeps = persistedTasks.reduce((sum, task) => sum + task.dependencies.length, 0);
      expect(totalDeps).toBeGreaterThan(0);

      const allTaskFiles = new Set(persistedTasks.flatMap(task => task.sourceFiles));
      expect(allTaskFiles).toContain(join(canonicalSourceRoot, 'pkg', 'models.py'));
      expect(allTaskFiles).toContain(join(canonicalSourceRoot, 'pkg', 'pricing.py'));
      expect(allTaskFiles).toContain(join(canonicalSourceRoot, 'pkg', 'service.py'));
    },
  );
});
