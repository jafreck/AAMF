import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { defineFlow, step } from '@cadre-dev/framework/flow';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import { parseMigrationSpec } from '../../../src/spec/index.js';

const capture = vi.hoisted(() => ({ progressOptions: vi.fn() }));
vi.mock('../../../src/observability/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/observability/index.js')>();
  return {
    ...actual,
    ProgressReporter: class extends actual.ProgressReporter {
      constructor(options: ConstructorParameters<typeof actual.ProgressReporter>[0]) {
        capture.progressOptions(options);
        super(options);
      }
    },
  };
});

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('runtime progress options', () => {
  it('passes configured wide-unit thresholds alongside existing reporter options', async () => {
    const root = join(process.cwd(), '.audit-state-tests', `progress-options-${process.pid}`);
    dirs.push(root);
    const source = join(root, 'source');
    const target = join(root, 'target');
    const state = join(root, 'state');
    await mkdir(source, { recursive: true });
    await mkdir(target, { recursive: true });
    const wideUnit = { minParallelWidth: 5, minEstimatedLines: 4500 };
    const spec = parseMigrationSpec({
      projectName: 'progress-options',
      source: { path: source, language: 'c' },
      target: { outputPath: target, language: 'rust' },
      pipeline: { stateDir: state, confinement: { enabled: false }, wideUnit },
      agents: { runtime: 'replay', concurrency: 4 },
      verification: { maxConvergenceRounds: 7 },
    });
    const runtime = new AamfRuntime(spec, {
      runId: 'progress-options',
      enableTargetIndex: false,
      recipe: {
        id: 'progress-options', description: 'capture progress options',
        buildFlow: () => defineFlow<PipelineContext>('progress-options', [step<PipelineContext>({ id: 'noop', run: async () => undefined })]),
      },
    });

    await runtime.run();

    expect(capture.progressOptions).toHaveBeenCalledWith({
      projectName: 'progress-options',
      runId: 'progress-options',
      maxWorkers: 4,
      maxConvergenceRounds: 7,
      wideUnit,
    });
  });
});
