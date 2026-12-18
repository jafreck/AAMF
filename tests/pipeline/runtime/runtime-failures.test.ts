import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { replaySourcePolicyCommand } from '../../helpers/source-policy.js';
import type { BackendCommandRequest, BackendCommandSpec } from '../../../src/agents/index.js';
import { parseMigrationSpec, type SandboxExecRequest, type SandboxExecResult, type SandboxExecutor } from '../../../src/spec/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { SandboxService } from '../../../src/workspace/index.js';
import { createKeyedFakeWorkspace } from '../../helpers/fake-git-workspace.js';
import { createTestResources, writeWorkspaceFile as writeTargetFile } from '../../helpers/test-resources.js';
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
      pipeline: { stateDir, confinement: { enabled: false } },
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
      pipeline: { stateDir: stateDir2, confinement: { enabled: false } },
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

  it('enables TargetIndexService by default for non-replay runtimes, registers loopback port on SandboxService, and degrades gracefully on start error', async () => {
    const root = await makeTempDir('target-index-default', 'disk');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int a(int x) { return x; }\n');

    class SpySandboxService extends SandboxService {
      readonly delegate: SandboxExecutor;
      constructor(delegate: SandboxExecutor) {
        super({
          confinementEnabled: false,
          protectedRoots: {
            operatorRoot: targetDir,
            gitDir: join(targetDir, '.git'),
            stateDir,
            sourceRoot: sourceDir,
          },
          scratchBaseDir: join(stateDir, 'sandbox-scratch'),
        });
        this.delegate = delegate;
      }
      override exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
        return this.delegate.exec(req);
      }
    }

    const makeRuntimeSpec = (runtime: 'copilot' | 'replay', subStateDir: string, outputPath: string) =>
      parseMigrationSpec({
        projectName: 'tidx-default',
        policy: { sourcePolicyCommand: replaySourcePolicyCommand },
        source: { path: sourceDir, language: 'c' },
        target: { outputPath, language: 'rust', commands: {} },
        agents: { runtime, concurrency: 1 },
        pipeline: { stateDir: subStateDir, confinement: { enabled: false } },
        verification: { auditMode: 'risk-gated', sampleRate: 0 },
      });

    const makeAgentDelegate = (): SandboxExecutor =>
      createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '1 unit',
              outputFiles: [],
              units: [{ id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          await writeTargetFile(req.cwd, 'crates/u1/src/a.rs', 'pub fn a(x: i32) -> i32 { x }\n#[test] fn t() { assert_eq!(a(1), 1); }\n');
          return {
            json: {
              status: 'completed',
              taskId: req.taskId ?? 'u1-t01',
              summary: 'done',
              outputFiles: ['crates/u1/src/a.rs'],
            },
          };
        }
        if (req.role === 'auditor') {
          return {
            json: {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/u1/src/a.rs'], checkedSymbols: ['a'] },
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      });

    // 1. Non-replay runtime ('copilot') enables TargetIndexService by default, registers loopback port, and closes cleanly
    let serverStarts = 0;
    let serverStops = 0;
    const seenMcpTargetUrls: Array<string | undefined> = [];
    class McpCapturingAdapter extends MockAdapter {
      override buildCommand(req: BackendCommandRequest): BackendCommandSpec {
        if (req.role === 'implementer') {
          seenMcpTargetUrls.push(req.mcpServers?.['aamf-kb-target']?.url);
        }
        return super.buildCommand(req);
      }
    }

    const spySandbox = new SpySandboxService(makeAgentDelegate());
    const addPortSpy = vi.spyOn(spySandbox, 'addAllowedLoopbackPort');
    const rtCopilot = new AamfRuntime(makeRuntimeSpec('copilot', stateDir, targetDir), {
      runId: 'run-tidx-copilot',
      sandbox: spySandbox,
      backend: new McpCapturingAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/a.c', symbol: 'a' }]),
      targetIndexOptions: {
        builderFactory: async (stagingPath) => ({
          async build() {
            await writeFile(stagingPath, 'db', 'utf-8');
          },
          async update() {
            await writeFile(stagingPath, 'db-updated', 'utf-8');
          },
        }),
        serverFactory: () => ({
          url: 'http://127.0.0.1:41234/mcp',
          async start() {
            serverStarts += 1;
          },
          async stop() {
            serverStops += 1;
          },
        }),
      },
    });

    const copilotRes = await rtCopilot.run({ until: 'unit:u1' });
    expect(copilotRes.status).toBe('stopped');
    expect(serverStarts).toBeGreaterThanOrEqual(1);
    expect(serverStops).toBeGreaterThanOrEqual(1);
    expect(addPortSpy).toHaveBeenCalledWith(41234);
    expect(seenMcpTargetUrls).toContain('http://127.0.0.1:41234/mcp');

    // 2. When targetIndex.start() throws, Stage 3 logs a warning and still succeeds
    const stateDir2 = join(root, 'state-fail-start');
    const rtWarn = new AamfRuntime(makeRuntimeSpec('copilot', stateDir2, join(root, 'target-fail-start')), {
      runId: 'run-tidx-warn',
      sandbox: makeAgentDelegate(),
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/a.c', symbol: 'a' }]),
      targetIndexOptions: {
        builderFactory: async () => ({
          async build() {
            throw new Error('simulated port bind failure');
          },
          async update() {},
        }),
      },
    });
    const warnRes = await rtWarn.run({ until: 'unit:u1' });
    expect(warnRes.status).toBe('stopped');

    // 3. Replay runtime keeps TargetIndexService disabled by default unless explicitly opted in
    let replayServerStarts = 0;
    const stateDir3 = join(root, 'state-replay-default');
    const rtReplay = new AamfRuntime(makeRuntimeSpec('replay', stateDir3, join(root, 'target-replay')), {
      runId: 'run-tidx-replay',
      sandbox: makeAgentDelegate(),
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/a.c', symbol: 'a' }]),
      targetIndexOptions: {
        serverFactory: () => ({
          url: 'http://127.0.0.1:41235/mcp',
          async start() {
            replayServerStarts += 1;
          },
          async stop() {},
        }),
      },
    });
    const replayRes = await rtReplay.run({ until: 'unit:u1' });
    expect(replayRes.status).toBe('stopped');
    expect(replayServerStarts).toBe(0);
  });
});
