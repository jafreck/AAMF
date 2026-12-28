import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CheckResult, Dispatch, OraclePlan } from '../../src/contracts.ts';
import { MigrationPausedError } from '../../src/migration/services.ts';
import {
  oracleDigest,
  oracleManifestSchema,
  readOracleManifest,
  writeOracleManifest,
  type CertifyOptions,
  type CertifyReport,
  type OracleManifest,
  type OracleSourceProbe,
} from '../../src/oracle/index.ts';
import { database, migrate, rewind } from '../../src/run.ts';
import { queryRun, readFacts } from '../../src/state/read-model.ts';
import { FakeGit } from '../shared/fake-git.ts';
import { makeMultiUnitPlan, makeSource, makeSpec } from '../shared/fixtures.ts';

async function writeTargetFile(cwd: string, relPath: string, content: string) {
  const dest = join(cwd, relPath);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, content, 'utf8');
}

function makeOraclePlan(includeFailingGroup = false): OraclePlan {
  return {
    archetype: 'cli',
    runtime: 'node-esm',
    network: 'none',
    confinement: 'confined',
    boundaryMode: null,
    sourceBuild: null,
    targetContract: {
      summary: 'Expose sample CLI matching source outputs',
      entrypoint: 'sample-cli',
      boundaryMode: null,
      invariants: ['Preserve deterministic exit codes'],
      outOfScope: ['Interactive REPL'],
    },
    smokeScenario: {
      id: 'smoke-run',
      group: 'smoke',
      kind: 'cli',
      polarity: 'positive',
      sourceFiles: ['main.ts'],
      description: 'Runs smoke command',
      acceptanceCriteria: 'Exits 0 on source',
    },
    scenarioGroups: includeFailingGroup
      ? [{
          id: 'late-group',
          description: 'Optional late group',
          scenarios: [{ id: 'late-1', kind: 'cli', polarity: 'positive', sourceFiles: ['a.ts'], description: 'Late scenario' }],
        }]
      : [],
    normalizationRules: [],
  };
}

function makeOracleManifest(groups: string[]): OracleManifest {
  return oracleManifestSchema.parse({
    schemaVersion: 1,
    archetype: 'cli',
    summary: 'Fake auto oracle',
    verify: { command: 'node "$RAA_ORACLE_ASSETS/oracle.mjs" verify --target "$RAA_TARGET_PATH"', network: 'none', confinement: 'confined' },
    certify: { command: 'node "$RAA_ORACLE_ASSETS/oracle.mjs" certify --source "$RAA_SOURCE_PATH"', network: 'none', confinement: 'confined' },
    list: { command: 'node "$RAA_ORACLE_ASSETS/oracle.mjs" list --json' },
    targetContract: {
      summary: 'Expose sample CLI matching source outputs',
      entrypoint: 'sample-cli',
      boundaryMode: null,
      invariants: ['Preserve deterministic exit codes'],
      outOfScope: ['Interactive REPL'],
    },
    groups: groups.map(id => ({ id, gate: id === 'smoke' })),
    scenarios: [
      { id: 'smoke-run', group: 'smoke', kind: 'cli', polarity: 'positive', sourceFiles: ['main.ts'], description: 'Runs smoke command' },
    ],
  });
}

