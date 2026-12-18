import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { parseMigrationSpec, type CompilationUnitSpec, type SandboxExecutor } from '../../../src/spec/index.js';
import { createKeyedFakeWorkspace } from '../../helpers/fake-git-workspace.js';
import { createTestResources, writeWorkspaceFile as writeTargetFile } from '../../helpers/test-resources.js';
import { createMockSandbox, MockBackendAdapter } from '../../helpers/shard-audit-fixtures.js';
import { waveSourceIndex } from '../../helpers/stage4-waves-harness.js';

const resources = createTestResources();
const fakeWs = createKeyedFakeWorkspace();
const makeTempDir = (label: string) =>
  resources.directory('memory', `stage4-audit-${label}`);
afterAll(async () => {
  fakeWs.clear();
  await resources.cleanup();
});

describe.concurrent('Stage 4 partial shard convergence', () => {

  it('continues Stage 4 convergence on partial shard invocation failure when healthy shards produce actionable findings, stripping audit-error from resolvers and re-running the failed shard next round', async () => {
    const root = await makeTempDir('partial-shard-failure-recovery');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/leaf_a.c'), 'int leaf_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/leaf_b.c'), 'int leaf_b(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/engine.c'), 'int engine_run(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/api.c'), 'int public_entry(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-partial-shard-recovery',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { verifyCommand: 'verify-oracle' },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxConvergenceRounds: 4,
        stage4ParallelWidth: 2,
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['src/leaf_a.c'], dependsOn: [] },
      { id: 'leaf-b', name: 'Leaf B', targetPath: 'crates/leaf-b', sourceFiles: ['src/leaf_b.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: ['leaf-a', 'leaf-b'] },
      { id: 'public-api', name: 'Public API', targetPath: 'crates/public-api', sourceFiles: ['src/api.c'], dependsOn: ['engine'], isPublicBoundary: true },
    ];

    let engineAuditLaunches = 0;
    let apiAuditLaunches = 0;
    const resolverPrompts: string[] = [];

    const baseSandbox = createMockSandbox(
      async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'Arch',
              outputFiles: [],
              units,
              patterns: '# Patterns',
              boundaryContracts: [],
            },
          };
        }
        if (req.role === 'implementer') {
          const unitId = req.unitId ?? 'leaf-a';
          const targetFile = `crates/${unitId}/src/impl_${unitId.replaceAll('-', '_')}.rs`;
          await writeTargetFile(req.cwd, targetFile, `pub fn run_${unitId.replaceAll('-', '_')}() -> i32 { 1 }\n`);
          return {
            json: {
              status: 'completed',
              summary: `Impl ${unitId}`,
              taskId: req.taskId!,
            },
          };
        }
        if (req.role === 'auditor') {
          if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
            return {
              json: {
                status: 'completed',
                summary: 'stage3 ok',
                outputFiles: [],
                coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['run'] },
                findings: [],
              },
            };
          }
          if (req.prompt.includes('Open Blocking Findings Requiring Verdict')) {
            return {
              json: {
                status: 'completed',
                summary: 'confirmed api export fixed',
                outputFiles: [],
                coverage: { checkedFiles: ['crates/public-api/src/impl_public_api.rs'], checkedSymbols: ['run_public_api'] },
                findings: [],
                verdicts: [
                  {
                    findingId: 'missing-export:api',
                    status: 'confirmed-fixed',
                    evidence: 'Confirmed API_EXPORT_FIXED in crates/public-api/src/impl_public_api.rs',
                  },
                ],
              },
            };
          }
          if (req.prompt.includes('public-boundary:public-api')) {
            apiAuditLaunches += 1;
            const content = await readFile(join(req.cwd, 'crates/public-api/src/impl_public_api.rs'), 'utf-8').catch(() => '');
            if (!content.includes('API_EXPORT_FIXED')) {
              return {
                json: {
                  status: 'completed',
                  summary: 'missing export in public-api',
                  outputFiles: [],
                  coverage: { checkedFiles: ['crates/public-api/src/impl_public_api.rs', 'crates/public-api/src/lib.rs'], checkedSymbols: ['run_public_api'] },
                  findings: [
                    {
                      id: 'missing-export:api',
                      severity: 'critical',
                      category: 'missing-export',
                      filePath: 'crates/public-api/src/impl_public_api.rs',
                      repairPaths: ['crates/public-api/src/impl_public_api.rs'],
                      line: 1,
                      message: 'Missing C export public_entry',
                    },
                  ],
                },
              };
            }
          }
          return {
            json: {
              status: 'completed', summary: 'shard clean', outputFiles: [],
              coverage: {
                checkedFiles: req.unitId
                  ? [`crates/${req.unitId}/src/impl_${req.unitId.replace('-', '_')}.rs`, `crates/${req.unitId}/src/lib.rs`]
                  : ['Cargo.toml'],
                checkedSymbols: [],
              },
              findings: [],
            },
          };
        }
        if (req.role === 'resolver') {
          resolverPrompts.push(req.prompt);
          await writeTargetFile(req.cwd, 'crates/public-api/src/impl_public_api.rs', '// API_EXPORT_FIXED\npub fn run_public_api() -> i32 { 42 }\n');
          return {
            json: {
              status: 'completed',
              summary: 'Added missing public_entry export',
              resolvedFindingIds: ['missing-export:api'],
              unresolvedFindingIds: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok' } };
      },
      async (req) => {
        if (req.command === 'verify-oracle') {
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      },
    );

    // Fail `integrator:engine` shard persistently during Round 1 (initial + shard retry = 2 launches),
    // then let it succeed on Round 2 so we prove both partial-wave progress AND fail-closed re-audit.
    const sandbox: SandboxExecutor = {
      confined: true,
      async exec(req) {
        if (
          req.profile === 'online-agent'
          && req.command === 'mock-agent'
          && req.args?.[0] === 'auditor'
          && (req.stdin ?? '').includes('integrator:engine')
        ) {
          engineAuditLaunches += 1;
          if (engineAuditLaunches <= 2) {
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'transient engine shard crash',
              durationMs: 1,
              timedOut: false,
            };
          }
        }
        return baseSandbox.exec(req);
      },
    };

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-partial-shard-recovery',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: waveSourceIndex([
        { path: 'src/leaf_a.c', symbolName: 'leaf_a' },
        { path: 'src/leaf_b.c', symbolName: 'leaf_b' },
        { path: 'src/engine.c', symbolName: 'engine_run' },
        { path: 'src/api.c', symbolName: 'public_entry' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(resolverPrompts).toHaveLength(1);
    // Resolver received the real healthy-shard finding and NEVER the synthetic audit-error crash
    expect(resolverPrompts[0]).toContain('Missing C export public_entry');
    expect(resolverPrompts[0]).not.toContain('transient engine shard crash');
    expect(resolverPrompts[0]).not.toContain('audit-error');
    // Engine shard failed twice in Round 1 and re-ran cleanly in Round 2 (fail-closed)
    expect(engineAuditLaunches).toBe(3);
    expect(apiAuditLaunches).toBe(2);
  });
});
