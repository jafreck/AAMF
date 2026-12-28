import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import type { Dispatch, OraclePlan } from '../../../src/contracts.ts';
import {
  ensureOracle,
  generateOracle,
  oracleDigest,
  OracleGenerationError,
  oracleManifestSchema,
  readOracleManifest,
  refineOracle,
  writeOracleManifest,
  type CertifyOptions,
  type CertifyReport,
  type OracleManifest,
  type OracleSourceProbe,
} from '../../../src/oracle/index.ts';

function makePlan(): OraclePlan {
  return {
    archetype: 'cli',
    runtime: 'node-esm',
    network: 'none',
    confinement: 'confined',
    boundaryMode: null,
    sourceBuild: null,
    targetContract: {
      summary: 'Expose demo CLI binary',
      entrypoint: 'demo',
      boundaryMode: null,
      invariants: ['Print uppercase stdout'],
      outOfScope: ['Interactive TTY'],
    },
    smokeScenario: {
      id: 'smoke-basic',
      group: 'smoke',
      kind: 'cli',
      polarity: 'positive',
      sourceFiles: ['src/main.ts'],
      description: 'Runs smoke check',
      acceptanceCriteria: 'Exit 0 on source',
    },
    scenarioGroups: [
      {
        id: 'core',
        description: 'Core behavior',
        file: 'scenarios/core.mjs',
        scenarios: [{ id: 'core-upper', kind: 'cli', polarity: 'positive', sourceFiles: ['src/main.ts'], description: 'Uppercases input' }],
      },
      {
        id: 'faults',
        description: 'Fault scenarios',
        file: 'scenarios/faults.mjs',
        scenarios: [{ id: 'fault-bad-flag', kind: 'error', polarity: 'negative', sourceFiles: ['src/main.ts'], description: 'Rejects bad flag' }],
      },
    ],
    normalizationRules: ['Trim trailing CR'],
  };
}

function makeManifest(groups: string[]): OracleManifest {
  const scenarios = [
    { id: 'smoke-basic', group: 'smoke', kind: 'cli', polarity: 'positive' as const, sourceFiles: ['src/main.ts'], description: 'Runs smoke check' },
    ...(groups.includes('core')
      ? [{ id: 'core-upper', group: 'core', kind: 'cli', polarity: 'positive' as const, sourceFiles: ['src/main.ts'], description: 'Uppercases input' }]
      : []),
    ...(groups.includes('faults')
      ? [{ id: 'fault-bad-flag', group: 'faults', kind: 'error', polarity: 'negative' as const, sourceFiles: ['src/main.ts'], description: 'Rejects bad flag' }]
      : []),
  ];
  return oracleManifestSchema.parse({
    schemaVersion: 1,
    archetype: 'cli',
    summary: `Demo oracle (${groups.join(',')})`,
    verify: { command: 'node "$RAA_ORACLE_ASSETS/oracle.mjs" verify --target "$RAA_TARGET_PATH"', network: 'none', confinement: 'confined' },
    certify: { command: 'node "$RAA_ORACLE_ASSETS/oracle.mjs" certify --source "$RAA_SOURCE_PATH"', network: 'none', confinement: 'confined' },
    list: { command: 'node "$RAA_ORACLE_ASSETS/oracle.mjs" list --json' },
    targetContract: {
      summary: 'Expose demo CLI binary',
      entrypoint: 'demo',
      boundaryMode: null,
      invariants: ['Print uppercase stdout'],
      outOfScope: ['Interactive TTY'],
    },
    groups: groups.map(id => ({ id, file: `scenarios/${id}.mjs`, ...(id === 'smoke' ? { gate: true } : {}) })),
    scenarios,
  });
}

function fakeProbe(sourceRoot: string, status: 'ok' | 'cold-cache' = 'ok'): () => Promise<OracleSourceProbe> {
  return async () => ({
    sourceRoot,
    sourceFingerprint: 'sha256:source-fp-1',
    loreAvailable: false,
    overview: null,
    testFiles: ['tests/basic.test.ts'],
    fixtureFiles: [],
    idlFiles: [],
    installedTools: ['node'],
    runnability: status === 'ok'
      ? { status: 'ok', detail: 'ok' }
      : { status: 'cold-cache', detail: 'offline cache miss', remediation: 'Warm cache' },
  });
}