async function fakeCertify(oracleDir: string, options: CertifyOptions, ok: boolean): Promise<CertifyReport> {
  const manifest = await readOracleManifest(oracleDir);
  const digestValue = await oracleDigest(oracleDir);
  const unbuiltGroups = [...(options.unbuiltGroups ?? [])];
  const status = !ok ? 'failed' : unbuiltGroups.length > 0 ? 'partial' : 'certified';
  const provenance = {
    sourceFingerprint: options.sourceFingerprint ?? 'sha256:src',
    oracleDigest: digestValue,
    certification: {
      status: status as 'certified' | 'partial' | 'failed',
      certifiedAt: '2026-12-28T12:00:00Z',
      passedScenarios: ok ? manifest.scenarios.length : 0,
      totalScenarios: manifest.scenarios.length,
      unbuiltGroups,
      determinism: { checked: false, consistent: true },
      negativeControl: {
        absentTargetExitCode: 2,
        stubProbe: {
          applicable: true,
          garbageStubFailedIds: ['smoke-run'],
          garbageStubPassedIds: [],
          benignStubFailedIds: ['smoke-run'],
          benignStubPassedIds: [],
        },
      },
    },
  };
  const updated: OracleManifest = { ...manifest, provenance };
  if (options.writeProvenance !== false) await writeOracleManifest(oracleDir, updated);
  return {
    ok,
    oracleDir,
    manifest: updated,
    listed: updated.scenarios,
    hardIssues: ok ? [] : [{ gate: 'certify', message: 'failed' }],
    warnings: [],
    certifyExitCode: ok ? 0 : 1,
    certifyOutput: ok ? 'ok' : 'fail',
    records: [],
    capturedFiles: [],
    determinism: { checked: false, consistent: true },
    absentTargetExitCode: 2,
    stubProbe: provenance.certification.negativeControl.stubProbe,
    traceability: { entryPointsMapped: 1, entryPointsTotal: 1, modulesMapped: 1, modulesTotal: 1, unmappedModules: [] },
    provenance,
  };
}

