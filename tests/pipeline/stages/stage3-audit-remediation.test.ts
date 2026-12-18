import { projectRunState } from '../../../src/observability/run-state-projector.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseMigrationSpec, type SandboxExecutor } from '../../../src/spec/index.js';
import { RunLedger, type WorkspaceGitRepo } from '../../../src/workspace/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { MockAdapter, createFakeSourceIndex, createMockSandbox, createStage3Harness, passingTaskAudit, structuredGateFailure, writeTargetFile } from '../../helpers/stage3-harness.js';
import { replaySourcePolicy, replaySourcePolicyCommand } from '../../helpers/source-policy.js';
import { createKeyedFakeWorkspace } from '../../helpers/fake-git-workspace.js';
import { fixtureSourceIndex } from '../../helpers/fixture-source-index.js';
import { commandResult, createScriptedSandbox, fixedCommand, type ScriptedAgentRequest } from '../../helpers/scripted-sandbox.js';
import { createTestResources, writeWorkspaceFile } from '../../helpers/test-resources.js';
import { cargoTestReport } from '../../helpers/test-reports.js';
import { awaitSignal } from '../../helpers/test-signals.js';

const { fakeWs, makeTempDir, cleanup } = createStage3Harness('stage3-audit-remediation');

afterAll(async () => {
  await cleanup();
});

