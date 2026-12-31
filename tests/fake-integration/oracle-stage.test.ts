import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.ts';
import type { CheckResult, Dispatch, Plan } from '../../src/contracts.ts';
import { computeOracleDigest, readOracleMetadata, writeOracleMetadata, type OracleMetadata } from '../../src/oracle/index.ts';
import { database, migrate, rewind } from '../../src/run.ts';
import { queryRun, readFacts } from '../../src/state/read-model.ts';
import { FakeGit } from '../shared/fake-git.ts';
import { makeMultiUnitPlan, makeSource } from '../shared/fixtures.ts';

async function writeRelFile(cwd: string, relPath: string, content: string) {
  const dest = join(cwd, relPath);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, content, 'utf8');
}

function makeManagedOracleSpec(root: string, overrides: Record<string, unknown> = {}) {
  return parseConfig({
    name: 'oracle-stage-demo',
    stateDir: join(root, 'state'),
    source: {
      path: join(root, 'src'),
      languages: ['typescript'],
      entryPoints: ['main.ts'],
    },
    target: {
      path: join(root, 'out'),
      language: 'javascript',
      oracle: {
        dir: join(root, 'oracle'),
        auto: true,
        language: 'typescript',
        ...(typeof overrides.oracle === 'object' && overrides.oracle !== null ? overrides.oracle : {}),
      },
    },
    agents: { concurrency: 4 },
    ...(overrides.review ? { checks: { review: overrides.review } } : {}),
  }, root);
}

function makeOraclePlan(): Plan {
  return {
    architecture: 'Differential Node runner with smoke, math, and io suites',
    skippedSources: [],
    units: [
      {
        id: 'oracle-smoke',
        root: 'suites/smoke',
        contract: 'Smoke parity across main.ts',
        dependsOn: [],
        sources: ['main.ts'],
        tasks: [
          {
            id: 'oracle-smoke-run',
            description: 'Smoke scenario',
            sources: ['main.ts'],
            paths: ['suites/smoke/smoke.mjs'],
            dependsOn: [],
          },
        ],
      },
      {
        id: 'oracle-math',
        root: 'suites/math',
        contract: 'Math parity across a.ts and b.ts',
        dependsOn: ['oracle-smoke'],
        sources: ['a.ts', 'b.ts'],
        tasks: [
          {
            id: 'oracle-math-cases',
            description: 'Math scenarios',
            sources: ['a.ts', 'b.ts'],
            paths: ['suites/math/cases.mjs'],
            dependsOn: [],
          },
        ],
      },
      {
        id: 'oracle-io',
        root: 'suites/io',
        contract: 'IO parity across c.ts and main.ts',
        dependsOn: ['oracle-smoke'],
        sources: ['c.ts', 'main.ts'],
        tasks: [
          {
            id: 'oracle-io-cases',
            description: 'IO scenarios',
            sources: ['c.ts', 'main.ts'],
            paths: ['suites/io/cases.mjs'],
            dependsOn: [],
          },
        ],
      },
    ],
  };
}

function makeOracleMetadataFixture(): OracleMetadata {
  return {
    schemaVersion: 1,
    command: 'node $RAA_ORACLE_DIR/runner.mjs',
    network: 'none',
    confinement: 'confined',
    targetContract: {
      summary: 'Deterministic ESM module parity contract',
      entrypoint: 'src/app/main.js',
      boundary: 'library-harness',
      invariants: ['Exports match source behavior exactly'],
      outOfScope: [],
    },
    suites: [
      { id: 'oracle-smoke', root: 'suites/smoke', description: 'Smoke suite', sources: ['main.ts'], communities: [] },
      { id: 'oracle-math', root: 'suites/math', description: 'Math suite', sources: ['a.ts', 'b.ts'], communities: [] },
      { id: 'oracle-io', root: 'suites/io', description: 'IO suite', sources: ['c.ts', 'main.ts'], communities: [] },
    ],
  };
}

