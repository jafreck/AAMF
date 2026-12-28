import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { z } from 'zod';
import {
  canonical,
  id,
  oracleArchetypeSchema,
  oracleBoundaryModeSchema,
  oraclePlanGroupSchema,
  oraclePlanScenarioSchema,
  oraclePlanSchema,
  oraclePolaritySchema,
  oracleTargetContractSchema,
  path as relPath,
  type OracleArchetype,
  type OracleBoundaryMode,
  type OraclePlan,
  type OraclePlanGroup,
  type OraclePlanScenario,
  type OraclePolarity,
  type OracleTargetContract,
  type SourceOverview,
} from '../contracts.ts';
import { preservesPosixMode } from '../platform.ts';
import {
  oracleCertifySectionSchema,
  oracleListSectionSchema,
  oracleVerifySectionSchema,
} from '../verification/oracle-manifest.ts';

export {
  oracleArchetypeSchema,
  oracleBoundaryModeSchema,
  oraclePlanGroupSchema,
  oraclePlanScenarioSchema,
  oraclePlanSchema,
  oraclePolaritySchema,
  oracleTargetContractSchema,
  type OracleArchetype,
  type OracleBoundaryMode,
  type OraclePlan,
  type OraclePlanGroup,
  type OraclePlanScenario,
  type OraclePolarity,
  type OracleTargetContract,
};

const nonEmpty = z.string().regex(/\S/).refine(value => !value.includes('\0'), 'Unexpected NUL');

export const oracleCertificationStatusSchema = z.enum([
  'certified',
  'partial',
  'static-grounded',
  'unverified',
  'failed',
]);
export type OracleCertificationStatus = z.infer<typeof oracleCertificationStatusSchema>;

export const oracleGroupSchema = z.strictObject({
  id,
  file: relPath.optional(),
  gate: z.boolean().optional(),
});
export type OracleGroup = z.infer<typeof oracleGroupSchema>;

export const oracleScenarioSchema = z.strictObject({
  id,
  group: id,
  kind: nonEmpty,
  polarity: oraclePolaritySchema.default('positive'),
  sourceFiles: z.array(relPath).default([]),
  description: nonEmpty,
});
export type OracleScenario = z.infer<typeof oracleScenarioSchema>;

export const oracleRuntimeCoverageSchema = z.strictObject({
  tool: nonEmpty,
  linePercent: z.number().min(0).max(100),
  branchPercent: z.number().min(0).max(100).optional(),
});
export type OracleRuntimeCoverage = z.infer<typeof oracleRuntimeCoverageSchema>;

export const oracleTraceabilitySchema = z.strictObject({
  entryPointsMapped: z.int().nonnegative(),
  entryPointsTotal: z.int().nonnegative(),
  modulesMapped: z.int().nonnegative(),
  modulesTotal: z.int().nonnegative(),
  unmappedModules: z.array(z.string()).default([]),
  runtimeCoverage: oracleRuntimeCoverageSchema.nullable().optional(),
});
export type OracleTraceability = z.infer<typeof oracleTraceabilitySchema>;

export const oracleStubProbeSchema = z.strictObject({
  applicable: z.boolean(),
  garbageStubFailedIds: z.array(z.string()).default([]),
  garbageStubPassedIds: z.array(z.string()).default([]),
  benignStubFailedIds: z.array(z.string()).default([]),
  benignStubPassedIds: z.array(z.string()).default([]),
});
export type OracleStubProbe = z.infer<typeof oracleStubProbeSchema>;

export const oracleUnbuiltGroupSchema = z.strictObject({
  id,
  reason: nonEmpty,
});
export type OracleUnbuiltGroup = z.infer<typeof oracleUnbuiltGroupSchema>;