describe('auto oracle bootstrap inside raa run', () => {
  it('supports --until oracle, syncs origin=oracle guidance, completes full run, and preserves oracle across rewind', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-oracle-'));
    try {
      const oracleDir = join(root, 'oracle');
      const spec = makeSpec(root, {
        target: {
          path: join(root, 'target'),
          language: 'javascript',
          oracle: { mode: 'auto', dir: oracleDir, review: false },
        },
      });
      await mkdir(spec.source.path, { recursive: true });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const migrationPlan = makeMultiUnitPlan();
      const git = new FakeGit('oracle-fi');
      let seenPlanGuidance: readonly string[] = [];

      const dispatch: Dispatch = async (assignment, env, accounting) => {
        const id = accounting.start('fake-model', `h:${assignment.workId}`);
        accounting.finish(id, { input: 200, output: 50, cost: 0.002 });
        if (assignment.job === 'oracle-plan') {
          return { status: 'pass', summary: 'planned oracle', findings: [], oraclePlan: makeOraclePlan(false) };
        }
        if (assignment.job === 'oracle-work') {
          await writeFile(join(env.cwd, 'oracle.mjs'), 'export const ok = true;\n', 'utf8');
          await writeOracleManifest(env.cwd, makeOracleManifest(['smoke']));
          return { status: 'pass', summary: 'built oracle', findings: [] };
        }
        if (assignment.job === 'plan') {
          seenPlanGuidance = assignment.guidance;
          return { status: 'pass', summary: 'planned migration', findings: [], plan: migrationPlan };
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = ${JSON.stringify(assignment.task!.id)};\n`);
          }
          return { status: 'pass', summary: 'task done', findings: [] };
        }
        return { status: 'pass', summary: 'ok', findings: [] };
      };

      const probe = async (): Promise<OracleSourceProbe> => ({
        sourceRoot: spec.source.path,
        sourceFingerprint: source.fingerprint,
        loreAvailable: true,
        overview: null,
        testFiles: [],
        fixtureFiles: [],
        idlFiles: [],
        installedTools: ['node'],
        runnability: { status: 'ok', detail: 'ok' },
      });

      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 2, output: 'OK' },
        { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 2, output: 'OK' },
        { name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 2, output: 'OK' },
      ];

      const adapters = {
        index: async () => source,
        dispatch,
        check,
        git,
        oracle: {
          probe,
          certify: (_s: typeof spec, _sig: AbortSignal, opts: CertifyOptions = {}) =>
            fakeCertify(opts.oracleDir!, opts, true),
        },
      };

      const cpOracle = await migrate(spec, 'run', 'oracle', new AbortController().signal, adapters);
      expect(cpOracle.name).toBe('oracle');
      expect(cpOracle.stage).toBe(0);
      expect(existsSync(join(oracleDir, 'oracle.manifest.json'))).toBe(true);

      const afterOracle = queryRun(database(spec), readFacts)!;
      expect(afterOracle.run.status).toBe('init');
      expect(afterOracle.run.oracleDigest).toMatch(/^sha256:/);
      expect(afterOracle.units).toHaveLength(0);
      expect(afterOracle.guidance.filter(g => g.origin === 'oracle').length).toBeGreaterThanOrEqual(3);
      expect(afterOracle.events.some(e => e.kind === 'oracle')).toBe(true);
      expect(afterOracle.attempts.some(a => a.kind === 'oracle-plan')).toBe(true);
      expect(afterOracle.attempts.some(a => a.kind === 'oracle-work')).toBe(true);
      expect(afterOracle.attempts.some(a => a.kind === 'oracle-certify')).toBe(true);

      const cpFinal = await migrate(spec, 'resume', 'final', new AbortController().signal, adapters);
      expect(cpFinal.name).toBe('final');
      expect(seenPlanGuidance.some(line => line.includes('Expose sample CLI matching source outputs'))).toBe(true);

      await rewind(spec, 'init', new AbortController().signal, { git });
      expect(existsSync(join(oracleDir, 'oracle.manifest.json'))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('pauses on partial oracle promotion when budgets.onExhausted is pause and resumes cleanly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-oracle-partial-'));
    try {
      const oracleDir = join(root, 'oracle');
      const spec = makeSpec(root, {
        budgets: { onExhausted: 'pause' },
        target: {
          path: join(root, 'target'),
          language: 'javascript',
          oracle: { mode: 'auto', dir: oracleDir, review: false, maxGroupAttempts: 1 },
        },
      });
      await mkdir(spec.source.path, { recursive: true });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const git = new FakeGit('oracle-partial');

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'oracle-plan') {
          return { status: 'pass', summary: 'plan', findings: [], oraclePlan: makeOraclePlan(true) };
        }
        if (assignment.job === 'oracle-work') {
          await writeFile(join(env.cwd, 'oracle.mjs'), 'export const ok = true;\n', 'utf8');
          await writeOracleManifest(env.cwd, makeOracleManifest(['smoke']));
          return { status: 'pass', summary: 'work', findings: [] };
        }
        if (assignment.job === 'plan') {
          return { status: 'pass', summary: 'migration plan', findings: [], plan: makeMultiUnitPlan() };
        }
        return { status: 'pass', summary: 'ok', findings: [] };
      };

      const adapters = {
        index: async () => source,
        dispatch,
        check: async (): Promise<CheckResult[]> => [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 1, output: 'OK' }],
        git,
        oracle: {
          probe: async (): Promise<OracleSourceProbe> => ({
            sourceRoot: spec.source.path,
            sourceFingerprint: source.fingerprint,
            loreAvailable: false,
            overview: null,
            testFiles: [],
            fixtureFiles: [],
            idlFiles: [],
            installedTools: ['node'],
            runnability: { status: 'ok', detail: 'ok' },
          }),
          certify: (_s: typeof spec, _sig: AbortSignal, opts: CertifyOptions = {}) =>
            fakeCertify(opts.oracleDir!, opts, !(opts.groups?.includes('late-group') ?? false)),
        },
      };

      await expect(migrate(spec, 'run', 'plan', new AbortController().signal, adapters)).rejects.toBeInstanceOf(
        MigrationPausedError,
      );
      const pausedFacts = queryRun(database(spec), readFacts)!;
      expect(pausedFacts.run.status).toBe('paused');
      expect(existsSync(join(oracleDir, 'oracle.manifest.json'))).toBe(true);

      const resumed = await migrate(spec, 'resume', 'plan', new AbortController().signal, adapters);
      expect(resumed.name).toBe('plan');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
