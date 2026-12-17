import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { GateRawStream, Stage4FailureItem } from '../../src/pipeline/index.js';
import type { GateRawStream as VerificationGateRawStream, Stage4FailureItem as VerificationStage4FailureItem } from '../../src/verification/workspace/diagnostics.js';
import { boundaryViolations, moduleReferences } from '../../scripts/check-import-boundaries.js';

const src = resolve(import.meta.dirname, '../../src');

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith('.ts') ? [path] : [];
  }));
  return files.flat().sort();
}

describe('capability import boundaries', () => {
  it('keeps runtime, stages, units and convergence off the public pipeline facades', async () => {
    const files = await sourceFiles(join(src, 'pipeline'));
    const violations: string[] = [];
    for (const path of files) {
      violations.push(...boundaryViolations(path, await readFile(path, 'utf8')));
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
      violations.push(...boundaryViolations(path, await readFile(path, 'utf8')));
    }
    expect(violations).toEqual([]);
  });

  it('lets stages use capabilities directly without re-exporting diagnostics through Stage 4 waves', async () => {
    const stage4 = join(src, 'pipeline/stages/stage4');
    const stage3 = join(src, 'pipeline/stages/stage3');
    const stage5 = join(src, 'pipeline/stages/stage5');
    const read = async (path: string) => moduleReferences(path, await readFile(path, 'utf8'));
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

  it('catches type-only imports, re-exports, and literal dynamic imports to facades', () => {
    const path = join(src, 'pipeline/runtime/boundary-fixture.ts');
    const source = [
      "import type { PipelineContext } from '../index.js';",
      "export type { PipelineContext } from '../types.js';",
      "type Context = import('../index.js').PipelineContext;",
      "const facade = import('../index.js');",
    ].join('\n');

    expect(boundaryViolations(path, source)).toEqual([
      'pipeline/runtime/boundary-fixture.ts: pipeline/index.ts',
      'pipeline/runtime/boundary-fixture.ts: pipeline/types.ts',
      'pipeline/runtime/boundary-fixture.ts: pipeline/index.ts',
      'pipeline/runtime/boundary-fixture.ts: pipeline/index.ts',
    ]);
  });

  it('resolves directory barrels and .js specifiers to their TypeScript source', () => {
    const path = join(src, 'pipeline/runtime/boundary-fixture.ts');
    const refs = moduleReferences(path, "import type { PipelineContext } from '../';");
    expect(refs).toContainEqual(expect.objectContaining({ target: 'pipeline/index.ts', kind: 'import' }));
  });
});
