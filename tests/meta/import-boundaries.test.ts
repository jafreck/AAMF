import { parse } from '@babel/parser';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, extname, join, posix, relative, resolve } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { GateRawStream, Stage4FailureItem } from '../../src/pipeline/index.js';
import type { GateRawStream as VerificationGateRawStream, Stage4FailureItem as VerificationStage4FailureItem } from '../../src/verification/workspace/diagnostics.js';

const src = resolve(import.meta.dirname, '../../src');

interface ModuleReference {
  readonly target: string;
  readonly names: readonly string[];
  readonly kind: 'import' | 'export';
}

function isAstNode(value: unknown): value is Readonly<Record<string, unknown>> & { readonly type: string } {
  return value !== null && typeof value === 'object' && 'type' in value && typeof value.type === 'string';
}

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : /\.(?:tsx?|[cm]ts)$/.test(entry.name) ? [path] : [];
  }));
  return files.flat().sort();
}

function references(path: string, text: string): ModuleReference[] {
  const result: ModuleReference[] = [];
  const add = (specifier: string, kind: ModuleReference['kind'], names: readonly string[] = []): void => {
    const target = specifier.startsWith('.')
      ? posix.normalize(relative(src, resolve(dirname(path), specifier)).replaceAll('\\', '/'))
        .replace(/\.([cm]?)js$/, '.$1ts')
      : specifier;
    result.push({ target, names, kind });
  };

  const literal = (value: unknown): string | undefined =>
    isAstNode(value) && value.type === 'StringLiteral' && typeof value.value === 'string' ? value.value : undefined;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isAstNode(value)) return;
    const node = value;
    const specifier = literal(
      node.type === 'ImportExpression' ? node.source
        : node.type === 'TSImportType' ? node.argument
          : node.type === 'TSExternalModuleReference' ? node.expression
            : undefined,
    );
    if (specifier !== undefined) add(specifier, 'import');
    for (const child of Object.values(node)) visit(child);
  };
  const { program } = parse(text, {
    sourceType: 'unambiguous',
    createImportExpressions: true,
    plugins: extname(path) === '.tsx' ? ['typescript', 'jsx'] : ['typescript'],
  });
  for (const node of program.body) {
    if (node.type === 'ImportDeclaration') {
      add(node.source.value, 'import', node.specifiers.map((binding) => binding.local.name));
    } else if (node.type === 'ExportNamedDeclaration' && node.source) {
      add(node.source.value, 'export', node.specifiers.map(({ exported }) =>
        exported.type === 'Identifier' ? exported.name : exported.value));
    } else if (node.type === 'ExportAllDeclaration') {
      add(node.source.value, 'export');
    }
    visit(node);
  }
  return result;
}

const facades = new Set(['pipeline/index.ts', 'pipeline/types.ts']);
const isFacade = (target: string): boolean => facades.has(target) || target === 'pipeline' || target === 'pipeline/index' || target === 'pipeline/types';
const isStage = (target: string): boolean => target === 'pipeline/stages' || target.startsWith('pipeline/stages/');

