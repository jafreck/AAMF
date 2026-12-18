import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { createKeyedFakeWorkspace } from '../../helpers/fake-git-workspace.js';
import { createTestResources } from '../../helpers/test-resources.js';
import { MockAdapter, createFakeSourceIndex, createMockSandbox } from '../../helpers/runtime-regression-fixtures.js';

const resources = createTestResources();
const fakeWs = createKeyedFakeWorkspace();
const makeTempDir = (label: string, storage: 'memory' | 'disk' = 'memory') =>
  resources.directory(storage, `edge-cases-${label}`);
afterAll(async () => {
  fakeWs.clear();
  await resources.cleanup();
});

describe('Runtime setup and stage failures', () => {
  it('supports dryRun, inspect() missing-ledger error, Stage 1 exhaustion, and Stage 2 build failure', async () => {
    const root = await makeTempDir('stage12-errors');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int a(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'edge-s12',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir },
    });

    const rtDry = new AamfRuntime(spec, { runId: 'run-dry' });
    await expect(rtDry.inspect('overview')).rejects.toThrow(/No AAMF run ledger/);
    const dryRes = await rtDry.run({ dryRun: true });
    expect(dryRes.status).toBe('dry-run');
    expect(dryRes.preflight).toBeDefined();

    // Stage 1: architect fails every repair round -> throws
    const rtArchFail = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-arch-fail',
      sandbox: createMockSandbox(async () => ({ fail: 'architect crashed' })),
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/a.c', symbol: 'a' }]),
    });
    await expect(rtArchFail.run()).rejects.toThrow(/Stage 1 architect failed/);

    // Stage 2: skeleton build failure -> throws
    const stateDir2 = join(root, 'state2');
    const spec2 = parseMigrationSpec({
      projectName: 'edge-s2-fail',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: join(root, 'target2'),
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir: stateDir2 },
    });
    const rtS2Fail = new AamfRuntime(spec2, {
      ...fakeWs.runtimeOptions,
      runId: 'run-s2-fail',
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: 'ok',
                outputFiles: [],
                units: [{ id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] }],
                patterns: '# P',
                boundaryContracts: [],
                risks: [],
              },
            };
          }
          return { json: { status: 'completed', summary: 'ok' } };
        },
        async (req) => {
          if (req.command === 'mock-build') {
            return { exitCode: 1, stdout: '', stderr: 'rustc error: skeleton compile failed', durationMs: 1, timedOut: false };
          }
          return undefined;
        },
      ),
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/a.c', symbol: 'a' }]),
    });
    await expect(rtS2Fail.run()).rejects.toThrow(/Stage 2 scaffold build verification failed/);
  });
});
