import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { replayDependencyGraphCommand, replayWorkspaceDependencyGraph } from '../../helpers/dependency-graphs.js';
import { replaySourcePolicy, replaySourcePolicyCommand } from '../../helpers/source-policy.js';
import { parseMigrationSpec, type CompilationUnitSpec } from '../../../src/spec/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { GitWorkspaceRepo, RunLedger } from '../../../src/workspace/index.js';
import { createKeyedFakeWorkspace } from '../../helpers/fake-git-workspace.js';
import { createTestResources, writeWorkspaceFile as writeTargetFile } from '../../helpers/test-resources.js';
import { MockAdapter, createFakeSourceIndex, createMockSandbox } from '../../helpers/runtime-regression-fixtures.js';
import { extractStage5ObligationIds, makeStage5ObligationVerdictResponse } from '../../helpers/stage4-5-harness.js';

const resources = createTestResources();
const fakeWs = createKeyedFakeWorkspace();
const makeTempDir = (label: string, storage: 'memory' | 'disk' = 'memory') =>
  resources.directory(storage, `edge-cases-${label}`);
afterAll(async () => {
  fakeWs.clear();
  await resources.cleanup();
});

describe('Native adoption and retry', () => {

  it('exercises cross-platform unverified build-profile obligation, adopt() via inline diff & patch file & failure rejection, and retry() invalid target + unit retry', async () => {
    const root = await makeTempDir('stage4-adopt-retry', 'disk');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int a(int x) { return x + 1; }\n');

    const foreignPlatform = process.platform === 'win32' ? 'linux' : 'win32';
    const spec = parseMigrationSpec({
      projectName: 'edge-s4-ar',
      source: {
        path: sourceDir,
        language: 'c',
        buildProfiles: [
          { name: 'host-default', platform: process.platform },
          { name: 'foreign-ci', platform: foreignPlatform },
        ],
        assets: [{ path: 'assets/config.ini', kind: 'config' }],
        entryPoints: ['src/a.c'],
      },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build', lint: 'mock-lint', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test',
          dependencyGraph: replayDependencyGraphCommand,
        },
      },
      verification: { sampleRate: 0 },
      policy: { allowExternalDependencies: false, sourcePolicyCommand: replaySourcePolicyCommand },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] },
    ];

    const offlineCommands: string[] = [];
    let reportStub = false;
    const sandbox = createMockSandbox(async (req) => {
      if (req.role === 'architect') {
        return {
          json: {
            status: 'completed',
            summary: 'plan',
            outputFiles: [],
            units,
            patterns: '# Patterns',
            boundaryContracts: [],
            risks: [],
          },
        };
      }
      if (req.role === 'implementer') {
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/a.rs',
          'pub fn a(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::a(1), 2); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'impl a',
            taskId: req.taskId!,
          },
        };
      }
      if (req.role === 'auditor') {
        const ids = extractStage5ObligationIds(req.prompt);
        if (ids.length > 0) return makeStage5ObligationVerdictResponse(ids, 'crates/u1/src/a.rs');
        return {
          json: {
            status: 'completed',
            summary: 'audit ok',
            outputFiles: [],
            coverage: { checkedFiles: ['crates/u1/src/a.rs'], checkedSymbols: ['a'] },
            findings: [],
          },
        };
      }
      if (req.role === 'e2e-tester') {
        await writeTargetFile(req.cwd, 'tests/e2e.rs', '#[test] fn e2e() { assert!(true); }\n');
        return {
          json: {
            status: 'completed',
            summary: 'e2e',
            outputFiles: ['tests/e2e.rs'],
          },
        };
      }
      if (req.role === 'doc-writer') {
        await writeTargetFile(req.cwd, 'README.md', '# Docs\n');
        return {
          json: {
            status: 'completed',
            summary: 'docs',
            outputFiles: ['README.md'],
          },
        };
      }
      return { json: { status: 'completed', summary: 'ok' } };
    }, async (req) => {
      if (req.profile === 'offline-verify') offlineCommands.push(req.command);
      const sourcePolicy = replaySourcePolicy(req, (_, check) =>
        reportStub && check.rule === 'stub' && check.paths.includes('crates/u1/src/a.rs')
          ? [{ id: 'broken-stub', path: 'crates/u1/src/a.rs', line: 1, message: 'Analyzer found a broken stub' }]
          : []);
      if (sourcePolicy) return sourcePolicy;
      return replayWorkspaceDependencyGraph(req, units.map(unit => unit.targetPath));
    });

    const rt = new AamfRuntime(spec, {
      runId: 'run-edge-s4',
      sandbox,
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/a.c', symbol: 'a' }]),
    });

    // Foreign build-profile obligation is marked unverified -> assuranceLevel is 'unverified'
    const res = await rt.run();
    expect(res.status).toBe('completed');
    expect(res.stage5?.assuranceLevel).toBe('unverified');
    expect(res.stage5?.report.obligations.unverifiedBuildProfiles.map((o) => o.subject)).toEqual([
      'foreign-ci',
    ]);

    // adopt() with invalid input throws cleanly
    await expect(rt.adopt('not-a-ref-or-patch')).rejects.toThrow(/neither a valid Git commit ref/);

    // adopt() with inline unified diff succeeds and records an 'adopted' safe point
    const inlinePatch = [
      'diff --git a/README.md b/README.md',
      '--- a/README.md',
      '+++ b/README.md',
      '@@ -1 +1,2 @@',
      ' # Docs',
      '+Adopted inline note',
      '',
    ].join('\n');
    const adoptRes1 = await rt.adopt(inlinePatch, { safePointName: 'adopted-inline', message: 'inline fix' });
    expect(adoptRes1.safePoint.kind).toBe('adopted');
    expect(adoptRes1.authoredDelta.modified).toContain('README.md');
    expect(adoptRes1.gateResults.find(result => result.gateName === 'source-policy')).toMatchObject({
      passed: true, treeOid: adoptRes1.treeOid,
      evidence: { sourcePolicyScope: 'workspace', request: { treeOid: adoptRes1.treeOid }, report: { analyzer: 'synthetic-source-policy-fixture' } },
    });
    expect(adoptRes1.gateResults.find(result => result.gateName === 'resolved-dependencies')).toMatchObject({
      passed: true, treeOid: adoptRes1.treeOid, evidence: { dependencyGraphStatus: 'verified', packageCount: 2 },
    });

    const git = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-edge-s4' });
    const headReader = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    const tip = headReader.getHead();
    headReader.close();
    const tipTree = await git.getCommitTree(tip);
    const manifestEntry = (await git.readTreeEntries(tipTree)).get('crates/u1/Cargo.toml')!;
    expect(manifestEntry).toBeDefined();
    const manifest = await git.readBlob(manifestEntry.oid);
    const manifestLines = manifest.split('\n');
    const trailingNewline = manifest.endsWith('\n');
    if (trailingNewline) manifestLines.pop();
    const lastLine = manifestLines.pop()!;
    const externalPatch = [
      'diff --git a/crates/u1/Cargo.toml b/crates/u1/Cargo.toml',
      '--- a/crates/u1/Cargo.toml',
      '+++ b/crates/u1/Cargo.toml',
      `@@ -1,${manifestLines.length + 1} +1,${manifestLines.length + 2} @@`,
      ...manifestLines.map((line) => ` ${line}`),
      `-${lastLine}`,
      ...(!trailingNewline ? ['\\ No newline at end of file'] : []),
      `+${lastLine}`,
      '+external = "1"',
      '',
    ].join('\n');
    offlineCommands.length = 0;
    await expect(rt.adopt(externalPatch)).rejects.toThrow(/external-deps-guard|External non-workspace dependency/);
    expect(offlineCommands).toEqual([]);

    // adopt() from patch file on disk that violates stub policy is REJECTED
    const badPatchPath = join(root, 'bad-stub.patch');
    await writeFile(
      badPatchPath,
      [
        'diff --git a/crates/u1/src/a.rs b/crates/u1/src/a.rs',
        '--- a/crates/u1/src/a.rs',
        '+++ b/crates/u1/src/a.rs',
        '@@ -1,2 +1,2 @@',
        '-pub fn a(x: i32) -> i32 { x + 1 }',
        '+pub fn a(_x: i32) -> i32 { todo!("broken stub") }',
        ' #[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::a(1), 2); } }',
        '',
      ].join('\n'),
      'utf-8',
    );
    reportStub = true;
    await expect(rt.adopt(badPatchPath)).rejects.toThrow(/Adopt rejected.*Analyzer found a broken stub/);
    reportStub = false;

    // retry() with nonexistent target throws
    await expect(rt.retry('does-not-exist')).rejects.toThrow(/matches neither a task nor a unit/);

    // retry() targeting unit `u1` with guidance + model override re-executes `u1`
    const retryUnitRes = await rt.retry('u1', {
      guidance: 'Ensure overflow safety',
      model: 'claude-opus-4.5',
    });
    expect(retryUnitRes.status).toBe('completed');
    if (retryUnitRes.status === 'completed') {
      expect(retryUnitRes.invalidatedTaskIds.length).toBeGreaterThan(0);
    }
  });
});
