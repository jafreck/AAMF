import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { GateRawStream, Stage4FailureItem } from '../../src/pipeline/index.js';
import type { GateRawStream as VerificationGateRawStream } from '../../src/verification/diagnostic-pack.js';
import type { Stage4FailureItem as VerificationStage4FailureItem } from '../../src/verification/workspace/diagnostics.js';

const src = resolve(import.meta.dirname, '../../src');

interface ModuleReference {
  readonly target: string;
  readonly names: readonly string[];
  readonly kind: 'import' | 'export';
}

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith('.ts') ? [path] : [];
  }));
  return files.flat().sort();
}

function references(path: string, text: string): ModuleReference[] {
  const result: ModuleReference[] = [];
  const add = (specifier: string, kind: ModuleReference['kind'], clause?: string): void => {
    const target = specifier.startsWith('.')
      ? posix.normalize(relative(src, resolve(dirname(path), specifier)).replaceAll('\\', '/')).replace(/\.js$/, '.ts')
      : specifier;
    const names: string[] = [];
    const bindings = clause?.match(/\{([^}]+)\}/)?.[1];
    if (bindings) {
      names.push(...bindings.split(',').map((binding) => binding.trim().replace(/^type\s+/, '').split(/\s+as\s+/).at(-1)!).filter(Boolean));
    }
    result.push({ target, names, kind });
  };
  const declarations = /^\s*(import|export)\s+(?:type\s+)?(?:([^;]*?)\s+from\s+)?(['"])([^'"]+)\3/gm;
  for (const match of text.matchAll(declarations)) add(match[4]!, match[1] === 'export' ? 'export' : 'import', match[2]);
  const expressions = /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g;
  for (const match of text.matchAll(expressions)) add(match[2]!, 'import');
  return result;
}

const facades = new Set(['pipeline/index.ts', 'pipeline/types.ts']);
const isFacade = (target: string): boolean => facades.has(target) || target === 'pipeline' || target === 'pipeline/index' || target === 'pipeline/types';
const isStage = (target: string): boolean => target === 'pipeline/stages' || target.startsWith('pipeline/stages/');

describe('capability import boundaries', () => {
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
    const diagnosticPack = await import('../../src/verification/diagnostic-pack.js');
    const gates = await import('../../src/verification/workspace/gates.js');
    const paths = await import('../../src/workspace/paths.js');
    const runtime = await import('../../src/pipeline/runtime/context.js');
    expect(pipeline).toMatchObject({
      boundLine: diagnostics.boundLine, deriveGenericFamilyStem: diagnostics.deriveGenericFamilyStem,
      extractGateRawStreams: diagnosticPack.extractGateRawStreams, extractStage4FailureItems: diagnostics.extractStage4FailureItems,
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