export const oracleProvenanceSchema = z.strictObject({
  sourceFingerprint: nonEmpty,
  oracleDigest: nonEmpty,
  certification: z.strictObject({
    status: oracleCertificationStatusSchema,
    certifiedAt: nonEmpty,
    passedScenarios: z.int().nonnegative(),
    totalScenarios: z.int().nonnegative(),
    unbuiltGroups: z.array(oracleUnbuiltGroupSchema).default([]),
    determinism: z.strictObject({
      checked: z.boolean(),
      consistent: z.boolean(),
      diffSummary: z.string().optional(),
    }),
    negativeControl: z.strictObject({
      absentTargetExitCode: z.int().nullable(),
      warning: z.string().optional(),
      stubProbe: oracleStubProbeSchema,
    }),
  }),
});
export type OracleProvenance = z.infer<typeof oracleProvenanceSchema>;

export const oracleManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  archetype: oracleArchetypeSchema,
  summary: nonEmpty,
  verify: oracleVerifySectionSchema,
  certify: oracleCertifySectionSchema,
  list: oracleListSectionSchema,
  targetContract: oracleTargetContractSchema,
  groups: z.array(oracleGroupSchema).default([]),
  scenarios: z.array(oracleScenarioSchema).default([]),
  traceability: oracleTraceabilitySchema.optional(),
  provenance: oracleProvenanceSchema.optional(),
});
export type OracleManifest = z.infer<typeof oracleManifestSchema>;

export const oracleListItemSchema = z.strictObject({
  id,
  group: id,
  kind: nonEmpty,
  polarity: oraclePolaritySchema.default('positive'),
  sourceFiles: z.array(relPath).default([]),
  description: nonEmpty,
});
export type OracleListItem = z.infer<typeof oracleListItemSchema>;

export const oracleRunRecordSchema = z.strictObject({
  id: nonEmpty,
  status: z.enum(['pass', 'fail', 'setup-error']),
  durationMs: z.number().nonnegative().optional(),
  detail: z.string().optional(),
});
export type OracleRunRecord = z.infer<typeof oracleRunRecordSchema>;

export interface OracleSummarySnapshot {
  readonly archetype: OracleArchetype;
  readonly summary: string;
  readonly confinement: 'confined' | 'none';
  readonly network: 'none' | 'loopback' | 'unix-socket';
  readonly status: OracleCertificationStatus;
  readonly oracleDigest: string | null;
  readonly sourceFingerprint: string | null;
  readonly scenarioCount: number;
  readonly passedScenarios: number;
  readonly traceability: OracleTraceability | null;
  readonly stubProbe: OracleStubProbe | null;
  readonly outOfScope: readonly string[];
  readonly unbuiltGroups: readonly OracleUnbuiltGroup[];
}

export function manifestFilePath(oracleDir: string): string {
  return join(oracleDir, 'oracle.manifest.json');
}