async function buildFakeCertifyReport(
  oracleDir: string,
  options: CertifyOptions,
  ok: boolean,
): Promise<CertifyReport> {
  const manifest = await readOracleManifest(oracleDir);
  const digestValue = await oracleDigest(oracleDir);
  const unbuiltGroups = [...(options.unbuiltGroups ?? [])];
  const status = !ok ? 'failed' : unbuiltGroups.length > 0 ? 'partial' : 'certified';
  const provenance = {
    sourceFingerprint: options.sourceFingerprint ?? 'sha256:source-fp-1',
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
          garbageStubFailedIds: manifest.scenarios.filter(s => s.polarity === 'positive').map(s => s.id),
          garbageStubPassedIds: [],
          benignStubFailedIds: manifest.scenarios.filter(s => s.polarity === 'positive').map(s => s.id),
          benignStubPassedIds: manifest.scenarios.filter(s => s.polarity === 'negative').map(s => s.id),
        },
      },
    },
  };
  const updated: OracleManifest = { ...manifest, provenance };
  if (options.writeProvenance !== false) {
    await writeOracleManifest(oracleDir, updated);
  }
  return {
    ok,
    oracleDir,
    manifest: updated,
    listed: updated.scenarios,
    hardIssues: ok ? [] : [{ gate: 'certify', message: 'synthetic certify failure' }],
    warnings: [],
    certifyExitCode: ok ? 0 : 1,
    certifyOutput: ok ? 'ok' : 'fail',
    records: [],
    capturedFiles: [],
    determinism: { checked: false, consistent: true },
    absentTargetExitCode: 2,
    stubProbe: provenance.certification.negativeControl.stubProbe,
    traceability: { entryPointsMapped: 0, entryPointsTotal: 0, modulesMapped: 0, modulesTotal: 0, unmappedModules: [] },
    provenance,
  };
}

