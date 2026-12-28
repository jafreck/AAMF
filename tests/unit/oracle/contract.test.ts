import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SourceOverview } from '../../../src/contracts.ts';
import {
  appendCliFlags,
  classifyBuildOutput,
  computeLoreTraceability,
  oracleDigest,
  oracleManifestSchema,
  oraclePlanSchema,
  parseOracleRunRecords,
  readOracleManifest,
  summarizeOracleManifest,
  targetContractGuidance,
  writeOracleManifest,
  type OracleManifest,
} from '../../../src/oracle/index.ts';

function sampleManifest(overrides: Partial<OracleManifest> = {}): OracleManifest {
  return oracleManifestSchema.parse({
    schemaVersion: 1,
    archetype: 'cli',
    summary: 'CLI parity oracle',
    verify: {
      command: 'node "$RAA_ORACLE_ASSETS/oracle.mjs" verify --target "$RAA_TARGET_PATH"',
      network: 'none',
      confinement: 'confined',
    },
    certify: {
      command: 'node "$RAA_ORACLE_ASSETS/oracle.mjs" certify --source "$RAA_SOURCE_PATH"',
      network: 'none',
      confinement: 'confined',
    },
    list: {
      command: 'node "$RAA_ORACLE_ASSETS/oracle.mjs" list --json',
    },
    targetContract: {
      summary: 'Expose weekday binary printing day of week',
      entrypoint: 'weekday',
      boundaryMode: null,
      invariants: ['Exit 0 on valid YYYY-MM-DD dates', 'Exit non-zero on invalid dates'],
      outOfScope: ['Locale translations'],
    },
    groups: [{ id: 'smoke', file: 'scenarios/smoke.mjs', gate: true }],
    scenarios: [
      {
        id: 'smoke-date',
        group: 'smoke',
        kind: 'cli',
        polarity: 'positive',
        sourceFiles: ['src/main.ts'],
        description: 'Formats a known date',
      },
      {
        id: 'bad-date',
        group: 'smoke',
        kind: 'error',
        polarity: 'negative',
        sourceFiles: ['src/parse.ts'],
        description: 'Rejects invalid month',
      },
    ],
    ...overrides,
  });
}