export async function readOracleManifest(oracleDir: string): Promise<OracleManifest> {
  const file = manifestFilePath(oracleDir);
  const raw = await readFile(file, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${file}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return oracleManifestSchema.parse(parsed);
}

export async function writeOracleManifest(oracleDir: string, manifest: OracleManifest): Promise<void> {
  const validated = oracleManifestSchema.parse(manifest);
  await mkdir(oracleDir, { recursive: true, mode: 0o700 });
  const file = manifestFilePath(oracleDir);
  const staged = `${file}.tmp`;
  await writeFile(staged, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
  await rename(staged, file);
}

export async function oracleDigest(oracleDir: string): Promise<string> {
  const entries: Array<[string, string, boolean]> = [];

  async function walk(relDir: string): Promise<void> {
    const dir = relDir ? join(oracleDir, relDir) : oracleDir;
    const dirents = await readdir(dir, { withFileTypes: true });
    for (const entry of dirents) {
      if (entry.name.endsWith('.tmp') && !relDir && entry.name === 'oracle.manifest.json.tmp') continue;
      const rel = relDir ? posix.join(relDir, entry.name) : entry.name;
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Refusing to hash symlink inside oracle directory: ${rel}`);
      }
      if (entry.isDirectory()) {
        await walk(rel);
      } else if (entry.isFile()) {
        if (rel === 'oracle.manifest.json') {
          const text = await readFile(abs, 'utf8');
          const parsed = z.record(z.string(), z.unknown()).parse(JSON.parse(text));
          const withoutProvenance = Object.fromEntries(
            Object.entries(parsed).filter(([key]) => key !== 'provenance'),
          );
          const hash = createHash('sha256').update(canonical(withoutProvenance), 'utf8').digest('hex');
          entries.push([rel, hash, false]);
        } else {
          const bytes = await readFile(abs);
          const info = await stat(abs);
          const execBit = preservesPosixMode() && Boolean(info.mode & 0o111);
          const hash = createHash('sha256').update(bytes).digest('hex');
          entries.push([rel, hash, execBit]);
        }
      }
    }
  }

  await walk('');
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const digestHex = createHash('sha256').update(canonical(['raa-oracle', 1, entries]), 'utf8').digest('hex');
  return `sha256:${digestHex}`;
}

export function targetContractGuidance(manifest: OracleManifest): string[] {
  const { targetContract } = manifest;
  const lines: string[] = [];
  lines.push(`Oracle target contract: ${targetContract.summary}`);
  if (targetContract.entrypoint) {
    lines.push(`Oracle target entrypoint: ${targetContract.entrypoint}`);
  }
  if (targetContract.boundaryMode) {
    lines.push(`Oracle boundary mode: ${targetContract.boundaryMode}`);
  }
  for (const invariant of targetContract.invariants) {
    lines.push(`Oracle invariant: ${invariant}`);
  }
  for (const excluded of targetContract.outOfScope) {
    lines.push(`Oracle out of scope: ${excluded}`);
  }
  return lines;
}

export function computeLoreTraceability(
  overview: SourceOverview | null,
  scenarios: readonly OracleScenario[],
  runtimeCoverage?: OracleRuntimeCoverage | null,
): OracleTraceability {
  if (!overview) {
    return {
      entryPointsMapped: 0,
      entryPointsTotal: 0,
      modulesMapped: 0,
      modulesTotal: 0,
      unmappedModules: [],
      ...(runtimeCoverage !== undefined ? { runtimeCoverage } : {}),
    };
  }
  const coveredFiles = new Set<string>();
  for (const scenario of scenarios) {
    for (const file of scenario.sourceFiles) coveredFiles.add(file);
  }
  const entryPointsMapped = overview.entryPoints.filter(file => coveredFiles.has(file)).length;
  let modulesMapped = 0;
  const unmappedModules: string[] = [];
  for (const mod of overview.modules) {
    if (mod.files.some(file => coveredFiles.has(file))) {
      modulesMapped += 1;
    } else if (mod.files.length > 0) {
      const first = mod.files[0]!;
      const slash = first.lastIndexOf('/');
      unmappedModules.push(slash >= 0 ? first.slice(0, slash) : first);
    }
  }
  return {
    entryPointsMapped,
    entryPointsTotal: overview.entryPoints.length,
    modulesMapped,
    modulesTotal: overview.modules.length,
    unmappedModules: [...new Set(unmappedModules)].sort(),
    ...(runtimeCoverage !== undefined ? { runtimeCoverage } : {}),
  };
}

export function summarizeOracleManifest(manifest: OracleManifest): OracleSummarySnapshot {
  const cert = manifest.provenance?.certification;
  return {
    archetype: manifest.archetype,
    summary: manifest.summary,
    confinement: manifest.verify.confinement,
    network: manifest.verify.network,
    status: cert?.status ?? 'unverified',
    oracleDigest: manifest.provenance?.oracleDigest ?? null,
    sourceFingerprint: manifest.provenance?.sourceFingerprint ?? null,
    scenarioCount: manifest.scenarios.length,
    passedScenarios: cert?.passedScenarios ?? 0,
    traceability: manifest.traceability ?? null,
    stubProbe: cert?.negativeControl.stubProbe ?? null,
    outOfScope: [...manifest.targetContract.outOfScope],
    unbuiltGroups: [...(cert?.unbuiltGroups ?? [])],
  };
}