describe('Stage 3: Unit Audit Chunking, Scoped Re-Audit & Partial Edit Preservation', () => {
  it.each(['prepare-lockfile', 'refresh-shared-lockfile', 'scaffold-source-drift', 'unit-source-drift'] as const)('binds Stage 2 and Stage 3 to the verified tree (%s)', async (mode) => {
    const root = await makeTempDir(mode);
    const sourceDir = join(root, 'source');
    const stateDir = join(root, 'state');
    await writeTargetFile(sourceDir, 'src/core.c', 'int core_fn(void) { return 7; }\n');
    const targetRoot = join(root, 'target');
    const runId = `run-${mode}`;
    const spec = parseMigrationSpec({
      projectName: 'unit-verification-tree-drift',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetRoot, language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test',
          unitBuild: mode === 'refresh-shared-lockfile' ? 'cargo build -p {unit}' : 'mock-unit-build', unitTest: 'mock-unit-test' },
      },
      verification: { sampleRate: 0 },
      agents: { runtime: 'replay' },
      pipeline: { stateDir },
    });
    const file = 'crates/core/src/core.rs';
    const original = 'pub fn core_fn() -> i32 { 0 }\n';
    const changed = 'pub fn core_fn() -> i32 { 7 }\n';
    let buildsOnAuthoredFile = 0;
    let testsOnMutatedFile = 0;
    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId,
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn', lines: 1 }]),
      sandbox: createMockSandbox(async (req) => {
        const base = { status: 'completed', summary: 'fixture', outputFiles: [] };
        if (req.role === 'architect') return {
          ...base, units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
          patterns: '# Patterns', boundaryContracts: [], risks: [],
        };
        if (req.role === 'implementer') {
          await writeTargetFile(req.cwd, file, original);
          const implementedFiles = [file];
          if (mode === 'refresh-shared-lockfile') {
            const manifest = 'crates/core/Cargo.toml';
            const before = await readFile(join(req.cwd, manifest), 'utf8');
            await writeTargetFile(req.cwd, manifest, before.replace('version = "0.1.0"', 'version = "0.2.0"'));
            implementedFiles.push(manifest);
          }
          return { ...base, taskId: req.taskId, };
        }
        if (req.role === 'auditor') return {
          ...passingTaskAudit, coverage: { checkedFiles: [file], checkedSymbols: ['core_fn'] },
        };
        throw new Error(`Unexpected role ${req.role}`);
      }, async (req) => {
        const lock = join(req.cwd, 'Cargo.lock');
        if (mode === 'refresh-shared-lockfile') {
          if (req.command === 'mock-build' || req.command.startsWith('cargo build ') || req.args?.[0] === 'update') {
            const manifest = await readFile(join(req.cwd, 'crates/core/Cargo.toml'), 'utf8');
            const version = manifest.includes('version = "0.2.0"') ? '0.2.0' : '0.1.0';
            await writeFile(lock, `version = 4\n\n[[package]]\nname = "core"\nversion = "${version}"\n`);
          }
          return undefined;
        }
        if (mode === 'prepare-lockfile' && (req.command === 'mock-build' || req.command === 'mock-unit-build')) {
          // Cargo creates a missing lockfile but leaves a current one unchanged.
          const exists = await readFile(lock, 'utf8').then(() => true, () => false);
          if (!exists) await writeFile(lock, 'version = 4\n');
        }
        if (mode === 'scaffold-source-drift' && req.command === 'mock-build') {
          await writeTargetFile(req.cwd, 'crates/core/src/lib.rs', 'pub fn changed() {}\n');
        }
        if (!req.command.includes('mock-unit-')) return undefined;
        const content = await readFile(join(req.cwd, file), 'utf8');
        if (mode === 'unit-source-drift' && req.command.includes('mock-unit-build')
          && content === original && ++buildsOnAuthoredFile === 2) {
          await writeTargetFile(req.cwd, file, changed);
        }
        if (req.command.includes('mock-unit-test') && content === changed) {
          testsOnMutatedFile++;
          await writeTargetFile(req.cwd, file, original);
        }
        return undefined;
      }),
    });
    const run = runtime.run({ until: 'unit:core' });
    if (mode === 'prepare-lockfile' || mode === 'refresh-shared-lockfile') {
      await expect(run).resolves.toMatchObject({ status: 'stopped' });
    } else {
      await expect(run).rejects.toThrow(mode === 'scaffold-source-drift'
        ? /Scaffold build changed the candidate tree: crates\/core\/src\/lib\.rs/
        : /after gate 'unit-build:core'.*crates\/core\/src\/core\.rs/);
    }
    expect(testsOnMutatedFile).toBe(0);
    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      if (mode === 'prepare-lockfile') {
        const treeOid = ledger.getSafePoint('skeleton')?.treeOid;
        const gates = ledger.listGateResults({ scopeId: 'stage2' });
        expect(gates).toMatchObject([
          { passed: false, findings: [{ category: 'scaffold-lockfiles-prepared' }] },
          { passed: true, treeOid },
        ]);
        expect(gates[0]?.treeOid).not.toBe(treeOid);
        expect(ledger.getUnit('core')?.cert).toBeDefined();
      } else if (mode === 'refresh-shared-lockfile') {
        const repo = fakeWs.createGitRepo({ targetRoot, stateDir, runId });
        const cut = ledger.getSafePoint('cut-1')!;
        const lock = (await repo.readTreeEntries(cut.treeOid)).get('Cargo.lock')!;
        expect(await repo.readBlob(lock.oid)).toContain('version = "0.2.0"');
        const taskBuild = ledger.listGateResults({ stage: 3 }).find(gate => gate.gateName.startsWith('task-build:'));
        expect(taskBuild?.evidence?.['verificationTreeOid']).toEqual(expect.any(String));
        expect(taskBuild?.evidence?.['verificationTreeOid']).not.toBe(taskBuild?.treeOid);
        expect(ledger.getUnit('core')?.cert?.checks).toEqual(expect.arrayContaining([
          expect.objectContaining({ gateName: 'unit-build:core', passed: true, treeOid: cut.treeOid }),
        ]));
      } else {
        expect(ledger.getUnit('core')?.cert).toBeUndefined();
        if (mode === 'scaffold-source-drift') expect(ledger.getSafePoint('skeleton')).toBeUndefined();
      }
    } finally {
      ledger.close();
    }
  });

  it.concurrent('certifies both audit chunks after repairing lint without discarding the first edit', async ({ onTestFinished }) => {
    const resources = createTestResources();
    onTestFinished(() => resources.cleanup());
    const root = await resources.directory('memory', 'chunked-audit');
    const workspace = createKeyedFakeWorkspace();
    resources.defer(() => workspace.clear());
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const runId = 'run-unit-chunk-repair';
    const file = 'crates/core/src/core.rs';
    const original = 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n';
    const broken = '// LINT_ERR\n' + original.replace('{ x }', '{ x + 1 }');
    const repaired = broken.replace('LINT_ERR', 'lint repaired');
    const final = '// second semantic edit\n' + repaired;
    const lintDiagnostic = 'error: clippy::unused_var in first semantic edit';
    const findings = Array.from({ length: 10 }, (_, i) => ({
      id: `parity:core:bug_${String(i + 1).padStart(2, '0')}`,
      severity: 'major' as const, category: 'parity', message: `defect ${i + 1}`,
      filePath: file, repairPaths: [file], line: 1,
    }));
    await writeWorkspaceFile(sourceDir, 'src/core.c', 'int core_fn(int x) { return x + 1; }\n');
    const spec = parseMigrationSpec({
      projectName: 'unit-gate-chunk-repair',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', lint: 'mock-lint', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      verification: { sampleRate: 0, maxAuditRounds: 2 },
      agents: { runtime: 'replay' },
      pipeline: { stateDir },
    });
    const content = (cwd: string) => readFile(join(cwd, file), 'utf8');
    const audit = { ...passingTaskAudit, coverage: { checkedFiles: [file], checkedSymbols: ['core_fn'] } };
    const edit = (next: string) => async ({ cwd }: { cwd: string }) => {
      await writeWorkspaceFile(cwd, file, next);
      return { status: 'completed', summary: 'edited core', resolvedFindingIds: [], unresolvedFindingIds: [] };
    };
    const script = createScriptedSandbox('chunked unit audit', {
      agents: [
        {
          label: 'plan core',
          when: req => req.role === 'architect' && req.dispatch?.stage === 1,
          respond: () => ({
            status: 'completed', summary: 'single unit', outputFiles: [],
            units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
            patterns: '# Patterns', boundaryContracts: [],
          }),
        },
        {
          label: 'implement core',
          when: req => req.role === 'implementer' && req.unitId === 'core',
          respond: async req => {
            await writeWorkspaceFile(req.cwd, file, original);
            return { status: 'completed', summary: 'implemented', taskId: req.taskId };
          },
        },
        {
          label: 'initial unit audit',
          when: async req => req.role === 'auditor' && !req.taskId && await content(req.cwd) === original,
          respond: () => ({ ...audit, findings }),
        },
        ...[
          { before: original, next: broken, chunk: '1/2', group: findings.slice(0, 8) },
          { before: repaired, next: final, chunk: '2/2', group: findings.slice(8) },
        ].map(({ before, next, chunk, group }) => ({
          label: `repair chunk ${chunk}`,
          when: async (req: ScriptedAgentRequest) =>
            req.role === 'resolver' && req.unitId === 'core'
            && req.prompt.resolverProfile === 'scoped' && await content(req.cwd) === before,
          respond: async (req: ScriptedAgentRequest) => {
            expect(req.prompt.combinedPrompt).toContain(`chunk ${chunk}`);
            for (const finding of findings) {
              if (group.includes(finding)) expect(req.prompt.dynamicSuffix).toContain(finding.id);
              else expect(req.prompt.dynamicSuffix).not.toContain(finding.id);
            }
            return edit(next)(req);
          },
        })),
        {
          label: 'repair lint on first edit',
          when: async req => req.role === 'resolver' && req.unitId === 'core'
            && req.prompt.resolverProfile === 'scoped-local' && await content(req.cwd) === broken,
          respond: req => {
            expect(req.prompt.combinedPrompt).toContain('Preserve Semantic Fixes');
            return edit(repaired)(req);
          },
        },
        {
          label: 'confirm both repairs',
          when: async req => req.role === 'auditor' && !req.taskId && await content(req.cwd) === final,
          respond: () => ({
            ...audit, verdicts: findings.map(({ id }) => ({
              findingId: id, status: 'confirmed-fixed', evidence: `verified ${file}`,
            })),
          }),
        },
      ],
      commands: [
        fixedCommand('mock-build'),
        fixedCommand('mock-test', cargoTestReport(2)),
        {
          label: 'lint candidate',
          when: req => req.command === 'mock-lint',
          respond: async req => await content(req.cwd) === broken ? commandResult('', 1, lintDiagnostic) : commandResult(),
          repeat: true,
        },
      ],
    });
    onTestFinished(() => script.assertConsumed());
    const rt = new AamfRuntime(spec, {
      ...workspace.runtimeOptions,
      runId, backend: script.backend, sandbox: script.sandbox,
      sourceIndexService: fixtureSourceIndex([{ path: 'src/core.c', symbolName: 'core_fn', estimatedLines: 20 }]),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    resources.defer(() => ledger.close());
    const repo = workspace.createGitRepo({ targetRoot: targetDir, stateDir, runId });
    const fileAt = async (tree: string) => repo.readBlob((await repo.readTreeEntries(tree)).get(file)!.oid);
    const failed = ledger.listGateResults({ scopeId: 'core' }).find(g => g.gateName === 'unit-lint:core' && !g.passed);
    expect(failed?.treeOid, 'failed lint gate must name its candidate').toEqual(expect.any(String));
    expect(await fileAt(failed!.treeOid!)).toBe(broken);
    const cert = ledger.getUnit('core')?.cert;
    expect(cert?.status).toBe('certified');
    expect(await fileAt(cert!.treeOid)).toBe(final);
    expect(cert?.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ gateName: 'unit-lint:core', passed: true, treeOid: cert?.treeOid }),
    ]));
  });

  it.for([
    { fault: 'five independent findings share the scheduler', at: 'none' },
    { fault: 'independently passing edits fail together', at: 'gates' },
    { fault: 'a scoped resolver produces no verified candidate', at: 'resolver' },
    { fault: 'Git rejects the combination with a merge conflict', at: 'merge' },
  ] as const)('certifies or retains verified audit repairs when $fault', async ({ at: faultAt }, { onTestFinished }) => {
    const resources = createTestResources();
    onTestFinished(() => resources.cleanup());
    const root = await resources.directory('memory', 'combined-audit');
    const workspace = createKeyedFakeWorkspace();
    resources.defer(() => workspace.clear());
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const runId = 'combined-audit';
    const names = faultAt === 'none' ? ['alpha', 'beta', 'gamma', 'delta', 'epsilon'] : ['alpha', 'beta'];
    const allAdmitted = Promise.withResolvers<void>();
    const admitted = new Set<string>();
    const edits = names.map(name => ({
      file: `crates/core/src/${name}.rs`,
      initial: `pub fn ${name}() -> i32 { 0 }\n`,
      repaired: `pub fn ${name}() -> i32 { 1 }\n`,
      finding: {
        id: `missing-export:${name}`, severity: 'major' as const, category: 'missing-export',
        message: `Restore ${name} behavior`, filePath: `crates/core/src/${name}.rs`,
        repairPaths: [`crates/core/src/${name}.rs`],
      },
    }));
    const diagnostic = 'alpha and beta repairs cannot coexist';
    const fileAt = async (repo: WorkspaceGitRepo, tree: string, file: string) => {
      const entry = (await repo.readTreeEntries(tree)).get(file);
      return entry && repo.readBlob(entry.oid);
    };
    const findings = edits.map(edit => edit.finding);
    const audit = { ...passingTaskAudit, coverage: { checkedFiles: edits.map(edit => edit.file), checkedSymbols: ['core_fn'] } };
    let repairCheckpoint: ReturnType<RunLedger['getUnitWip']>;
    const repairedFiles = async (cwd: string) => {
      const contents = await Promise.all(edits.map(edit => readFile(join(cwd, edit.file), 'utf8')));
      return edits.filter((edit, index) => contents[index] === edit.repaired);
    };
    await writeWorkspaceFile(sourceDir, 'src/core.c', 'int core_fn(void) { return 1; }\n');
    const spec = parseMigrationSpec({
      projectName: runId,
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir, language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', lint: 'mock-lint', unitBuild: 'mock-build', unitTest: 'mock-unit-test' },
      },
      verification: { sampleRate: 0, maxAuditRounds: 1 },
      agents: { runtime: 'replay', concurrency: faultAt === 'none' ? edits.length : 3 },
      pipeline: { stateDir },
    });
    const script = createScriptedSandbox('combined unit audit', {
      agents: [
        {
          label: 'plan core',
          when: req => req.role === 'architect' && req.dispatch?.stage === 1,
          respond: () => ({
            status: 'completed', summary: 'single unit', outputFiles: [],
            units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
            patterns: '# Patterns', boundaryContracts: [],
          }),
        },
        {
          label: 'implement core',
          when: req => req.role === 'implementer' && req.unitId === 'core',
          respond: async req => {
            for (const edit of edits) await writeWorkspaceFile(req.cwd, edit.file, edit.initial);
            return { status: 'completed', summary: 'implemented', taskId: req.taskId };
          },
        },
        ...(faultAt === 'none' ? [{
          label: 'audit implementer changes',
          when: (req: ScriptedAgentRequest) => req.role === 'auditor' && !!req.taskId,
          respond: () => audit,
        }] : []),
        {
          label: 'audit initial or retained tree',
          when: req => req.role === 'auditor' && req.unitId === 'core' && !req.taskId,
          repeat: true,
          respond: async req => {
            const fixed = await repairedFiles(req.cwd);
            if (fixed.length === 1) {
              const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
              try {
                repairCheckpoint = ledger.getUnitWip('core', 0);
              } finally {
                ledger.close();
              }
            }
            return {
              ...audit, findings: findings.filter(finding => !fixed.some(edit => edit.finding === finding)),
              verdicts: fixed.map(edit => ({ findingId: edit.finding.id, status: 'confirmed-fixed', evidence: edit.file })),
            };
          },
        },
        ...edits.map(edit => ({
          label: edit.finding.id,
          when: (req: ScriptedAgentRequest) => req.role === 'resolver' && req.unitId === 'core'
            && req.prompt.resolverProfile === 'scoped' && req.prompt.dynamicSuffix.includes(edit.finding.id),
          respond: async (req: ScriptedAgentRequest) => {
            expect(await repairedFiles(req.cwd)).toEqual([]);
            if (faultAt === 'none') {
              admitted.add(edit.finding.id);
              if (admitted.size === edits.length) allAdmitted.resolve();
              await awaitSignal(allAdmitted.promise, 'all disjoint audit repair jobs to enter');
            }
            if (faultAt === 'resolver' && edit === edits[1]) {
              return { status: 'failed', summary: 'no candidate', resolvedFindingIds: [], unresolvedFindingIds: [edit.finding.id] };
            }
            await writeWorkspaceFile(req.cwd, edit.file, edit.repaired);
            return { status: 'completed', summary: edit.finding.message, resolvedFindingIds: [edit.finding.id], unresolvedFindingIds: [] };
          },
        })),
      ],
      commands: [
        fixedCommand('mock-build'),
        fixedCommand('mock-lint'),
        {
          label: 'test for incompatible edits', repeat: true,
          when: req => req.command === 'mock-unit-test',
          respond: async req => faultAt === 'gates' && (await repairedFiles(req.cwd)).length === 2
            ? structuredGateFailure({ id: 'combined-test', filePath: edits[1]!.file, message: diagnostic })
            : commandResult(cargoTestReport(2)),
        },
      ],
    });
    onTestFinished(() => script.assertConsumed());
    const runtime = new AamfRuntime(spec, {
      ...workspace.runtimeOptions,
      runId, backend: script.backend, sandbox: script.sandbox,
      sourceIndexService: fixtureSourceIndex([{ path: 'src/core.c', symbolName: 'core_fn' }]),
      createGitRepo(options) {
        const repo = workspace.createGitRepo(options);
        if (faultAt !== 'merge') return repo;
        const merge = repo.mergeTrees.bind(repo);
        repo.mergeTrees = async (base, ours, theirs) => {
          const [alpha, beta] = edits;
          if (await fileAt(repo, ours, alpha!.file) === alpha!.repaired
              && await fileAt(repo, theirs, beta!.file) === beta!.repaired) {
            return { clean: false, conflictedPaths: [beta!.file] };
          }
          return merge(base, ours, theirs);
        };
        return repo;
      },
    });
    const run = runtime.run({ until: 'unit:core' });
    if (faultAt === 'none') await expect(run).resolves.toMatchObject({ status: 'stopped' });
    else await expect(run).rejects.toThrow(/blocked on structural completeness/);

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    resources.defer(() => ledger.close());
    const repo = workspace.createGitRepo({ targetRoot: targetDir, stateDir, runId });
    if (faultAt === 'none') {
      expect(admitted).toEqual(new Set(findings.map(({ id }) => id)));
      const cert = ledger.getUnit('core')?.cert;
      expect(cert?.status).toBe('certified');
      for (const edit of edits) expect(await fileAt(repo, cert!.treeOid, edit.file)).toBe(edit.repaired);
      return;
    }

    const wip = ledger.getUnitWip('core', 0);
    const retained = repairCheckpoint?.state.auditWip?.groups.find(group => group.status === 'landed');
    const rejected = repairCheckpoint?.state.auditWip?.groups.find(group => group.status === 'failed');
    expect(retained).toMatchObject({ candidateTree: wip?.treeOid, findingIds: [edits[0]!.finding.id] });
    expect(rejected).toMatchObject({ findingIds: [edits[1]!.finding.id] });
    expect(wip?.state.auditWip?.remainingFindings.map(finding => finding.id))
      .toEqual(expect.arrayContaining(rejected!.findingIds));
    expect(ledger.getUnit('core')).toMatchObject({ status: 'blocked' });
    expect(ledger.getUnit('core')?.cert).toBeUndefined();
    const tests = ledger.listGateResults({ scopeId: 'core' }).filter(gate => gate.gateName === 'unit-test:core');
    expect(tests).toContainEqual(expect.objectContaining({ passed: true, treeOid: retained?.candidateTree }));
    for (const edit of edits) {
      expect(await fileAt(repo, wip!.treeOid, edit.file)).toBe(retained?.findingIds.includes(edit.finding.id) ? edit.repaired : edit.initial);
    }
    if (faultAt !== 'resolver') {
      expect(rejected).toMatchObject({ candidateTree: expect.any(String) });
      expect(tests).toContainEqual(expect.objectContaining({ passed: true, treeOid: rejected?.candidateTree }));
      for (const edit of edits) {
        expect(await fileAt(repo, rejected!.candidateTree!, edit.file)).toBe(rejected?.findingIds.includes(edit.finding.id) ? edit.repaired : edit.initial);
      }
    }
    if (faultAt === 'gates') {
      expect(rejected?.failure).toContain('unit-test:core');
      const failed = tests.find(gate => !gate.passed);
      expect(failed).toMatchObject({
        treeOid: expect.any(String), findings: [expect.objectContaining({ message: diagnostic })],
      });
      for (const edit of edits) {
        expect(await fileAt(repo, failed!.treeOid, edit.file)).toBe(edit.repaired);
      }
    } else if (faultAt === 'merge') {
      expect(rejected?.failure).toBe(edits[1]!.file);
      expect(tests.filter(gate => !gate.passed)).toEqual([]);
    } else {
      expect(rejected?.candidateTree).toBeUndefined();
      expect(rejected?.failure).toBe('Resolver produced no verified candidate');
    }
  });

  it.concurrent('preserves partial semantic resolver edits across Phase 3A deterministic gate rounds and persists improved tree to unit-wip across resume', async () => {
    const root = await makeTempDir('phase3a-partial-resolver');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'phase3a-partial-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build',
          unitTest: 'mock-test',
          lint: 'mock-lint',
        },
      },
      verification: { sampleRate: 0, maxUnitRetries: 1, maxAuditRounds: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]);

    // Run 1 (maxUnitRetries=1): resolver attempt 1 fixes LINT_A (leaving LINT_B) and honestly
    // reports status="failed" (semantic error). Phase 3A MUST preserve LINT_A_FIXED into the
    // recheck AND persist it in unit-wip even though the unit blocks on LINT_B.
    let run1LintSawPartialFix = false;
    let run1ResolverCalls = 0;
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-phase3a-partial',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: '1 unit',
              outputFiles: [],
              units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// LINT_A LINT_B\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'impl', taskId: req.taskId, };
          }
          if (req.role === 'auditor' && req.taskId) return passingTaskAudit;
          if (req.role === 'resolver') {
            run1ResolverCalls += 1;
            const cur = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8');
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', cur.replace('LINT_A', 'LINT_A_FIXED'));
            return {
              status: 'failed',
              summary: 'Fixed LINT_A; LINT_B still remains',
              resolvedFindingIds: [],
              unresolvedFindingIds: ['unit-lint:core:command-failed'],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-lint')) {
            const cur = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
            if (cur.includes('LINT_A_FIXED')) run1LintSawPartialFix = true;
            if (cur.includes('LINT_A ') || cur.includes('LINT_B')) {
              return {
                exitCode: 1,
                stdout: '',
                stderr: cur.includes('LINT_A_FIXED') ? 'remaining: LINT_B' : 'remaining: LINT_A, LINT_B',
                durationMs: 2,
                timedOut: false,
              };
            }
          }
          return undefined;
        },
      ),
    });

    await expect(rt1.run({ until: 'unit:core' })).rejects.toThrow(/blocked on deterministic gate failure/);
    expect(run1ResolverCalls).toBe(1);
    expect(run1LintSawPartialFix).toBe(true);
    const snapAfterFail = (await projectRunState(stateDir))!;
    expect(snapAfterFail.units.find((u) => u.unitId === 'core')?.status).toBe('failed');

    // Run 2 (resume): MUST hydrate the persisted partial fix (LINT_A_FIXED) from unit-wip,
    // reset unit status from failed/blocked to in-progress in both progress.json and run.db
    // even though all tasks are skipped, fix LINT_B in 1 resolver round, and certify `core`!
    let run2ResolverSawPersistedPartialFix = false;
    let run2UnitStatusDuringGateInProgressJson: string | undefined;
    let run2UnitStatusDuringGateInLedger: string | undefined;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-phase3a-partial',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'resolver') {
            const snap = (await projectRunState(stateDir))!;
            run2UnitStatusDuringGateInProgressJson = snap.units.find((u) => u.unitId === 'core')?.status;
            const l = new RunLedger(join(stateDir, 'run.db'));
            try {
              run2UnitStatusDuringGateInLedger = l.getUnit('core')?.status;
            } finally {
              l.close();
            }
            const cur = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8');
            run2ResolverSawPersistedPartialFix = cur.includes('LINT_A_FIXED') && cur.includes('LINT_B');
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', cur.replace('LINT_B', 'LINT_B_FIXED'));
            return {
              status: 'completed',
              summary: 'Fixed remaining LINT_B',
              resolvedFindingIds: ['unit-lint:core:command-failed'],
              unresolvedFindingIds: [],
            };
          }
          if (req.role === 'auditor') {
            return { status: 'completed', summary: 'ok', outputFiles: [], coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] }, findings: [] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-lint')) {
            const cur = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
            if (cur.includes('LINT_A ') || cur.includes('LINT_B\n') || cur.includes('LINT_B ')) {
              return { exitCode: 1, stdout: '', stderr: 'remaining lint error', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const resumed = await rt2.resume({ until: 'unit:core' });
    expect(resumed.status).toBe('stopped');
    expect(run2ResolverSawPersistedPartialFix).toBe(true);
    expect(run2UnitStatusDuringGateInProgressJson).toBe('in-progress');
    expect(run2UnitStatusDuringGateInLedger).toBe('in-progress');
    expect(resumed.stage3?.certifiedUnits.find((c) => c.unitId === 'core')?.status).toBe('certified');
  });

  it.concurrent('scopes Round-2+ multi-shard Unit-Gate re-audits to still-unresolved activeFindings and resolverChangedFiles rather than all Sweep-1 frozenQueue shards', async () => {
    const root = await makeTempDir('reaudit-shard-scoping');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'reaudit-shard-scoping',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      verification: { sampleRate: 0, maxAuditRounds: 2 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir },
    });

    const shardsByAttempt = new Map<number, number[]>();
    let round2PromptSeen = '';

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-reaudit-shard-scoping',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 20 },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: '1 unit',
            outputFiles: [],
            units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
            patterns: '# Patterns',
            boundaryContracts: [],
            risks: [],
          };
        }
        if (req.role === 'implementer') {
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
          };
        }
        if (req.role === 'auditor') {
          if (req.taskId) return passingTaskAudit;
          const match = req.prompt.match(/\((\d+)\/(\d+)\)/);
          const shardNum = match ? Number(match[1]) : 1;
          const list = shardsByAttempt.get(req.attempt) ?? [];
          list.push(shardNum);
          shardsByAttempt.set(req.attempt, list);

          if (req.attempt === 1) {
            if (shardNum === 1) {
              return {
                status: 'completed',
                summary: 'shard 1 failed',
                outputFiles: [],
                coverage: { checkedFiles: ['crates/core/src/mod_01.rs'], checkedSymbols: ['f_1'] },
                findings: [{ id: 'parity:s1:bug', severity: 'major', category: 'parity', message: 'bug 1', filePath: 'crates/core/src/mod_01.rs', repairPaths: ['crates/core/src/mod_01.rs'], line: 1 }],
              };
            }
            if (shardNum === 3) {
              return {
                status: 'completed',
                summary: 'shard 3 failed',
                outputFiles: [],
                coverage: { checkedFiles: ['crates/core/src/mod_14.rs'], checkedSymbols: ['f_14'] },
                findings: [{ id: 'parity:s3:bug', severity: 'major', category: 'parity', message: 'bug 3', filePath: 'crates/core/src/mod_14.rs', repairPaths: ['crates/core/src/mod_14.rs'], line: 1 }],
              };
            }
            return {
              status: 'completed',
              summary: 'shard 2 ok',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/core/src/mod_07.rs'], checkedSymbols: ['f_7'] },
              findings: [],
            };
          }

          if (req.attempt === 2) {
            // Round-1 re-audit: shard 1 is now resolved, shard 3 still has parity:s3:bug
            if (shardNum === 3) {
              return {
                status: 'completed',
                summary: 'shard 3 still failing',
                outputFiles: [],
                coverage: { checkedFiles: ['crates/core/src/mod_14.rs'], checkedSymbols: ['f_14'] },
                findings: [{ id: 'parity:s3:bug', severity: 'major', category: 'parity', message: 'bug 3 remains', filePath: 'crates/core/src/mod_14.rs', repairPaths: ['crates/core/src/mod_14.rs'], line: 1 }],
              };
            }
            return {
              status: 'completed',
              summary: 'shard 1 resolved',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/core/src/mod_01.rs'], checkedSymbols: ['f_1'] },
              findings: [],
              verdicts: [{ findingId: 'parity:s1:bug', status: 'confirmed-fixed', evidence: 'verified crates/core/src/mod_01.rs' }],
            };
          }

          // Round-2 re-audit (attempt === 3): MUST run ONLY shard 3 and show ONLY parity:s3:bug
          round2PromptSeen = req.prompt;
          return {
            status: 'completed',
            summary: 'shard 3 resolved',
            outputFiles: [],
            coverage: { checkedFiles: ['crates/core/src/mod_14.rs'], checkedSymbols: ['f_14'] },
            findings: [],
            verdicts: [{ findingId: 'parity:s3:bug', status: 'confirmed-fixed', evidence: 'verified crates/core/src/mod_14.rs' }],
          };
        }
        if (req.role === 'resolver') {
          if (req.attempt === 1) {
            if (req.prompt.includes('parity:s1:bug')) {
              const p1 = await readFile(join(req.cwd, 'crates/core/src/mod_01.rs'), 'utf-8');
              await writeTargetFile(req.cwd, 'crates/core/src/mod_01.rs', `// fixed s1\n${p1}`);
              return { status: 'completed', summary: 'r1', resolvedFindingIds: ['parity:s1:bug'], unresolvedFindingIds: [], };
            }
            const p14 = await readFile(join(req.cwd, 'crates/core/src/mod_14.rs'), 'utf-8');
            await writeTargetFile(req.cwd, 'crates/core/src/mod_14.rs', `// partial s3\n${p14}`);
            return { status: 'completed', summary: 'r1', resolvedFindingIds: [], unresolvedFindingIds: ['parity:s3:bug'], };
          }
          const p14 = await readFile(join(req.cwd, 'crates/core/src/mod_14.rs'), 'utf-8');
          await writeTargetFile(req.cwd, 'crates/core/src/mod_14.rs', `// fixed s3\n${p14}`);
          return { status: 'completed', summary: 'r2', resolvedFindingIds: ['parity:s3:bug'], unresolvedFindingIds: [], };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'core')?.status).toBe('certified');
    expect((shardsByAttempt.get(1) ?? []).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    expect((shardsByAttempt.get(2) ?? []).sort((a, b) => a - b)).toEqual([1, 3]);
    // Round-2 re-audit MUST run ONLY shard 3 (not already-clean shard 1 or shard 2)
    expect(shardsByAttempt.get(3)).toEqual([3]);
    expect(round2PromptSeen).toContain('parity:s3:bug');
    expect(round2PromptSeen).not.toContain('parity:s1:bug');
  });

  it.concurrent('pulls in resolver-touched clean shard on Round-2 re-audit and preserves only activeFindings on shard crash', async () => {
    const root = await makeTempDir('reaudit-shard-crash-and-touched-clean');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'reaudit-shard-crash-and-touched-clean',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      verification: { sampleRate: 0, maxAuditRounds: 2 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir },
    });

    const shardsByAttempt = new Map<number, number[]>();

    const baseSandbox = createMockSandbox(async (req) => {
      if (req.role === 'architect') {
        return {
          status: 'completed',
          summary: '1 unit',
          outputFiles: [],
          units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
          patterns: '# Patterns',
          boundaryContracts: [],
          risks: [],
        };
      }
      if (req.role === 'implementer') {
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
        };
      }
      if (req.role === 'auditor') {
        if (req.taskId) return passingTaskAudit;
        const match = req.prompt.match(/\((\d+)\/(\d+)\)/);
        const shardNum = match ? Number(match[1]) : 1;
        const list = shardsByAttempt.get(req.attempt) ?? [];
        list.push(shardNum);
        shardsByAttempt.set(req.attempt, list);

        if (req.attempt === 1) {
          if (shardNum === 1) {
            return {
              status: 'completed',
              summary: 'shard 1 failed',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/core/src/mod_01.rs'], checkedSymbols: ['f_1'] },
              findings: [{ id: 'parity:s1:bug', severity: 'major', category: 'parity', message: 'bug 1', filePath: 'crates/core/src/mod_01.rs', repairPaths: ['crates/core/src/mod_01.rs'], line: 1 }],
            };
          }
          if (shardNum === 3) {
            return {
              status: 'completed',
              summary: 'shard 3 failed',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/core/src/mod_14.rs'], checkedSymbols: ['f_14'] },
              findings: [{ id: 'parity:s3:bug', severity: 'major', category: 'parity', message: 'bug 3', filePath: 'crates/core/src/mod_14.rs', repairPaths: ['crates/core/src/mod_14.rs', 'crates/core/src/mod_07.rs'], line: 1 }],
            };
          }
          return {
            status: 'completed',
            summary: 'shard 2 ok',
            outputFiles: [],
            coverage: { checkedFiles: ['crates/core/src/mod_07.rs'], checkedSymbols: ['f_7'] },
            findings: [],
          };
        }

        if (req.attempt === 2) {
          if (shardNum === 3) {
            return {
              status: 'completed',
              summary: 'shard 3 still failing',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/core/src/mod_14.rs'], checkedSymbols: ['f_14'] },
              findings: [{ id: 'parity:s3:bug', severity: 'major', category: 'parity', message: 'bug 3 remains', filePath: 'crates/core/src/mod_14.rs', repairPaths: ['crates/core/src/mod_14.rs', 'crates/core/src/mod_07.rs'], line: 1 }],
            };
          }
          return {
            status: 'completed',
            summary: 'shard 1 resolved',
            outputFiles: [],
            coverage: { checkedFiles: ['crates/core/src/mod_01.rs'], checkedSymbols: ['f_1'] },
            findings: [],
            verdicts: [{ findingId: 'parity:s1:bug', status: 'confirmed-fixed', evidence: 'verified crates/core/src/mod_01.rs' }],
          };
        }

        // Round-2 re-audit (attempt === 3): shard 2 passes (shard 3 crash handled by wrapper below)
        return {
          status: 'completed',
          summary: 'shard 2 re-verified ok',
          outputFiles: [],
          coverage: { checkedFiles: ['crates/core/src/mod_07.rs'], checkedSymbols: ['f_7'] },
          findings: [],
        };
      }
      if (req.role === 'resolver') {
        if (req.attempt === 1) {
          if (req.prompt.includes('parity:s1:bug')) {
            const p1 = await readFile(join(req.cwd, 'crates/core/src/mod_01.rs'), 'utf-8');
            await writeTargetFile(req.cwd, 'crates/core/src/mod_01.rs', `// fixed s1\n${p1}`);
            return { status: 'completed', summary: 'r1', resolvedFindingIds: ['parity:s1:bug'], unresolvedFindingIds: [], };
          }
          const p14 = await readFile(join(req.cwd, 'crates/core/src/mod_14.rs'), 'utf-8');
          await writeTargetFile(req.cwd, 'crates/core/src/mod_14.rs', `// partial s3\n${p14}`);
          return { status: 'completed', summary: 'r1', resolvedFindingIds: [], unresolvedFindingIds: ['parity:s3:bug'], };
        }
        // Round-2 resolver edits both shard 3 (mod_14.rs) and previously untouched clean shard 2 (mod_07.rs)
        const p7 = await readFile(join(req.cwd, 'crates/core/src/mod_07.rs'), 'utf-8');
        const p14 = await readFile(join(req.cwd, 'crates/core/src/mod_14.rs'), 'utf-8');
        await writeTargetFile(req.cwd, 'crates/core/src/mod_07.rs', `// helper touched in s2\n${p7}`);
        await writeTargetFile(req.cwd, 'crates/core/src/mod_14.rs', `// fixed s3\n${p14}`);
        return { status: 'completed', summary: 'r2', resolvedFindingIds: ['parity:s3:bug'], unresolvedFindingIds: [], };
      }
      return { status: 'completed', summary: 'ok', outputFiles: [] };
    });

    const sandbox: SandboxExecutor = {
      confined: true,
      async exec(req) {
        if (req.profile === 'online-agent' && req.command === 'mock-agent') {
          const [role, , , attemptStr] = req.args ?? [];
          const attempt = Number(attemptStr ?? '1');
          const prompt = req.stdin ?? '';
          if (role === 'auditor' && attempt === 3 && prompt.includes('(3/3)')) {
            const list = shardsByAttempt.get(attempt) ?? [];
            list.push(3);
            shardsByAttempt.set(attempt, list);
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'CLI crashed during Round-2 shard-3 re-audit',
              durationMs: 10,
              timedOut: false,
            };
          }
        }
        return baseSandbox.exec(req);
      },
    };

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-reaudit-shard-crash-and-touched-clean',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 20 },
      ]),
      sandbox,
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    expect((shardsByAttempt.get(1) ?? []).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    expect((shardsByAttempt.get(2) ?? []).sort((a, b) => a - b)).toEqual([1, 3]);
    // Round-2 re-audit pulls in resolver-touched Shard 2 alongside Shard 3 while still skipping untouched resolved Shard 1
    expect((shardsByAttempt.get(3) ?? []).sort((a, b) => a - b)).toEqual([2, 3]);

    // Shard-3 crash (!launched.ok) preserves ONLY still-unresolved activeFindings (parity:s3:bug), never resurrecting parity:s1:bug
    const cert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    expect(cert?.status).toBe('provisional');
    expect(cert?.openAuditDebt?.map((f) => f.id)).toEqual(['parity:s3:bug']);
  });

  it.concurrent('retries only failed non-code Sweep-1 shards, excludes audit-error from code resolver, and checkpoints landed Phase 3B audit chunks to unit-wip', async () => {
    const root = await makeTempDir('stage3-partial-shard-retry-and-wip', 'disk');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'partial-shard-retry-demo',
      policy: { sourcePolicyCommand: replaySourcePolicyCommand },
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      verification: { sampleRate: 0, maxAuditRounds: 2 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir },
    });

    const sweepCallsByShard = new Map<number, number[]>();
    const resolverPrompts: string[] = [];
    let shard3FailsRemaining = 2; // Fails both Sweep-1 attempt 1 and targeted retry attempt 2
    const retryPrompts: string[] = [];
    let sawAuditWipCommitDuringReaudit = false;
    const { execFileSync } = await import('node:child_process');

    const baseSandbox = createMockSandbox(async (req) => {
      if (req.role === 'architect') {
        return {
          status: 'completed',
          summary: '1 unit',
          outputFiles: [],
          units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
          patterns: '# Patterns',
          boundaryContracts: [],
          risks: [],
        };
      }
      if (req.role === 'implementer') {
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
        };
      }
      if (req.role === 'auditor') {
        if (req.taskId) return passingTaskAudit;
        const shardNum = req.prompt.includes('(1/3)') ? 1 : req.prompt.includes('(2/3)') ? 2 : 3;
        const list = sweepCallsByShard.get(shardNum) ?? [];
        list.push(req.attempt);
        sweepCallsByShard.set(shardNum, list);

        // Sweep 1 (attempt 1): Shard 1 reports a code bug, Shard 2 is clean, Shard 3 crashes (handled in wrapper)
        if (req.attempt === 1 && shardNum === 1) {
          return {
            status: 'completed',
            summary: 'shard 1 bug',
            outputFiles: [],
            coverage: { checkedFiles: ['crates/core/src/mod_01.rs'], checkedSymbols: ['f_1'] },
            findings: [
              {
                id: 'parity:s1:bug',
                severity: 'critical',
                category: 'parity',
                message: 'shard 1 parity bug',
                filePath: 'crates/core/src/mod_01.rs',
                repairPaths: ['crates/core/src/mod_01.rs', 'crates/core/src/actions/mod.rs', 'crates/core/src/actions/parity_tests.rs', 'crates/core/src/dispatch_tests.rs'],
                line: 1,
              },
            ],
          };
        }
        if (req.attempt === 1 && shardNum === 2) {
          return {
            status: 'completed',
            summary: 'shard 2 clean',
            outputFiles: [],
            coverage: { checkedFiles: ['crates/core/src/mod_07.rs'], checkedSymbols: ['f_7'] },
            findings: [],
          };
        }
        // Round-1 re-audit (attempt 2): verify landed audit chunk was checkpointed to unit-wip before re-audit
        const wipRefs = execFileSync(
          'git',
          ['-C', targetDir, 'for-each-ref', '--format=%(refname) %(subject)', 'refs/aamf/'],
          { encoding: 'utf-8' },
        );
        if (wipRefs.includes('unit-gate-audit-resolver')) {
          sawAuditWipCommitDuringReaudit = true;
        }
        return {
          status: 'completed',
          summary: `shard ${shardNum} clean`,
          outputFiles: [],
          coverage: {
            checkedFiles: [shardNum === 1 ? 'crates/core/src/mod_01.rs' : 'crates/core/src/mod_14.rs'],
            checkedSymbols: ['f_1'],
          },
          findings: [],
          ...(shardNum === 1 && req.attempt === 2 ? { verdicts: [{ findingId: 'parity:s1:bug', status: 'confirmed-fixed', evidence: 'verified crates/core/src/mod_01.rs' }] } : {}),
        };
      }
      if (req.role === 'resolver') {
        resolverPrompts.push(req.prompt);
        const p1 = await readFile(join(req.cwd, 'crates/core/src/mod_01.rs'), 'utf-8');
        await writeTargetFile(req.cwd, 'crates/core/src/mod_01.rs', `// FIXED_S1\n${p1}`);
        // Create a #[cfg(test)]-only file wired via #[path] in a test module; finalizeScopedUnitEdit
        // must NOT overwrite actions/mod.rs with an unconditional `pub mod parity_tests;`.
        await writeTargetFile(req.cwd, 'crates/core/src/actions/mod.rs', 'pub fn run() {}\n');
        await writeTargetFile(req.cwd, 'crates/core/src/actions/parity_tests.rs', '#[test] fn parity() {}\n');
        await writeTargetFile(
          req.cwd,
          'crates/core/src/dispatch_tests.rs',
          '#[path = "actions/parity_tests.rs"]\nmod action_parity;\n',
        );
        return {
          status: 'completed',
          summary: 'fixed shard 1 parity bug',
          resolvedFindingIds: ['parity:s1:bug'],
          unresolvedFindingIds: [],
        };
      }
      return { status: 'completed', summary: 'ok', outputFiles: [] };
    });

    const sandbox: SandboxExecutor = {
      confined: true,
      async exec(req) {
        if (req.profile === 'online-agent' && req.command === 'mock-agent') {
          const [role, , , attemptStr] = req.args ?? [];
          const attempt = Number(attemptStr ?? '1');
          const prompt = req.stdin ?? '';
          if (role === 'auditor' && prompt.includes('(3/3)') && shard3FailsRemaining > 0) {
            retryPrompts.push(prompt);
            shard3FailsRemaining -= 1;
            const list = sweepCallsByShard.get(3) ?? [];
            list.push(attempt);
            sweepCallsByShard.set(3, list);
            return {
              exitCode: 0,
              stdout: 'missing audit trailer',
              stderr: '',
              durationMs: 10,
              timedOut: false,
            };
          }
        }
        return replaySourcePolicy(req) ?? baseSandbox.exec(req);
      },
    };

    const rt = new AamfRuntime(spec, {
      runId: 'run-partial-shard-retry-and-wip',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 20 },
      ]),
      sandbox,
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    const cert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    expect(cert?.status).toBe('certified');

    // Shard 2 was clean in Sweep 1 and untouched by resolver: MUST run only once (never retried with shard 3, never dragged into Round-1 re-audit!)
    expect(sweepCallsByShard.get(2)).toEqual([1]);
    // Shard 1 ran in Sweep 1 (attempt 1) + Round-1 re-audit (attempt 2), NOT retried during Sweep 1
    expect(sweepCallsByShard.get(1)).toEqual([1, 2]);
    // Shard 3 failed Sweep 1 attempt 1, retried alone at attempt 2, and then succeeded in Round-1 re-audit (attempt 2)
    expect(sweepCallsByShard.get(3)).toEqual([1, 2, 2]);
    expect(retryPrompts[1]).toBe(retryPrompts[0]);

    // Code resolver MUST receive only the code finding (parity:s1:bug), NEVER the provider audit-error!
    expect(resolverPrompts.length).toBe(1);
    expect(resolverPrompts[0]).toContain('parity:s1:bug');
    expect(resolverPrompts[0]).not.toContain('audit-error');
    expect(resolverPrompts[0]).not.toContain('missing audit trailer');

    // Landed Phase 3B audit chunk MUST be persisted to unit-wip before re-audit
    expect(sawAuditWipCommitDuringReaudit).toBe(true);

    // Resolver-owned module layout must be preserved (no injected `pub mod parity_tests;` in actions/mod.rs)
    const actionsMod = execFileSync(
      'git',
      ['-C', targetDir, 'show', `${cert!.commitOid}:crates/core/src/actions/mod.rs`],
      { encoding: 'utf-8' },
    );
    expect(actionsMod).not.toContain('parity_tests');
  });
});