describe('oracle contract, digest, traceability, and parsers', () => {
  it('validates manifest and plan schemas and rejects conflicting sandbox combinations', () => {
    const manifest = sampleManifest();
    expect(manifest.verify.confinement).toBe('confined');
    expect(manifest.verify.network).toBe('none');

    expect(() => oracleManifestSchema.parse({
      ...manifest,
      verify: {
        ...manifest.verify,
        network: 'loopback',
        loopbackListeners: [{ name: 'api' }],
      },
    })).toThrow(/loopbackListeners/);

    expect(() => oracleManifestSchema.parse({
      ...manifest,
      certify: {
        ...manifest.certify,
        confinement: 'none',
        loopbackListeners: [{ name: 'api' }],
      },
    })).toThrow(/loopbackListeners/);

    const plan = oraclePlanSchema.parse({
      archetype: 'library',
      runtime: 'node-esm',
      boundaryMode: 'harness',
      targetContract: {
        summary: 'Public library API',
        entrypoint: null,
        boundaryMode: 'harness',
        invariants: ['Preserve deterministic encoding'],
        outOfScope: ['Benchmarks'],
      },
      smokeScenario: {
        id: 'smoke-encode',
        kind: 'roundtrip',
        description: 'Encodes and decodes empty payload',
        acceptanceCriteria: 'Exits 0 on source',
      },
      scenarioGroups: [{
        id: 'edge-cases',
        description: 'Boundary payloads',
        scenarios: [{ id: 'max-size', kind: 'boundary', description: 'Handles max payload' }],
      }],
    });
    expect(plan.smokeScenario.group).toBe('smoke');
    expect(plan.confinement).toBe('confined');
    expect(plan.network).toBe('none');
  });

  it('computes canonical oracleDigest ignoring provenance, detecting edits, and rejecting symlinks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-oracle-digest-'));
    try {
      const dir = join(root, 'oracle');
      await mkdir(join(dir, 'scenarios'), { recursive: true });
      await writeFile(join(dir, 'oracle.mjs'), 'console.log("v1");\n', 'utf8');
      await writeFile(join(dir, 'scenarios/smoke.mjs'), 'export const ok = true;\n', 'utf8');
      const manifest = sampleManifest();
      await writeOracleManifest(dir, manifest);

      const d1 = await oracleDigest(dir);
      expect(d1).toMatch(/^sha256:[0-9a-f]{64}$/);

      await writeOracleManifest(dir, {
        ...manifest,
        provenance: {
          sourceFingerprint: 'sha256:abc',
          oracleDigest: d1,
          certification: {
            status: 'certified',
            certifiedAt: '2026-12-28T00:00:00Z',
            passedScenarios: 2,
            totalScenarios: 2,
            unbuiltGroups: [],
            determinism: { checked: false, consistent: true },
            negativeControl: {
              absentTargetExitCode: 2,
              stubProbe: {
                applicable: true,
                garbageStubFailedIds: ['smoke-date'],
                garbageStubPassedIds: [],
                benignStubFailedIds: ['smoke-date'],
                benignStubPassedIds: ['bad-date'],
              },
            },
          },
        },
      });
      expect(await oracleDigest(dir)).toBe(d1);
      const reread = await readOracleManifest(dir);
      expect(summarizeOracleManifest(reread)).toMatchObject({
        archetype: 'cli',
        status: 'certified',
        oracleDigest: d1,
        scenarioCount: 2,
        passedScenarios: 2,
      });

      await writeFile(join(dir, 'oracle.mjs'), 'console.log("v2");\n', 'utf8');
      expect(await oracleDigest(dir)).not.toBe(d1);

      await symlink(join(dir, 'oracle.mjs'), join(dir, 'link.mjs'));
      await expect(oracleDigest(dir)).rejects.toThrow(/symlink/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('derives deterministic targetContractGuidance and Lore traceability', () => {
    const manifest = sampleManifest();
    const lines = targetContractGuidance(manifest);
    expect(lines).toEqual([
      'Oracle target contract: Expose weekday binary printing day of week',
      'Oracle target entrypoint: weekday',
      'Oracle invariant: Exit 0 on valid YYYY-MM-DD dates',
      'Oracle invariant: Exit non-zero on invalid dates',
      'Oracle out of scope: Locale translations',
    ]);

    const overview: SourceOverview = {
      files: { 'src/main.ts': 40, 'src/parse.ts': 30, 'src/debug/dump.ts': 20 },
      entryPoints: ['src/main.ts'],
      declarations: {},
      modules: [
        { id: 0, files: ['src/main.ts', 'src/parse.ts'], symbolCount: 2, symbols: ['main', 'parse'], totalLines: 70, dependsOn: [], dependedOnBy: [] },
        { id: 1, files: ['src/debug/dump.ts'], symbolCount: 1, symbols: ['dump'], totalLines: 20, dependsOn: [], dependedOnBy: [] },
      ],
      cycles: [],
      seams: [],
      unresolved: [],
    };
    const trace = computeLoreTraceability(overview, manifest.scenarios, { tool: 'node-v8', linePercent: 75.5 });
    expect(trace).toEqual({
      entryPointsMapped: 1,
      entryPointsTotal: 1,
      modulesMapped: 1,
      modulesTotal: 2,
      unmappedModules: ['src/debug'],
      runtimeCoverage: { tool: 'node-v8', linePercent: 75.5 },
    });
  });

  it('formats CLI flags, parses optional JSON run records, and classifies build output', () => {
    expect(appendCliFlags('node oracle.mjs verify', {
      cases: ['a', 'b c'],
      groups: ['smoke'],
      capture: true,
      noFailFast: true,
      json: true,
    })).toBe('node oracle.mjs verify --case a --case "b c" --group smoke --capture --no-fail-fast --json');

    expect(parseOracleRunRecords('[{"id":"s1","status":"pass","durationMs":12}]')).toEqual([
      { id: 's1', status: 'pass', durationMs: 12 },
    ]);
    expect(parseOracleRunRecords('{"results":[{"id":"s2","status":"fail","detail":"mismatch"}]}')).toEqual([
      { id: 's2', status: 'fail', detail: 'mismatch' },
    ]);
    expect(parseOracleRunRecords('info line\n{"id":"s3","status":"setup-error"}\n')).toEqual([
      { id: 's3', status: 'setup-error' },
    ]);
    expect(parseOracleRunRecords('plain text output only')).toEqual([]);

    expect(classifyBuildOutput(0, 'ok', '').status).toBe('ok');
    expect(classifyBuildOutput(1, '', 'error: failed to download crate while offline').status).toBe('cold-cache');
    expect(classifyBuildOutput(1, '', 'syntax error on line 4').status).toBe('build-error');
  });
});
