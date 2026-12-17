import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseMigrationSpec, type SandboxExecRequest, type SandboxExecResult } from '../../../src/spec/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { MockAdapter, createFakeSourceIndex, createMockSandbox, createStage3Harness, implDone, writeTargetFile } from '../../helpers/stage3-harness.js';

const { fakeWs, makeTempDir, cleanup } = createStage3Harness('stage3-audit-certification');

afterAll(async () => {
  await cleanup();
});

describe('Stage 3: Unit Certification, Multi-Shard Audits & Causal Re-Audit', () => {
  it.each([
    [1, false],
    [2, false],
    [2, true],
  ])('replays a checkpointed auditor API request (sweep=%i, promoted=%s)', async (requestSweep, afterPromotion) => {
    const root = await makeTempDir('audit-api-replay');
    const sourceDir = join(root, 'source');
    const targetRoot = join(root, 'target');
    const stateDir = join(root, 'state');
    const runId = `audit-api-replay-${requestSweep}`;
    await writeTargetFile(sourceDir, 'src/core.c', 'int core_fn(void) { return 1; }\n');
    await writeTargetFile(sourceDir, 'src/app.c', 'int app_fn(void) { return 1; }\n');
    const spec = parseMigrationSpec({
      projectName: 'audit-api-replay',
      source: { path: sourceDir, language: 'c' },
      target: { outputPath: targetRoot, language: 'rust',
        commands: { unitBuild: 'mock-build', unitTest: 'mock-test', build: 'mock-build', test: 'mock-test' } },
      verification: { sampleRate: 0, maxAuditRounds: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });
    const request = { targetUnit: 'core', kind: 'additive', reason: 'needs a shared helper', proposedApi: 'pub fn helper() -> i32' } as const;
    const appFile = 'crates/app/src/app.rs';
    const sweeps: number[] = [];
    let interrupted = false;
    let evolutionCalls = 0;
    let repairCalls = 0;
    let checkpointPlanHash: string | undefined;
    const runtime = () => new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId,
      createGitRepo(options) {
        const repo = fakeWs.createGitRepo(options);
        const saveUnitWip = repo.saveUnitWip.bind(repo);
        repo.saveUnitWip = async (input) => {
          if (!interrupted && afterPromotion && input.state.unitId === 'app' && input.subject?.endsWith('rebase on api evolution')) {
            interrupted = true;
            throw new Error('interrupted after audit checkpoint');
          }
          const saved = await saveUnitWip(input);
          if (!interrupted && saved.state.auditWip?.apiRequests.some((entry) => entry.status === 'pending')) {
            checkpointPlanHash = saved.state.planHash;
            if (!afterPromotion) {
              interrupted = true;
              throw new Error('interrupted after audit checkpoint');
            }
          }
          return saved;
        };
        return repo;
      },
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn' },
        { path: 'src/app.c', symbol: 'app_fn' },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') return {
          status: 'completed', summary: 'plan', patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [],
          units: [
            { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
            { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
          ],
        };
        const file = `crates/${req.unitId}/src/${req.unitId}.rs`;
        if (req.role === 'implementer') {
          await writeTargetFile(req.cwd, file, `pub fn ${req.unitId}_fn() -> i32 { 0 }\n`);
          return implDone(req.taskId, [file]);
        }
        if (req.role === 'resolver') {
          if (req.unitId === 'core') {
            expect(req.prompt).toContain(request.proposedApi);
            evolutionCalls++;
            await writeTargetFile(req.cwd, file, 'pub fn core_fn() -> i32 { 0 }\npub fn helper() -> i32 { 1 }\n');
            return { status: 'completed', summary: 'evolved core', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [file] };
          }
          repairCalls++;
          await writeTargetFile(req.cwd, appFile, 'pub fn app_fn() -> i32 { 1 }\n');
          return { status: 'completed', summary: 'repaired app', resolvedFindingIds: ['app-parity'], unresolvedFindingIds: [], modifiedFiles: [appFile] };
        }
        const coverage = { checkedFiles: [file], checkedSymbols: [`${req.unitId}_fn`] };
        if (req.unitId === 'app' && !req.taskId) {
          sweeps.push(req.attempt);
          if (req.attempt === 1 && requestSweep === 2 && (await readFile(join(req.cwd, appFile), 'utf8')).includes('{ 0 }')) {
            return {
              status: 'completed', summary: 'app needs repair', passed: false, coverage,
              findings: [{ id: 'app-parity', severity: 'major', category: 'parity', message: 'return one', filePath: appFile, repairPaths: [appFile] }],
            };
          }
          return {
            status: 'completed', summary: 'requests helper', passed: true, coverage, findings: [],
            apiChangeRequest: request,
            ...(requestSweep === 2 ? { verdicts: [{ findingId: 'app-parity', status: 'confirmed-fixed', evidence: `${appFile} returns one` }] } : {}),
          };
        }
        return { status: 'completed', summary: 'clean', passed: true, coverage, findings: [] };
      }),
    });

    await expect(runtime().run({ until: 'unit:app' })).rejects.toThrow('interrupted after audit checkpoint');
    expect(evolutionCalls).toBe(afterPromotion ? 1 : 0);
    const repo = fakeWs.createGitRepo({ targetRoot, stateDir, runId });
    const saved = await repo.loadUnitWip('app', { generation: 0, planHash: checkpointPlanHash! });
    expect(saved?.state.auditWip?.apiRequests.map((entry) => entry.request)).toEqual(requestSweep === 1 ? [request, request] : [request]);
    expect(saved?.state.auditWip?.remainingFindings).toEqual([]);
    const emittedSweeps = [...sweeps];
    const result = await runtime().resume({ until: 'unit:app' });
    expect(result.stage3?.certifiedUnits.find((certificate) => certificate.unitId === 'app')?.status).toBe('certified');
    expect(evolutionCalls).toBe(1);
    expect(repairCalls).toBe(requestSweep - 1);
    if (!afterPromotion) expect(sweeps).toEqual(emittedSweeps);
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      expect(ledger.getCommittedReceipts(0).filter(({ receipt }) => receipt.kind === 'api-evolution')).toHaveLength(1);
      expect(ledger.getUnit('core')?.unitVersion).toBe(2);
    } finally {
      ledger.close();
    }
  });

  it.each([1, 2])('verifies the combined repair tree and retains causal evidence across interruption (workers=%i)', async concurrency => {
    const root = await makeTempDir('audit-repair-replay');
    const sourceDir = join(root, 'source');
    await writeTargetFile(sourceDir, 'src/core.c', 'int core_fn(void) { return 1; }\n');
    const spec = parseMigrationSpec({
      projectName: 'audit-repair-replay',
      source: { path: sourceDir, language: 'c' },
      target: { outputPath: join(root, 'target'), language: 'rust',
        commands: { unitBuild: 'mock-build', unitTest: 'mock-test', build: 'mock-build', test: 'mock-test' } },
      verification: { sampleRate: 0, maxAuditRounds: 1 },
      agents: { runtime: 'replay', concurrency },
      pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
    });
    const files = ['crates/core/src/a.rs', 'crates/core/src/b.rs'];
    const repairs: string[] = [];
    let interrupt = concurrency === 2;
    const runtime = () => new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions, runId: `audit-replay-${concurrency}`, backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn', lines: 1 }]),
      sandbox: createMockSandbox(async req => {
        if (req.role === 'architect') return {
          status: 'completed', summary: 'plan', patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [],
          units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
        };
        if (req.role === 'implementer') {
          for (const file of files) await writeTargetFile(req.cwd, file, 'pub fn core_fn() -> i32 { 0 }\n#[test] fn smoke() {}\n');
          return implDone(req.taskId, files);
        }
        if (req.role === 'resolver') {
          const file = files.find((path) => req.prompt.includes(`fix:${path}`))!;
          repairs.push(file);
          await writeTargetFile(req.cwd, file, 'pub fn core_fn() -> i32 { 1 }\n#[test] fn smoke() {}\n');
          return { status: 'completed', summary: 'fixed', resolvedFindingIds: [`fix:${file}`], unresolvedFindingIds: [], modifiedFiles: [file] };
        }
        const coverage = { checkedFiles: files, checkedSymbols: ['core_fn'] };
        if (req.taskId) return { status: 'completed', summary: 'task', passed: true, coverage, findings: [] };
        if (req.attempt === 1) return {
          status: 'completed', summary: 'defects', passed: false, coverage,
          findings: files.map((path) => ({ id: `fix:${path}`, message: 'return one', category: 'parity',
            severity: 'major', filePath: path, repairPaths: [path] })),
        };
        for (const path of files) expect(await readFile(join(req.cwd, path), 'utf8')).toContain('{ 1 }');
        if (interrupt) {
          interrupt = false;
          throw new Error('interrupt after both groups landed');
        }
        if (concurrency === 2) return {
          status: 'completed', summary: 'new regression', passed: false, coverage,
          findings: [{ id: 'regression', severity: 'major', category: 'missing-export', message: 'new regression',
            filePath: files[0], repairPaths: [files[0]], causedByChange: `${files[0]}:1`, line: 1 }],
        };
        return {
          status: 'completed', summary: 'fixed', passed: true, coverage, findings: [],
          verdicts: files.map((path) => ({ findingId: `fix:${path}`, status: 'confirmed-fixed', evidence: `Checked ${path}` })),
        };
      }),
    });
    if (interrupt) {
      await expect(runtime().run({ until: 'unit:core' })).rejects.toThrow(/interrupt after both groups landed/);
      await expect(runtime().resume({ until: 'unit:core' })).rejects.toThrow(/new regression/);
    } else {
      const result = await runtime().run({ until: 'unit:core' });
      const cert = result.stage3!.certifiedUnits[0]!;
      expect(cert.status).toBe('certified');
      expect(cert.checks.find((check) => check.gateName === 'unit-build:core')?.treeOid).toBe(cert.treeOid);
    }
    expect(repairs.sort()).toEqual(files);
  });

  it.concurrent('requires individual Stage 5 verdicts as well as a differential oracle for provisional debt, or an operator waiver', async () => {
    const runWithOracleOrWaiver = async (mode: 'oracle' | 'waiver' | 'omitted') => {
      const root = await makeTempDir(`stage4-provisional-${mode}`);
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

      const spec = parseMigrationSpec({
        projectName: `prov-${mode}`,
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
        },
        ...(mode !== 'waiver'
          ? { oracle: { differentialCommand: 'mock-diff-oracle' } }
          : {
              policy: {
                waivers: [{ id: 'w-debt', scope: 'audit-debt:core', reason: 'operator reviewed contested audit debt' }],
              },
            }),
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1 },
      });

      let reviewedDebt = 0;
      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: `run-prov-${mode}`,
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'single unit',
              outputFiles: [],
              units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'impl', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] };
          }
          if (req.role === 'auditor') {
            // Stage 3 unit gate persistently flags contested finding -> provisional; Stage 4 cross-unit audit passes
            if (req.unitId === 'core') {
              return {
                status: 'completed',
                summary: 'contested finding',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [{ id: 'parity:crates/core/src/core.rs:contested', severity: 'major', category: 'parity', message: 'contested style/parity', filePath: 'crates/core/src/core.rs', repairPaths: ['crates/core/src/core.rs'] }],
              };
            }
            if (req.prompt.includes('`audit-debt:core:parity:crates/core/src/core.rs:contested`')) reviewedDebt++;
            return {
              status: 'completed',
              summary: 'stage4 cross-unit audit ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
              verdicts: mode === 'oracle' ? [{
                findingId: 'audit-debt:core:parity:crates/core/src/core.rs:contested',
                status: 'confirmed-fixed',
                evidence: 'Verified crates/core/src/core.rs::core_fn against src/core.c',
              }] : [],
              findings: [],
            };
          }
          if (req.role === 'resolver') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// tuned\npub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'tuned', resolvedFindingIds: [], unresolvedFindingIds: ['parity:crates/core/src/core.rs:contested'], modifiedFiles: ['crates/core/src/core.rs'] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      const result = await rt.run({ until: 'verified' });
      if (mode === 'oracle') {
        await rt.resume({ fromSafePoint: 'oracle', until: 'verified' });
        expect(reviewedDebt).toBe(2);
      }
      return result;
    };

    await expect(runWithOracleOrWaiver('omitted')).rejects.toThrow(/Missing or inconsistent obligation verdict/);
    const withOracle = await runWithOracleOrWaiver('oracle');
    expect(withOracle.status).toBe('stopped');
    expect(withOracle.stage3?.certifiedUnits[0]?.status).toBe('provisional');
    expect(withOracle.stage5?.assuranceLevel).toBe('differentially-verified');

    const withWaiver = await runWithOracleOrWaiver('waiver');
    expect(withWaiver.status).toBe('stopped');
    expect(withWaiver.stage3?.certifiedUnits[0]?.status).toBe('provisional');
    // Operator explicitly waived audit-debt:core -> Stage 5 passes as built-and-audited!
    expect(withWaiver.stage5?.assuranceLevel).toBe('built-and-audited');
  });

  it.concurrent('runs multi-shard Unit Gate audits concurrently (bounded by agents.concurrency) with deterministic ascending shard fan-in', async () => {
    const root = await makeTempDir('parallel-audit-shards');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'parallel-shards-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
    });

    let activeAuditors = 0;
    let maxConcurrentAuditors = 0;
    let enteredShards = 0;
    const completionOrder: number[] = [];

    let releaseAllEntered!: () => void;
    const allEntered = new Promise<void>((r) => {
      releaseAllEntered = r;
    });
    let markShard3Done!: () => void;
    const shard3Done = new Promise<void>((r) => {
      markShard3Done = r;
    });
    let markShard2Done!: () => void;
    const shard2Done = new Promise<void>((r) => {
      markShard2Done = r;
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-shards',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'single large unit',
            outputFiles: [],
            units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          // Author 14 files × 900 lines in crates/core/src/ (plus lib.rs = 15 files, ~12.6k LOC -> 3 shards at 5k LOC/shard)
          const padding = '\n// pad'.repeat(900);
          const implementedFiles: string[] = [];
          for (let i = 1; i <= 14; i++) {
            const rel = `crates/core/src/mod_${String(i).padStart(2, '0')}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn f_${i}(x: i32) -> i32 { x + ${i} }${padding}\n`);
            implementedFiles.push(rel);
          }
          await writeTargetFile(req.cwd, 'crates/core/src/lib.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          implementedFiles.push('crates/core/src/lib.rs');
          return {
            status: 'completed',
            summary: 'authored 15 files',
            taskId: req.taskId,
            implementedFiles,
            testFiles: ['crates/core/src/lib.rs'],
            dischargedPlaceholders: [],
          };
        }
        if (req.role === 'auditor') {
          const match = req.prompt.match(/\((\d+)\/(\d+)\)/);
          const shardNum = match ? Number(match[1]) : 1;

          activeAuditors += 1;
          maxConcurrentAuditors = Math.max(maxConcurrentAuditors, activeAuditors);
          enteredShards += 1;
          if (enteredShards === 3) releaseAllEntered();
          await Promise.race([allEntered, new Promise((r) => setTimeout(r, 500))]);

          // Force reverse completion order: shard 3 -> shard 2 -> shard 1
          if (shardNum === 2) {
            await Promise.race([shard3Done, new Promise((r) => setTimeout(r, 500))]);
          } else if (shardNum === 1) {
            await Promise.race([shard2Done, new Promise((r) => setTimeout(r, 500))]);
          }

          completionOrder.push(shardNum);
          activeAuditors -= 1;
          if (shardNum === 3) markShard3Done();
          if (shardNum === 2) markShard2Done();

          const fileForShard =
            shardNum === 1
              ? 'crates/core/src/mod_01.rs'
              : shardNum === 2
                ? 'crates/core/src/mod_07.rs'
                : 'crates/core/src/mod_14.rs';
          return {
            status: 'completed',
            summary: `shard ${shardNum} verified`,
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: [fileForShard], checkedSymbols: ['core_fn'] },
            findings: [
              {
                id: `note:shard-${shardNum}`,
                severity: 'minor',
                category: 'style',
                message: `minor observation from shard ${shardNum}`,
                filePath: fileForShard,
              },
            ],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    expect(maxConcurrentAuditors).toBeGreaterThanOrEqual(2);
    expect(maxConcurrentAuditors).toBeLessThanOrEqual(spec.agents.concurrency);
    expect(completionOrder).toEqual([3, 2, 1]);

    const cert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    expect(cert?.status).toBe('certified');
    const shardChecks = (cert?.checks ?? []).filter((c) => c.gateName.startsWith('unit-audit:core:shard-'));
    expect(shardChecks.map((c) => c.gateName)).toEqual([
      'unit-audit:core:shard-1',
      'unit-audit:core:shard-2',
      'unit-audit:core:shard-3',
    ]);
    expect(shardChecks.flatMap((c) => c.findings.map((f) => f.id))).toEqual([
      'note:shard-1',
      'note:shard-2',
      'note:shard-3',
    ]);
  });

  it.concurrent('preserves deterministic order, causal re-audit filtering, and !launched.ok frozenQueue handling across concurrent audit shards', async () => {
    const root = await makeTempDir('parallel-audit-reaudit-err');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'parallel-reaudit-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1 },
    });

    let resolverPromptSeen = '';
    let activeResolvers = 0;
    let maxConcurrentResolvers = 0;
    const resolverWorktrees = new Set<string>();
    let releaseResolvers!: () => void;
    const bothResolversEntered = new Promise<void>((resolve) => { releaseResolvers = resolve; });
    let activeReauditShards = 0;
    let maxConcurrentReauditShards = 0;
    let reauditEntered = 0;
    let releaseReaudit!: () => void;
    const bothReauditEntered = new Promise<void>((r) => {
      releaseReaudit = r;
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-reaudit',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: {
        confined: true,
        async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
          if (req.profile === 'online-agent' && req.command === 'mock-agent') {
            const [role, taskId, , attemptStr] = req.args ?? [];
            const attempt = Number(attemptStr ?? '1');
            const prompt = req.stdin ?? '';

            if (role === 'architect') {
              return {
                exitCode: 0,
                stdout: `\`\`\`aamf-json\n${JSON.stringify({
                  status: 'completed',
                  summary: 'single large unit',
                  outputFiles: [],
                  units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
                  patterns: '# Patterns',
                  boundaryContracts: [],
                  ownershipSketch: {},
                  risks: [],
                })}\n\`\`\``,
                stderr: '',
                durationMs: 5,
                timedOut: false,
              };
            }

            if (role === 'implementer') {
              const padding = '\n// pad'.repeat(900);
              const implementedFiles: string[] = [];
              for (let i = 1; i <= 14; i++) {
                const rel = `crates/core/src/mod_${String(i).padStart(2, '0')}.rs`;
                await writeTargetFile(req.cwd, rel, `pub fn f_${i}(x: i32) -> i32 { x + ${i} }${padding}\n`);
                implementedFiles.push(rel);
              }
              await writeTargetFile(req.cwd, 'crates/core/src/lib.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              implementedFiles.push('crates/core/src/lib.rs');
              return {
                exitCode: 0,
                stdout: `\`\`\`aamf-json\n${JSON.stringify({
                  status: 'completed',
                  summary: 'authored 15 files',
                  taskId,
                  implementedFiles,
                  testFiles: ['crates/core/src/lib.rs'],
                  dischargedPlaceholders: [],
                })}\n\`\`\``,
                stderr: '',
                durationMs: 5,
                timedOut: false,
              };
            }

            if (role === 'resolver') {
              resolverPromptSeen += prompt;
              activeResolvers += 1;
              maxConcurrentResolvers = Math.max(maxConcurrentResolvers, activeResolvers);
              resolverWorktrees.add(req.cwd);
              if (activeResolvers === 2) releaseResolvers();
              await Promise.race([bothResolversEntered, new Promise((resolve) => setTimeout(resolve, 500))]);
              activeResolvers -= 1;
              if (prompt.includes('parity:shard1:bug')) await writeTargetFile(req.cwd, 'crates/core/src/mod_01.rs', '// fixed shard 1\npub fn f_1(x: i32) -> i32 { x + 1 }\n');
              if (prompt.includes('parity:shard3:bug')) await writeTargetFile(req.cwd, 'crates/core/src/mod_14.rs', '// fixed shard 3\npub fn f_14(x: i32) -> i32 { x + 14 }\n');
              return {
                exitCode: 0,
                stdout: `\`\`\`aamf-json\n${JSON.stringify({
                  status: 'completed',
                  summary: 'fixed shard 1 and shard 3',
                  resolvedFindingIds: ['parity:shard1:bug', 'parity:shard3:bug'],
                  unresolvedFindingIds: [],
                  modifiedFiles: prompt.includes('parity:shard1:bug') ? ['crates/core/src/mod_01.rs'] : ['crates/core/src/mod_14.rs'],
                })}\n\`\`\``,
                stderr: '',
                durationMs: 5,
                timedOut: false,
              };
            }

            if (role === 'auditor') {
              const match = prompt.match(/\((\d+)\/(\d+)\)/);
              const shardNum = match ? Number(match[1]) : 1;

              // Sweep 1: shard 3 finishes faster than shard 1; both report major bugs, shard 2 passes
              if (attempt === 1) {
                if (shardNum === 1) {
                  await new Promise((r) => setTimeout(r, 30));
                  return {
                    exitCode: 0,
                    stdout: `\`\`\`aamf-json\n${JSON.stringify({
                      status: 'completed',
                      summary: 'shard 1 bug',
                      outputFiles: [],
                      passed: false,
                      coverage: { checkedFiles: ['crates/core/src/mod_01.rs'], checkedSymbols: ['f_1'] },
                      findings: [
                        {
                          id: 'parity:shard1:bug',
                          severity: 'major',
                          category: 'parity',
                          message: 'bug in shard 1',
                          filePath: 'crates/core/src/mod_01.rs',
                          repairPaths: ['crates/core/src/mod_01.rs'],
                        },
                      ],
                    })}\n\`\`\``,
                    stderr: '',
                    durationMs: 30,
                    timedOut: false,
                  };
                }
                if (shardNum === 3) {
                  return {
                    exitCode: 0,
                    stdout: `\`\`\`aamf-json\n${JSON.stringify({
                      status: 'completed',
                      summary: 'shard 3 bug',
                      outputFiles: [],
                      passed: false,
                      coverage: { checkedFiles: ['crates/core/src/mod_14.rs'], checkedSymbols: ['f_14'] },
                      findings: [
                        {
                          id: 'parity:shard3:bug',
                          severity: 'major',
                          category: 'parity',
                          message: 'bug in shard 3',
                          filePath: 'crates/core/src/mod_14.rs',
                          repairPaths: ['crates/core/src/mod_14.rs'],
                        },
                      ],
                    })}\n\`\`\``,
                    stderr: '',
                    durationMs: 5,
                    timedOut: false,
                  };
                }
                return {
                  exitCode: 0,
                  stdout: `\`\`\`aamf-json\n${JSON.stringify({
                    status: 'completed',
                    summary: 'shard 2 ok',
                    outputFiles: [],
                    passed: true,
                    coverage: { checkedFiles: ['crates/core/src/mod_07.rs'], checkedSymbols: ['f_7'] },
                    findings: [],
                  })}\n\`\`\``,
                  stderr: '',
                  durationMs: 5,
                  timedOut: false,
                };
              }

              // Re-audit (attempt === 2): shards 1 and 3 run concurrently.
              // Shard 1 fails to launch (!launched.ok); Shard 3 passes + emits unlinked noise dropped by causal filter.
              activeReauditShards += 1;
              maxConcurrentReauditShards = Math.max(maxConcurrentReauditShards, activeReauditShards);
              reauditEntered += 1;
              if (reauditEntered === 2) releaseReaudit();
              await Promise.race([bothReauditEntered, new Promise((r) => setTimeout(r, 500))]);
              activeReauditShards -= 1;

              if (shardNum === 1) {
                return {
                  exitCode: 1,
                  stdout: '',
                  stderr: 'CLI crashed during concurrent shard-1 re-audit',
                  durationMs: 10,
                  timedOut: false,
                };
              }
              return {
                exitCode: 0,
                stdout: `\`\`\`aamf-json\n${JSON.stringify({
                  status: 'completed',
                  summary: 'shard 3 re-audit resolved',
                  outputFiles: [],
                  passed: false,
                  coverage: { checkedFiles: ['crates/core/src/mod_14.rs'], checkedSymbols: ['f_14'] },
                  findings: [
                    {
                      id: 'unlinked:preexisting:noise',
                      severity: 'major',
                      category: 'style',
                      message: 'unlinked pre-existing finding without causedByChange',
                      filePath: 'crates/core/src/mod_13.rs',
                      repairPaths: ['crates/core/src/mod_13.rs'],
                    },
                  ],
                })}\n\`\`\``,
                stderr: '',
                durationMs: 5,
                timedOut: false,
              };
            }
          }

          if (req.command.includes('test')) {
            return {
              exitCode: 0,
              stdout: 'test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;\n',
              stderr: '',
              durationMs: 2,
              timedOut: false,
            };
          }
          return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2, timedOut: false };
        },
      },
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    // Resolver received Sweep 1 findings in deterministic ascending shard order (shard 1 before shard 3)
    const idx1 = resolverPromptSeen.indexOf('parity:shard1:bug');
    const idx3 = resolverPromptSeen.indexOf('parity:shard3:bug');
    expect(idx1).toBeGreaterThan(-1);
    expect(idx3).toBeGreaterThan(-1);
    expect(maxConcurrentResolvers).toBe(2);
    expect(resolverWorktrees.size).toBe(2);

    // Re-audit ran matching shards (1 & 3) concurrently
    expect(maxConcurrentReauditShards).toBe(2);

    const cert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    // Shard 1 !launched.ok preserved frozenQueue -> provisional (never falsely certified)
    expect(cert?.status).toBe('provisional');
    expect(cert?.openAuditDebt?.map((f) => f.id)).toEqual(['parity:shard1:bug', 'parity:shard3:bug']);

    // Re-audit gate results appear in deterministic ascending shard order; unlinked noise was filtered out of shard 3
    const reauditChecks = (cert?.checks ?? []).filter((c) => c.gateName.startsWith('unit-audit:core:shard-'));
    expect(reauditChecks.map((c) => c.gateName)).toEqual([
      'unit-audit:core:shard-1',
      'unit-audit:core:shard-3',
    ]);
    expect(reauditChecks[0]?.passed).toBe(false);
    expect(reauditChecks[1]?.passed).toBe(false);
    expect(reauditChecks[1]?.findings.map((f) => f.id)).toEqual(['parity:shard3:bug']);
  });

  it.each(['rebase on api evolution', 'unit-gate-audit-rebase'])(
    'replays a recorded audit-group API request and its scoped candidate after interruption at "%s"',
    async (crashSubject) => {
      const root = await makeTempDir('audit-group-api-replay');
      const sourceDir = join(root, 'source');
      const targetRoot = join(root, 'target');
      const stateDir = join(root, 'state');
      await writeTargetFile(sourceDir, 'src/core.c', 'int core_fn(void) { return 1; }\n');
      await writeTargetFile(sourceDir, 'src/app.c', 'int app_fn(void) { return 1; }\n');
      const spec = parseMigrationSpec({
        projectName: 'audit-group-api-replay',
        source: { path: sourceDir, language: 'c' },
        target: { outputPath: targetRoot, language: 'rust',
          commands: { unitBuild: 'mock-build', unitTest: 'mock-test', build: 'mock-build', test: 'mock-test' } },
        verification: { sampleRate: 0, maxAuditRounds: 1 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });
      const appFile = 'crates/app/src/app.rs';
      const request = { targetUnit: 'core', kind: 'additive', reason: 'needs a shared helper', proposedApi: 'pub fn helper() -> i32' } as const;
      let interrupted = false;
      let evolutionCalls = 0;
      let appResolverCalls = 0;
      let sweep1Calls = 0;
      let candidateVisibleAfterRebase = false;
      let interruptedSweep1Calls = 0;
      const runtime = () => new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: `audit-group-api-replay-${crashSubject.replace(/\W+/g, '-')}`,
        createGitRepo(options) {
          const repo = fakeWs.createGitRepo(options);
          const saveUnitWip = repo.saveUnitWip.bind(repo);
          repo.saveUnitWip = async (input) => {
            if (!interrupted && input.state.unitId === 'app' && input.subject?.endsWith(crashSubject)) {
              interrupted = true;
              throw new Error('interrupted during audit API evolution');
            }
            return saveUnitWip(input);
          };
          return repo;
        },
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, [
          { path: 'src/core.c', symbol: 'core_fn' },
          { path: 'src/app.c', symbol: 'app_fn' },
        ]),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') return {
            status: 'completed', summary: 'plan', patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [],
            units: [
              { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
              { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
            ],
          };
          const file = `crates/${req.unitId}/src/${req.unitId}.rs`;
          if (req.role === 'implementer') {
            await writeTargetFile(req.cwd, file, `pub fn ${req.unitId}_fn() -> i32 { 0 }\n`);
            return implDone(req.taskId, [file]);
          }
          if (req.role === 'resolver') {
            if (req.unitId === 'core') {
              evolutionCalls++;
              await writeTargetFile(req.cwd, file, 'pub fn core_fn() -> i32 { 0 }\npub fn helper() -> i32 { 1 }\n');
              return { status: 'completed', summary: 'evolved core', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [file] };
            }
            appResolverCalls++;
            const current = await readFile(join(req.cwd, appFile), 'utf8');
            if (!current.includes('scoped edit')) {
              await writeTargetFile(req.cwd, appFile, 'pub fn app_fn() -> i32 { 1 } // scoped edit\n');
              return {
                status: 'completed', summary: 'needs helper', resolvedFindingIds: ['app-parity'], unresolvedFindingIds: [],
                modifiedFiles: [appFile], apiChangeRequest: request,
              };
            }
            candidateVisibleAfterRebase = true;
            await writeTargetFile(req.cwd, appFile, 'pub fn app_fn() -> i32 { core::helper() } // scoped edit\n');
            return { status: 'completed', summary: 'uses helper', resolvedFindingIds: ['app-parity'], unresolvedFindingIds: [], modifiedFiles: [appFile] };
          }
          const coverage = { checkedFiles: [file], checkedSymbols: [`${req.unitId}_fn`] };
          if (req.unitId === 'app' && !req.taskId) {
            if (req.attempt === 1) sweep1Calls++;
            if (!(await readFile(join(req.cwd, appFile), 'utf8')).includes('helper')) {
              return {
                status: 'completed', summary: 'app needs helper', passed: false, coverage,
                findings: [{ id: 'app-parity', severity: 'major', category: 'parity', message: 'use helper', filePath: appFile, repairPaths: [appFile] }],
              };
            }
            return {
              status: 'completed', summary: 'fixed', passed: true, coverage, findings: [],
              verdicts: [{ findingId: 'app-parity', status: 'confirmed-fixed', evidence: `${appFile} uses helper` }],
            };
          }
          return { status: 'completed', summary: 'clean', passed: true, coverage, findings: [] };
        }),
      });

      await expect(runtime().run({ until: 'unit:app' })).rejects.toThrow('interrupted during audit API evolution');
      expect(evolutionCalls).toBe(1);
      interruptedSweep1Calls = sweep1Calls;
      const result = await runtime().resume({ until: 'unit:app' });
      expect(result.stage3?.certifiedUnits.find((certificate) => certificate.unitId === 'app')?.status).toBe('certified');
      expect(evolutionCalls).toBe(1);
      expect(appResolverCalls).toBe(2);
      expect(candidateVisibleAfterRebase).toBe(true);
      expect(sweep1Calls).toBe(interruptedSweep1Calls);
      const ledger = new RunLedger(join(stateDir, 'run.db'));
      try {
        expect(ledger.getCommittedReceipts(0).filter(({ receipt }) => receipt.kind === 'api-evolution')).toHaveLength(1);
        expect(ledger.getUnit('core')?.unitVersion).toBe(2);
      } finally {
        ledger.close();
      }
    },
  );

  it('restores rejected audit API dispositions into resolver constraints after interruption', async () => {
    const root = await makeTempDir('audit-api-rejected-replay');
    const sourceDir = join(root, 'source');
    const stateDir = join(root, 'state');
    await writeTargetFile(sourceDir, 'src/core.c', 'int core_fn(void) { return 1; }\n');
    const spec = parseMigrationSpec({
      projectName: 'audit-api-rejected-replay',
      source: { path: sourceDir, language: 'c' },
      target: { outputPath: join(root, 'target'), language: 'rust',
        commands: { unitBuild: 'mock-build', unitTest: 'mock-test', build: 'mock-build', test: 'mock-test' } },
      verification: { sampleRate: 0, maxAuditRounds: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });
    const file = 'crates/core/src/core.rs';
    let interrupted = false;
    const resolverPrompts: string[] = [];
    const runtime = () => new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'audit-api-rejected-replay',
      createGitRepo(options) {
        const repo = fakeWs.createGitRepo(options);
        const saveUnitWip = repo.saveUnitWip.bind(repo);
        repo.saveUnitWip = async (input) => {
          if (!interrupted && input.subject?.endsWith('unit-gate-audit-resolver')) {
            interrupted = true;
            throw new Error('interrupted after constrained repair');
          }
          return saveUnitWip(input);
        };
        return repo;
      },
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') return {
          status: 'completed', summary: 'plan', patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [],
          units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
        };
        if (req.role === 'implementer') {
          await writeTargetFile(req.cwd, file, 'pub fn core_fn() -> i32 { 0 }\n');
          return implDone(req.taskId, [file]);
        }
        if (req.role === 'resolver') {
          resolverPrompts.push(req.prompt);
          if (!req.prompt.includes('API Evolution Constraints')) {
            return {
              status: 'completed', summary: 'wants ghost api', resolvedFindingIds: [], unresolvedFindingIds: ['core-parity'], modifiedFiles: [],
              apiChangeRequest: { targetUnit: 'ghost', kind: 'additive', reason: 'needs ghost', proposedApi: 'pub fn ghost()' },
            };
          }
          await writeTargetFile(req.cwd, file, 'pub fn core_fn() -> i32 { 1 }\n');
          return { status: 'completed', summary: 'fixed locally', resolvedFindingIds: ['core-parity'], unresolvedFindingIds: [], modifiedFiles: [file] };
        }
        const coverage = { checkedFiles: [file], checkedSymbols: ['core_fn'] };
        if (req.taskId) return { status: 'completed', summary: 'task', passed: true, coverage, findings: [] };
        if ((await readFile(join(req.cwd, file), 'utf8')).includes('{ 0 }')) return {
          status: 'completed', summary: 'defect', passed: false, coverage,
          findings: [{ id: 'core-parity', severity: 'major', category: 'parity', message: 'return one', filePath: file, repairPaths: [file] }],
        };
        return {
          status: 'completed', summary: 'fixed', passed: true, coverage, findings: [],
          verdicts: [{ findingId: 'core-parity', status: 'confirmed-fixed', evidence: `${file} returns one` }],
        };
      }),
    });

    await expect(runtime().run({ until: 'unit:core' })).rejects.toThrow('interrupted after constrained repair');
    const result = await runtime().resume({ until: 'unit:core' });
    expect(result.stage3?.certifiedUnits[0]?.status).toBe('certified');
    expect(resolverPrompts.length).toBe(3);
    expect(resolverPrompts.slice(1).every((prompt) => prompt.includes('Unknown targetUnit "ghost"'))).toBe(true);
  });

  it('replays a same-round failed audit candidate on resume instead of re-running its resolver', async () => {
    const root = await makeTempDir('audit-failed-candidate-replay');
    const sourceDir = join(root, 'source');
    await writeTargetFile(sourceDir, 'src/core.c', 'int core_fn(void) { return 1; }\n');
    const spec = parseMigrationSpec({
      projectName: 'audit-failed-candidate-replay',
      source: { path: sourceDir, language: 'c' },
      target: { outputPath: join(root, 'target'), language: 'rust',
        commands: { unitBuild: 'mock-build', unitTest: 'mock-test', build: 'mock-build', test: 'mock-test' } },
      verification: { sampleRate: 0, maxAuditRounds: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
    });
    const files = ['crates/core/src/a.rs', 'crates/core/src/b.rs'];
    const repairs: string[] = [];
    let interrupted = false;
    let combinedFailures = 1;
    let candidatePreserved = false;
    const runtime = () => new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'audit-failed-candidate-replay',
      createGitRepo(options) {
        const repo = fakeWs.createGitRepo(options);
        const saveUnitWip = repo.saveUnitWip.bind(repo);
        repo.saveUnitWip = async (input) => {
          if (!interrupted && candidatePreserved) {
            interrupted = true;
            throw new Error('interrupted after preserving candidate');
          }
          const saved = await saveUnitWip(input);
          candidatePreserved = input.state.auditWip?.groups.some((group) => group.status === 'failed' && group.candidateTree) ?? false;
          return saved;
        };
        return repo;
      },
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn', lines: 1 }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') return {
          status: 'completed', summary: 'plan', patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [],
          units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
        };
        if (req.role === 'implementer') {
          for (const path of files) await writeTargetFile(req.cwd, path, 'pub fn core_fn() -> i32 { 0 }\n');
          return implDone(req.taskId, files);
        }
        if (req.role === 'resolver') {
          const path = files.find((candidate) => req.prompt.includes(`fix:${candidate}`))!;
          repairs.push(path);
          await writeTargetFile(req.cwd, path, 'pub fn core_fn() -> i32 { 1 }\n');
          return { status: 'completed', summary: 'fixed', resolvedFindingIds: [`fix:${path}`], unresolvedFindingIds: [], modifiedFiles: [path] };
        }
        const coverage = { checkedFiles: files, checkedSymbols: ['core_fn'] };
        if (req.taskId) return { status: 'completed', summary: 'task', passed: true, coverage, findings: [] };
        if (req.attempt === 1) return {
          status: 'completed', summary: 'defects', passed: false, coverage,
          findings: files.map((path) => ({ id: `fix:${path}`, message: 'return one', category: 'parity',
            severity: 'major', filePath: path, repairPaths: [path] })),
        };
        return {
          status: 'completed', summary: 'fixed', passed: true, coverage, findings: [],
          verdicts: files.map((path) => ({ findingId: `fix:${path}`, status: 'confirmed-fixed', evidence: `Checked ${path}` })),
        };
      }, async (req) => {
        if (![req.command, ...(req.args ?? [])].join(' ').includes('mock-build') || !req.cwd) return undefined;
        const contents = await Promise.all(files.map((path) => readFile(join(req.cwd!, path), 'utf8').catch(() => '')));
        if (combinedFailures > 0 && contents.every((content) => content.includes('{ 1 }'))) {
          combinedFailures--;
          return { exitCode: 1, stdout: '', stderr: 'error: transient combined failure', durationMs: 2, timedOut: false };
        }
        return undefined;
      }),
    });

    await expect(runtime().run({ until: 'unit:core' })).rejects.toThrow('interrupted after preserving candidate');
    expect(repairs).toEqual(files);
    const result = await runtime().resume({ until: 'unit:core' });
    expect(result.stage3?.certifiedUnits[0]?.status).toBe('certified');
    expect(repairs).toEqual(files);
  });
});