describe('unified oracle stage integration', () => {
  it('runs --until oracle with concurrent Cadre DAG suite execution, full certify, review, and strict Git isolation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-oracle-until-'));
    try {
      const spec = makeManagedOracleSpec(root);
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const targetGit = new FakeGit('target-run');
      const oracleGit = new FakeGit('oracle-run');
      const oraclePlan = makeOraclePlan();

      let activeParallelSuites = 0;
      let peakParallelSuites = 0;
      let arrivedCount = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>(resolveBarrier => {
        releaseBarrier = resolveBarrier;
      });
      const seenOracleReviews: string[] = [];

      const dispatch: Dispatch = async (assignment, env, accounting) => {
        const inv = accounting.start('fake-model', `hash:${assignment.workId}`);
        accounting.finish(inv, { input: 200, output: 50, cost: 0.005 });
        expect(assignment.workflow).toBe('oracle');

        if (assignment.job === 'plan') {
          return { status: 'pass', summary: 'Planned oracle suites', findings: [], plan: oraclePlan };
        }
        if (assignment.job === 'scaffold') {
          await writeRelFile(env.cwd, 'runner.mjs', 'export const runner = true;\n');
          await writeOracleMetadata(env.cwd, makeOracleMetadataFixture());
          return { status: 'pass', summary: 'Scaffolded oracle spine', findings: [] };
        }
        if (assignment.job === 'task') {
          if (assignment.unit?.id === 'oracle-math' || assignment.unit?.id === 'oracle-io') {
            activeParallelSuites += 1;
            peakParallelSuites = Math.max(peakParallelSuites, activeParallelSuites);
            arrivedCount += 1;
            if (arrivedCount === 2) releaseBarrier();
            await barrier;
            activeParallelSuites -= 1;
          }
          for (const file of assignment.scope) {
            await writeRelFile(env.cwd, file, `export const suite = ${JSON.stringify(assignment.task!.id)};\n`);
          }
          return { status: 'pass', summary: `Built ${assignment.task!.id}`, findings: [] };
        }
        if (assignment.job === 'review') {
          seenOracleReviews.push(assignment.workId);
          return { status: 'pass', summary: 'Oracle review passed', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const oracleCheck = async (): Promise<CheckResult[]> => [
        { name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 4, output: 'Certified' },
      ];

      const cp = await migrate(spec, 'run', 'oracle', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check: async () => [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 1, output: 'OK' }],
        oracleCheck,
        git: targetGit,
        oracleGit,
      });

      expect(cp.name).toBe('oracle');
      expect(cp.stage).toBe(1);
      expect(cp.repo).toBe('oracle');
      expect(peakParallelSuites).toBe(2);
      expect(seenOracleReviews).toContain('oracle:review:1');

      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.run.oracleDigest).toBeTruthy();
      expect(facts.units.filter(u => u.stage === 'oracle')).toHaveLength(3);
      expect(facts.units.filter(u => u.stage === 'migration')).toHaveLength(0);
      expect(facts.attempts.some(a => a.scope === 'oracle' && a.kind === 'plan')).toBe(true);
      expect(facts.attempts.some(a => a.scope === 'oracle-unit' && a.unitId === 'oracle-math')).toBe(true);
      expect(facts.guidance.some(g => g.origin === 'oracle')).toBe(true);
      const oracleEvent = facts.events.find(e => e.kind === 'oracle');
      expect(oracleEvent?.detail).toMatchObject({ action: 'built', suites: 3 });

      const targetInitial = await targetGit.initial();
      expect(targetGit.readFiles(targetInitial.commit)).toEqual({});
      const materialized = await readOracleMetadata(join(root, 'oracle'));
      expect(materialized.provenance?.status).toBe('certified');
      expect(materialized.provenance?.sourceFingerprint).toBe(source.fingerprint);
      expect(materialized.provenance?.oracleDigest).toBe(facts.run.oracleDigest);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs full pipeline passing origin=oracle guidance to migration agents while keeping target Git free of oracle files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-oracle-full-'));
    try {
      const spec = makeManagedOracleSpec(root, { review: 'none' });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const targetGit = new FakeGit('target-full');
      const oracleGit = new FakeGit('oracle-full');
      const oraclePlan = makeOraclePlan();
      const migrationPlan = makeMultiUnitPlan();
      let migrationPlanGuidance: readonly string[] = [];
      let migrationTaskGuidance: readonly string[] = [];
      let finalWorkspaceCheckedOracle = false;

      const dispatch: Dispatch = async (assignment, env, accounting) => {
        const inv = accounting.start('fake-model', `hash:${assignment.workId}`);
        accounting.finish(inv, { input: 100, output: 25, cost: 0.002 });

        if (assignment.workflow === 'oracle') {
          if (assignment.job === 'plan') {
            return { status: 'pass', summary: 'Oracle planned', findings: [], plan: oraclePlan };
          }
          if (assignment.job === 'scaffold') {
            await writeRelFile(env.cwd, 'runner.mjs', 'export const runner = true;\n');
            await writeOracleMetadata(env.cwd, makeOracleMetadataFixture());
            return { status: 'pass', summary: 'Oracle spine', findings: [] };
          }
          if (assignment.job === 'task') {
            for (const file of assignment.scope) {
              await writeRelFile(env.cwd, file, `export const suite = ${JSON.stringify(assignment.task!.id)};\n`);
            }
            return { status: 'pass', summary: 'Oracle task', findings: [] };
          }
          return { status: 'pass', summary: 'OK', findings: [] };
        }

        if (assignment.job === 'plan') {
          migrationPlanGuidance = assignment.guidance;
          return { status: 'pass', summary: 'Migration planned', findings: [], plan: migrationPlan };
        }
        if (assignment.job === 'scaffold') {
          await writeRelFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Migration scaffold', findings: [] };
        }
        if (assignment.job === 'task') {
          migrationTaskGuidance = assignment.guidance;
          for (const file of assignment.scope) {
            await writeRelFile(env.cwd, file, `export const migrated = ${JSON.stringify(assignment.task!.id)};\n`);
          }
          return { status: 'pass', summary: 'Migration task', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const finalCp = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check: async req => {
          if (req.scope === 'workspace' && req.includeOracle) {
            finalWorkspaceCheckedOracle = true;
            return [
              { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 2, output: 'OK' },
              { name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 3, output: 'Oracle passed' },
            ];
          }
          return [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 2, output: 'OK' }];
        },
        oracleCheck: async () => [
          { name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 2, output: 'Certified' },
        ],
        git: targetGit,
        oracleGit,
      });

      expect(finalCp.name).toBe('final');
      expect(finalCp.stage).toBe(5);
      expect(finalWorkspaceCheckedOracle).toBe(true);
      expect(migrationPlanGuidance.some(line => line.includes('Deterministic ESM module parity contract'))).toBe(true);
      expect(migrationTaskGuidance.some(line => line.includes('Exports match source behavior exactly'))).toBe(true);

      const targetFiles = Object.keys(targetGit.readFiles(finalCp.commit));
      expect(targetFiles).not.toContain('oracle.json');
      expect(targetFiles.some(file => file.startsWith('suites/'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reuses a fresh certified oracle with zero LLM calls, re-certifies stale edits without LLM, and preserves oracle on rewind plan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-oracle-reuse-'));
    try {
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const oracleDir = join(root, 'oracle');
      await mkdir(oracleDir, { recursive: true });
      await writeRelFile(oracleDir, 'runner.mjs', 'export const v = 1;\n');
      const meta = makeOracleMetadataFixture();
      await writeOracleMetadata(oracleDir, meta);
      const initialDigest = await computeOracleDigest(oracleDir);
      await writeOracleMetadata(oracleDir, {
        ...meta,
        provenance: {
          sourceFingerprint: source.fingerprint,
          oracleDigest: initialDigest,
          certifiedAt: '2026-01-01T00:00:00.000Z',
          status: 'certified',
          negativeControlExitCode: 1,
          traceability: {
            mappedCommunities: 0,
            totalCommunities: 0,
            mappedEntryPoints: 1,
            totalEntryPoints: 1,
            unmappedCommunities: [],
          },
        },
      });

      const spec1 = parseConfig({
        name: 'reuse-run',
        stateDir: join(root, 'state1'),
        source: { path: join(root, 'src'), languages: ['typescript'], entryPoints: ['main.ts'] },
        target: {
          path: join(root, 'out1'),
          language: 'javascript',
          oracle: { dir: oracleDir, auto: true },
        },
        checks: { review: 'none' },
      }, root);

      let oracleAgentCalls = 0;
      const migrationPlan = makeMultiUnitPlan();
      const targetGit1 = new FakeGit('reuse-target');
      const oracleGit1 = new FakeGit('reuse-oracle');
      const cp1 = await migrate(spec1, 'run', 'plan', new AbortController().signal, {
        index: async () => source,
        dispatch: async (assignment, _env, accounting) => {
          const inv = accounting.start('fake', assignment.workId);
          accounting.finish(inv, { input: 50, output: 10 });
          if (assignment.workflow === 'oracle') {
            oracleAgentCalls += 1;
            throw new Error('Unexpected oracle LLM call during reuse');
          }
          return { status: 'pass', summary: 'Planned', findings: [], plan: migrationPlan };
        },
        check: async () => [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 1, output: 'OK' }],
        git: targetGit1,
        oracleGit: oracleGit1,
      });

      expect(cp1.name).toBe('plan');
      expect(oracleAgentCalls).toBe(0);
      const facts1 = queryRun(database(spec1), readFacts)!;
      expect(facts1.run.oracleDigest).toBe(initialDigest);
      expect(facts1.events.find(e => e.kind === 'oracle')?.detail).toMatchObject({ action: 'reused' });

      const rewindRes = await rewind(spec1, 'plan', new AbortController().signal, {
        git: targetGit1,
        oracleGit: oracleGit1,
      });
      expect(rewindRes.target).toBe('plan');
      const afterRewind = queryRun(database(spec1), readFacts)!;
      expect(afterRewind.run.oracleDigest).toBe(initialDigest);
      expect(afterRewind.checkpoints.some(c => c.name === 'oracle')).toBe(true);

      await writeRelFile(oracleDir, 'runner.mjs', 'export const v = 2;\n');
      const spec2 = parseConfig({
        name: 'recert-run',
        stateDir: join(root, 'state2'),
        source: { path: join(root, 'src'), languages: ['typescript'], entryPoints: ['main.ts'] },
        target: {
          path: join(root, 'out2'),
          language: 'javascript',
          oracle: { dir: oracleDir, auto: 'certify-only' },
        },
        checks: { review: 'none' },
      }, root);

      let recertCalls = 0;
      const cp2 = await migrate(spec2, 'run', 'oracle', new AbortController().signal, {
        index: async () => source,
        dispatch: async () => {
          throw new Error('Unexpected LLM call during zero-LLM recertification');
        },
        check: async () => [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 1, output: 'OK' }],
        certifyOracle: async (_spec, opts) => {
          recertCalls += 1;
          const nextDigest = await computeOracleDigest(opts.oracleDir);
          const current = await readOracleMetadata(opts.oracleDir);
          const updated = {
            ...current,
            provenance: {
              sourceFingerprint: opts.sourceFingerprint ?? source.fingerprint,
              oracleDigest: nextDigest,
              certifiedAt: '2026-01-02T00:00:00.000Z',
              status: 'certified' as const,
              negativeControlExitCode: 2,
              traceability: {
                mappedCommunities: 0,
                totalCommunities: 0,
                mappedEntryPoints: 1,
                totalEntryPoints: 1,
                unmappedCommunities: [],
              },
            },
          };
          await writeOracleMetadata(opts.oracleDir, updated);
          return {
            passed: true,
            oracleDigest: nextDigest,
            negativeControlExitCode: 2,
            traceability: updated.provenance.traceability,
            checks: [{ name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'Certified' }],
            metadata: updated,
          };
        },
        git: new FakeGit('recert-target'),
        oracleGit: new FakeGit('recert-oracle'),
      });

      expect(cp2.name).toBe('oracle');
      expect(recertCalls).toBe(1);
      const facts2 = queryRun(database(spec2), readFacts)!;
      expect(facts2.events.find(e => e.kind === 'oracle')?.detail).toMatchObject({ action: 'recertified' });
      expect(facts2.run.oracleDigest).not.toBe(initialDigest);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resumes an interrupted oracle stage without redoing completed oracle suites', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-oracle-resume-'));
    try {
      const spec = makeManagedOracleSpec(root, { review: 'none' });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const targetGit = new FakeGit('resume-target');
      const oracleGit = new FakeGit('resume-oracle');
      const oraclePlan = makeOraclePlan();
      const executedTasks: string[] = [];
      const firstController = new AbortController();

      const makeDispatch = (abortOnIo: boolean): Dispatch => async (assignment, env, accounting) => {
        const inv = accounting.start('fake', assignment.workId);
        accounting.finish(inv, { input: 50, output: 10 });
        if (assignment.job === 'plan') {
          return { status: 'pass', summary: 'Planned', findings: [], plan: oraclePlan };
        }
        if (assignment.job === 'scaffold') {
          await writeRelFile(env.cwd, 'runner.mjs', 'export const runner = true;\n');
          await writeOracleMetadata(env.cwd, makeOracleMetadataFixture());
          return { status: 'pass', summary: 'Spine', findings: [] };
        }
        if (assignment.job === 'task') {
          const taskId = assignment.task!.id;
          if (abortOnIo && taskId === 'oracle-io-cases') {
            firstController.abort(new Error('Simulated mid-suite interruption'));
            firstController.signal.throwIfAborted();
          }
          executedTasks.push(taskId);
          for (const file of assignment.scope) {
            await writeRelFile(env.cwd, file, `export const suite = ${JSON.stringify(taskId)};\n`);
          }
          return { status: 'pass', summary: `Done ${taskId}`, findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const oracleCheck = async (): Promise<CheckResult[]> => [
        { name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 2, output: 'Certified' },
      ];

      await expect(migrate(spec, 'run', 'oracle', firstController.signal, {
        index: async () => source,
        dispatch: makeDispatch(true),
        check: async () => [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 1, output: 'OK' }],
        oracleCheck,
        git: targetGit,
        oracleGit,
      })).rejects.toThrow();

      expect(executedTasks).toContain('oracle-smoke-run');
      const smokeExecCountBeforeResume = executedTasks.filter(id => id === 'oracle-smoke-run').length;

      const resumed = await migrate(spec, 'resume', 'oracle', new AbortController().signal, {
        index: async () => source,
        dispatch: makeDispatch(false),
        check: async () => [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 1, output: 'OK' }],
        oracleCheck,
        git: targetGit,
        oracleGit,
      });

      expect(resumed.name).toBe('oracle');
      expect(executedTasks.filter(id => id === 'oracle-smoke-run')).toHaveLength(smokeExecCountBeforeResume);
      expect(executedTasks).toContain('oracle-io-cases');
      expect(executedTasks).toContain('oracle-math-cases');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