describe('spine-first oracle generator, refine, and ensureOracle', () => {
  it('runs spine -> incremental groups -> review repair -> atomic promotion without touching run.db', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-oracle-gen-ok-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const oracleDir = join(root, 'oracle');
      const stateDir = join(root, 'state');
      await mkdir(sourceDir, { recursive: true });
      await writeFile(join(sourceDir, 'main.ts'), 'export const x = 1;\n', 'utf8');
      const spec = parseConfig({
        name: 'demo',
        stateDir,
        source: { path: sourceDir, languages: ['typescript'] },
        target: { path: targetDir, language: 'javascript', oracle: { mode: 'auto', dir: oracleDir } },
      }, root);

      let reviewCalls = 0;
      const builtGroups: string[] = [];
      const dispatch: Dispatch = async (assignment, env, accounting) => {
        const id = accounting.start('fake', `h:${assignment.workId}:${assignment.attempt}`);
        accounting.finish(id, { input: 100, output: 50, cost: 0.001 });
        if (assignment.job === 'oracle-plan') {
          return { status: 'pass', summary: 'planned', findings: [], oraclePlan: makePlan() };
        }
        if (assignment.job === 'oracle-work') {
          const phase = assignment.details?.phase;
          if (phase === 'spine') {
            builtGroups.splice(0, builtGroups.length, 'smoke');
            await writeFile(join(env.cwd, 'oracle.mjs'), '// spine\n', 'utf8');
            await writeOracleManifest(env.cwd, makeManifest(builtGroups));
          } else if (phase === 'group') {
            const group = assignment.details?.group as { id: string };
            builtGroups.push(group.id);
            await writeFile(join(env.cwd, `group-${group.id}.txt`), group.id, 'utf8');
            await writeOracleManifest(env.cwd, makeManifest(builtGroups));
          } else if (phase === 'review-repair') {
            await writeFile(join(env.cwd, 'repaired.txt'), 'fixed\n', 'utf8');
          }
          return { status: 'pass', summary: `done ${String(phase)}`, findings: [] };
        }
        if (assignment.job === 'oracle-review') {
          reviewCalls += 1;
          if (reviewCalls === 1) {
            return {
              status: 'failed',
              summary: 'Tighten assertion',
              findings: [{ id: 'shallow', message: 'Check stdout payload', paths: ['oracle.mjs'], severity: 'major' }],
            };
          }
          return { status: 'pass', summary: 'Approved', findings: [] };
        }
        return { status: 'pass', summary: 'ok', findings: [] };
      };

      const report = await generateOracle(spec, new AbortController().signal, {
        dispatch,
        probe: fakeProbe(sourceDir),
        certify: (_s, _sig, opts = {}) => buildFakeCertifyReport(opts.oracleDir!, opts, true),
      }, { skipIndex: true });

      expect(report.status).toBe('certified');
      expect(report.reviewRounds).toBe(2);
      expect(report.unbuiltGroups).toEqual([]);
      expect(existsSync(join(oracleDir, 'oracle.manifest.json'))).toBe(true);
      expect(existsSync(join(oracleDir, 'repaired.txt'))).toBe(true);
      expect(existsSync(join(stateDir, 'run.db'))).toBe(false);
      expect((await readdir(join(stateDir, 'oracle-logs'))).length).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('promotes certified groups as partial when a late group exhausts budget, and fails without promoting if spine fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-oracle-gen-partial-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const oracleDir = join(root, 'oracle');
      const stateDir = join(root, 'state');
      await mkdir(sourceDir, { recursive: true });
      const spec = parseConfig({
        name: 'demo',
        stateDir,
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          oracle: { mode: 'auto', dir: oracleDir, review: false, maxSpineAttempts: 2, maxGroupAttempts: 2 },
        },
      }, root);

      await expect(generateOracle(spec, new AbortController().signal, {
        dispatch: async assignment => {
          if (assignment.job === 'oracle-plan') return { status: 'pass', summary: 'plan', findings: [], oraclePlan: makePlan() };
          return { status: 'failed', summary: 'broken spine', findings: [] };
        },
        probe: fakeProbe(sourceDir),
        certify: (_s, _sig, opts = {}) => buildFakeCertifyReport(opts.oracleDir!, opts, false),
      }, { skipIndex: true })).rejects.toMatchObject({ code: 'SPINE_FAILED' });
      expect(existsSync(oracleDir)).toBe(false);

      await expect(generateOracle(spec, new AbortController().signal, {
        dispatch: async () => ({ status: 'pass', summary: 'unused', findings: [] }),
        probe: fakeProbe(sourceDir, 'cold-cache'),
      }, { skipIndex: true })).rejects.toMatchObject({ code: 'SOURCE_UNRUNNABLE' });

      const dispatchPartial: Dispatch = async (assignment, env) => {
        if (assignment.job === 'oracle-plan') {
          return { status: 'pass', summary: 'planned', findings: [], oraclePlan: makePlan() };
        }
        const phase = assignment.details?.phase;
        if (phase === 'spine') {
          await writeFile(join(env.cwd, 'oracle.mjs'), 'spine\n', 'utf8');
          await writeOracleManifest(env.cwd, makeManifest(['smoke']));
          return { status: 'pass', summary: 'spine', findings: [] };
        }
        if (phase === 'group') {
          const group = assignment.details?.group as { id: string };
          if (group.id === 'core') {
            await writeFile(join(env.cwd, 'core.mjs'), 'core\n', 'utf8');
            await writeOracleManifest(env.cwd, makeManifest(['smoke', 'core']));
            return { status: 'pass', summary: 'core', findings: [] };
          }
          await writeFile(join(env.cwd, 'broken-faults.mjs'), 'broken\n', 'utf8');
          await writeOracleManifest(env.cwd, makeManifest(['smoke', 'core', 'faults']));
          return { status: 'pass', summary: 'faults attempt', findings: [] };
        }
        return { status: 'pass', summary: 'ok', findings: [] };
      };

      const partial = await generateOracle(spec, new AbortController().signal, {
        dispatch: dispatchPartial,
        probe: fakeProbe(sourceDir),
        certify: (_s, _sig, opts = {}) => {
          const isFaults = opts.groups?.includes('faults') ?? false;
          return buildFakeCertifyReport(opts.oracleDir!, opts, !isFaults);
        },
      }, { skipIndex: true });

      expect(partial.status).toBe('partial');
      expect(partial.unbuiltGroups).toHaveLength(1);
      expect(partial.unbuiltGroups[0]!.id).toBe('faults');
      expect(existsSync(join(oracleDir, 'core.mjs'))).toBe(true);
      expect(existsSync(join(oracleDir, 'broken-faults.mjs'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('backs up existing oracle on refine and handles fresh, edited, and disabled certifyOnStale in ensureOracle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-oracle-refine-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const oracleDir = join(root, 'oracle');
      const stateDir = join(root, 'state');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(oracleDir, { recursive: true });
      await writeFile(join(oracleDir, 'oracle.mjs'), 'v1\n', 'utf8');
      await writeFile(join(oracleDir, 'user-note.txt'), 'keep me\n', 'utf8');
      await writeOracleManifest(oracleDir, makeManifest(['smoke']));
      const initialCert = await buildFakeCertifyReport(oracleDir, { writeProvenance: true }, true);
      expect(initialCert.ok).toBe(true);

      const spec = parseConfig({
        name: 'demo',
        stateDir,
        source: { path: sourceDir, languages: ['typescript'] },
        target: { path: targetDir, language: 'javascript', oracle: { mode: 'auto', dir: oracleDir, review: false } },
      }, root);

      let dispatchCalls = 0;
      const countingDispatch: Dispatch = async (assignment, env) => {
        dispatchCalls += 1;
        if (assignment.details?.phase === 'refine') {
          await writeFile(join(env.cwd, 'oracle.mjs'), 'v2\n', 'utf8');
        }
        return { status: 'pass', summary: 'refined', findings: [] };
      };

      const reused = await ensureOracle(spec, new AbortController().signal, {
        dispatch: countingDispatch,
        certify: (_s, _sig, opts = {}) => buildFakeCertifyReport(opts.oracleDir!, opts, true),
      });
      expect(reused?.action).toBe('reused');
      expect(dispatchCalls).toBe(0);

      const refined = await refineOracle(spec, new AbortController().signal, {
        dispatch: countingDispatch,
        probe: fakeProbe(sourceDir),
        certify: (_s, _sig, opts = {}) => buildFakeCertifyReport(opts.oracleDir!, opts, true),
      }, { guidance: ['Add edge case'], skipIndex: true });

      expect(refined.backupDir).not.toBeNull();
      expect(await readFile(join(refined.backupDir!, 'oracle.mjs'), 'utf8')).toBe('v1\n');
      expect(await readFile(join(oracleDir, 'oracle.mjs'), 'utf8')).toBe('v2\n');
      expect(await readFile(join(oracleDir, 'user-note.txt'), 'utf8')).toBe('keep me\n');

      await writeFile(join(oracleDir, 'oracle.mjs'), 'hand-edited\n', 'utf8');
      const recertified = await ensureOracle(spec, new AbortController().signal, {
        dispatch: countingDispatch,
        certify: (_s, _sig, opts = {}) => buildFakeCertifyReport(opts.oracleDir!, opts, true),
      });
      expect(recertified?.action).toBe('recertified');

      await writeFile(join(oracleDir, 'oracle.mjs'), 'hand-edited-again\n', 'utf8');
      const strictSpec = parseConfig({
        name: 'demo',
        stateDir,
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          oracle: { mode: 'auto', dir: oracleDir, certifyOnStale: false },
        },
      }, root);
      await expect(ensureOracle(strictSpec, new AbortController().signal, {
        dispatch: countingDispatch,
      })).rejects.toBeInstanceOf(OracleGenerationError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