describe('capability import boundaries', () => {
  it('keeps SQLite connections and the statement capability inside the run ledger', async () => {
    const violations: string[] = [];
    for (const path of await sourceFiles(src)) {
      const source = relative(src, path);
      if (source === 'workspace/run-ledger.ts' || source.startsWith('workspace/ledger/')) continue;
      for (const ref of references(path, await readFile(path, 'utf8'))) {
        const opensLedger = ref.target === 'workspace/ledger/schema.ts'
          && (ref.names.length === 0 || !ref.names.every(name =>
            name === 'UnsupportedLedgerSchemaError' || name === 'UninitializedLedgerSchemaError' || name === 'RUN_LEDGER_SCHEMA_VERSION'));
        if (ref.target === 'node:sqlite' || ref.target === 'workspace/ledger/sql.ts' || opensLedger) {
          violations.push(`${source}: ${ref.target}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('recognizes type imports, re-exports, dynamic imports, and import assignments without treating comments as imports', () => {
    const refs = references(join(src, 'workspace', 'probe.ts'), [
      '// import "../pipeline/stages/ignored.js";',
      'type T = import("../pipeline/types.js").T;',
      'export type { U } from "../pipeline/index.js";',
      'const stage = import("../pipeline/stages/stage3", {});',
      'import V = require("../pipeline");',
    ].join('\n'));
    expect(refs.map(({ kind, target }) => [kind, target])).toEqual([
      ['import', 'pipeline/types.ts'],
      ['export', 'pipeline/index.ts'],
      ['import', 'pipeline/stages/stage3'],
      ['import', 'pipeline'],
    ]);
  });
  it('keeps runtime, stages, units and convergence off the public pipeline facades', async () => {
    const files = await sourceFiles(join(src, 'pipeline'));
    const violations: string[] = [];
    for (const path of files) {
      const source = relative(src, path);
      const text = await readFile(path, 'utf8');
      if (/\bPick\s*<\s*PipelineContext\s*,/.test(text)) violations.push(`${source}: Pick<PipelineContext>`);
      for (const ref of references(path, text)) {
        if (facades.has(source) ? ref.kind !== 'export' : isFacade(ref.target)) {
          violations.push(`${source}: ${ref.target}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('preserves public pipeline exports while internal consumers import owners', async () => {
    const pipeline = await import('../../src/pipeline/index.js');
    const compatibility = await import('../../src/pipeline/types.js');
    const diagnostics = await import('../../src/verification/workspace/diagnostics.js');
    const gates = await import('../../src/verification/workspace/gates.js');
    const paths = await import('../../src/workspace/paths.js');
    const runtime = await import('../../src/pipeline/runtime/context.js');
    expect(pipeline).toMatchObject({
      boundLine: diagnostics.boundLine, deriveGenericFamilyStem: diagnostics.deriveGenericFamilyStem,
      extractGateRawStreams: diagnostics.extractGateRawStreams, extractStage4FailureItems: diagnostics.extractStage4FailureItems,
      formatFullStage4Diagnostics: diagnostics.formatFullStage4Diagnostics, isPureTimeoutOracleFailure: diagnostics.isPureTimeoutOracleFailure,
      normalizeStage4DiagnosticText: diagnostics.normalizeStage4DiagnosticText, buildStage4DeterministicGateSteps: gates.buildStage4DeterministicGateSteps,
      normalizeRepoRelativePath: paths.normalizeRepoRelativePath, matchPathToCompilationUnit: paths.matchPathToCompilationUnit,
      runWarmDeterministicGates: gates.runWarmDeterministicGates,
    });
    expect(compatibility).toMatchObject({
      authoredDeltaFromDiffs: paths.authoredDeltaFromDiffs, auditorOutputToGateResult: diagnostics.auditorOutputToGateResult,
      launchStageAgent: runtime.launchStageAgent, runWithSpan: runtime.runWithSpan,
    });
    expectTypeOf<GateRawStream>().toEqualTypeOf<VerificationGateRawStream>();
    expectTypeOf<Stage4FailureItem>().toEqualTypeOf<VerificationStage4FailureItem>();
  });

  it('keeps shared verification and workspace independent of stages and pipeline facades', async () => {
    const files = (await Promise.all(['verification', 'workspace'].map((dir) => sourceFiles(join(src, dir))))).flat();
    const violations: string[] = [];
    for (const path of files) {
      const source = relative(src, path);
      for (const ref of references(path, await readFile(path, 'utf8'))) {
        if (isStage(ref.target) || isFacade(ref.target)) {
          violations.push(`${source}: ${ref.target}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('lets stages use capabilities directly without re-exporting diagnostics through Stage 4 waves', async () => {
    const stage4 = join(src, 'pipeline/stages/stage4');
    const stage3 = join(src, 'pipeline/stages/stage3');
    const stage5 = join(src, 'pipeline/stages/stage5');
    const read = async (path: string): Promise<ModuleReference[]> => references(path, await readFile(path, 'utf8'));
    const stage4Refs = await read(join(stage4, 'index.ts'));
    const waveRefs = await read(join(stage4, 'waves.ts'));
    const diagnostics = 'verification/workspace/diagnostics.ts';
    expect(stage4Refs).toContainEqual(expect.objectContaining({ kind: 'import', target: diagnostics, names: expect.arrayContaining(['extractStage4FailureItems', 'formatFullStage4Diagnostics']) }));
    expect(waveRefs).toContainEqual(expect.objectContaining({ kind: 'import', target: diagnostics, names: expect.arrayContaining(['boundLine', 'extractStage4FailureItems']) }));
    expect(waveRefs.filter((ref) => ref.kind === 'export' && (ref.target === diagnostics || ref.target === 'workspace/paths.ts' || ref.target === 'verification/workspace/gates.ts'))).toEqual([]);
    for (const path of [join(stage3, 'task.ts'), join(stage3, 'certification.ts'), join(stage5, 'audit.ts')]) {
      expect(await read(path)).toContainEqual(expect.objectContaining({ kind: 'import', target: diagnostics, names: expect.arrayContaining(['auditorOutputToGateResult']) }));
    }
  });

  it('keeps decoupled pipeline helpers free of full PipelineContext god-object coupling', async () => {
    const decoupledHelpers = [
      'pipeline/convergence/helpers.ts',
      'pipeline/convergence/repair-planning.ts',
      'pipeline/convergence/repair-merge.ts',
      'pipeline/convergence/repair-batch.ts',
      'pipeline/convergence/repair-worker.ts',
      'pipeline/units/repair.ts',
      'pipeline/units/api-evolution.ts',
      'pipeline/stages/stage3/shared.ts',
      'pipeline/stages/stage3/task-wiring.ts',
      'pipeline/stages/stage3/certification-audit.ts',
      'pipeline/stages/stage4/waves.ts',
      'pipeline/stages/stage5/audit.ts',
    ];
    const violations: string[] = [];
    for (const rel of decoupledHelpers) {
      const text = await readFile(join(src, rel), 'utf8');
      if (/\bPipelineContext\b/.test(text)) {
        violations.push(`${rel}: depends on full PipelineContext`);
      }
    }
    expect(violations).toEqual([]);
  });
});
