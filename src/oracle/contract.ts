import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';
import { z } from 'zod';
import {
  absolute,
  isManagedOracle,
  isManualOracle,
  oracleConfinementSchema,
  oracleNetworkSchema,
  oracleServiceSchema,
  type RuntimeOracleConfig,
  type Spec,
} from '../config.ts';
import {
  canonical,
  digest,
  id,
  path as relPath,
  scope,
  type CommunityGraphResult,
} from '../contracts.ts';
import { containsPath } from '../fs.ts';
import { errorCode, preservesPosixMode } from '../platform.ts';

export const ORACLE_METADATA_FILE = 'oracle.json';

const nonEmptyText = z.string().regex(/\S/).refine(value => !value.includes('\0'), 'Unexpected NUL');
const timeoutMsSchema = z.int().positive().max(2_147_483_647);

export const oracleBoundarySchema = z.enum([
  'cli',
  'service',
  'library-driver',
  'library-harness',
  'c-abi',
]);
export type OracleBoundary = z.infer<typeof oracleBoundarySchema>;

export const oracleTargetContractSchema = z.strictObject({
  summary: nonEmptyText,
  entrypoint: nonEmptyText,
  boundary: oracleBoundarySchema,
  invariants: z.array(nonEmptyText).default([]),
  outOfScope: z.array(nonEmptyText).default([]),
});
export type OracleTargetContract = z.infer<typeof oracleTargetContractSchema>;

export const oracleSuiteMetaSchema = z.strictObject({
  id,
  root: scope,
  description: nonEmptyText,
  sources: z.array(relPath).min(1),
  communities: z.array(id).default([]),
});
export type OracleSuiteMeta = z.infer<typeof oracleSuiteMetaSchema>;

export const oracleTraceabilitySchema = z.strictObject({
  mappedCommunities: z.int().nonnegative(),
  totalCommunities: z.int().nonnegative(),
  mappedEntryPoints: z.int().nonnegative(),
  totalEntryPoints: z.int().nonnegative(),
  unmappedCommunities: z.array(id).default([]),
});
export type OracleTraceability = z.infer<typeof oracleTraceabilitySchema>;

export const oracleProvenanceSchema = z.strictObject({
  sourceFingerprint: nonEmptyText,
  oracleDigest: nonEmptyText,
  certifiedAt: nonEmptyText,
  status: z.enum(['certified', 'partial', 'failed']),
  negativeControlExitCode: z.number().int().nullable(),
  traceability: oracleTraceabilitySchema,
});
export type OracleProvenance = z.infer<typeof oracleProvenanceSchema>;

export const oracleMetadataSchema = z.strictObject({
  schemaVersion: z.literal(1),
  command: nonEmptyText,
  timeoutMs: timeoutMsSchema.optional(),
  network: oracleNetworkSchema.default('none'),
  confinement: oracleConfinementSchema.default('confined'),
  readablePaths: z.array(nonEmptyText).optional(),
  services: z.array(oracleServiceSchema).nonempty().optional(),
  sourceBuild: nonEmptyText.optional(),
  targetContract: oracleTargetContractSchema,
  suites: z.array(oracleSuiteMetaSchema).min(1),
  provenance: oracleProvenanceSchema.optional(),
}).superRefine((value, ctx) => {
  const suiteIds = new Set<string>();
  for (const suite of value.suites) {
    if (suiteIds.has(suite.id)) {
      ctx.addIssue({ code: 'custom', path: ['suites'], message: `Duplicate oracle suite id: ${suite.id}` });
    }
    suiteIds.add(suite.id);
  }
  if (value.services?.length) {
    const names = new Set<string>();
    for (const service of value.services) {
      if (names.has(service.name)) {
        ctx.addIssue({ code: 'custom', path: ['services'], message: `Duplicate oracle service name: ${service.name}` });
      }
      names.add(service.name);
    }
    if (value.confinement !== 'none' && value.network !== 'loopback') {
      ctx.addIssue({
        code: 'custom',
        path: ['services'],
        message: 'oracle services require network: loopback when confined',
      });
    }
  }
});
export type OracleMetadata = z.infer<typeof oracleMetadataSchema>;

export class OracleMetadataError extends Error {
  readonly code = 'INVALID_ORACLE_METADATA';
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OracleMetadataError';
  }
}

export async function readOracleMetadata(oracleDir: string): Promise<OracleMetadata> {
  const filePath = join(oracleDir, ORACLE_METADATA_FILE);
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      throw new OracleMetadataError(`Missing ${ORACLE_METADATA_FILE} in ${oracleDir}`, { cause: error });
    }
    throw error;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (error) {
    throw new OracleMetadataError(`Invalid JSON in ${filePath}`, { cause: error });
  }
  const checked = oracleMetadataSchema.safeParse(parsedJson);
  if (!checked.success) {
    const detail = checked.error.issues.map(issue => `${issue.path.join('.') || 'root'}: ${issue.message}`).join('; ');
    throw new OracleMetadataError(`Invalid ${ORACLE_METADATA_FILE}: ${detail}`);
  }
  return checked.data;
}

export async function tryReadOracleMetadata(oracleDir: string): Promise<OracleMetadata | undefined> {
  try {
    return await readOracleMetadata(oracleDir);
  } catch (error) {
    if (error instanceof OracleMetadataError && errorCode(error.cause) === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

export async function writeOracleMetadata(oracleDir: string, metadata: OracleMetadata): Promise<void> {
  const validated = oracleMetadataSchema.parse(metadata);
  const filePath = join(oracleDir, ORACLE_METADATA_FILE);
  await mkdir(dirname(filePath), { recursive: true });
  const staged = `${filePath}.tmp`;
  await writeFile(staged, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
  await rename(staged, filePath);
}

function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function stripProvenanceFromOracleJson(raw: Buffer, filePath: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (error) {
    throw new OracleMetadataError(`Invalid JSON in ${filePath}`, { cause: error });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new OracleMetadataError(`Expected JSON object in ${filePath}`);
  }
  const { provenance: _provenance, ...rest } = parsed as Record<string, unknown>;
  return sha256Hex(canonical(rest));
}

export async function computeOracleDigest(oracleDir: string): Promise<string> {
  const entries: [string, string, boolean][] = [];
  const checkExec = preservesPosixMode();

  async function walk(relDir: string): Promise<void> {
    const absDir = relDir ? join(oracleDir, relDir) : oracleDir;
    const dirents = await readdir(absDir, { withFileTypes: true });
    for (const dirent of dirents) {
      if (!relDir && dirent.name === '.git') continue;
      const rel = relDir ? posix.join(relDir, dirent.name) : dirent.name;
      const fullPath = join(absDir, dirent.name);
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) {
        throw new OracleMetadataError(`Refusing to hash symlink in oracle directory: ${rel}`);
      }
      if (info.isDirectory()) {
        await walk(rel);
      } else if (info.isFile()) {
        const content = await readFile(fullPath);
        const hash = rel === ORACLE_METADATA_FILE
          ? stripProvenanceFromOracleJson(content, fullPath)
          : sha256Hex(content);
        const executable = checkExec ? (info.mode & 0o111) !== 0 : false;
        entries.push([rel, hash, executable]);
      } else {
        throw new OracleMetadataError(`Unsupported file type in oracle directory: ${rel}`);
      }
    }
  }

  await walk('');
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return digest('oracle-tree', entries);
}

export function computeCommunityTraceability(
  graph: CommunityGraphResult,
  suites: readonly Pick<OracleSuiteMeta, 'sources' | 'communities'>[],
  entryPoints: readonly string[],
): OracleTraceability {
  const mappedCommunities = new Set<string>();
  const mappedSources = new Set<string>();
  for (const suite of suites) {
    for (const communityId of suite.communities) mappedCommunities.add(communityId);
    for (const file of suite.sources) mappedSources.add(file);
  }
  const unmappedCommunities: string[] = [];
  let mappedCommunityCount = 0;
  for (const node of graph.nodes) {
    if (mappedCommunities.has(node.id)) mappedCommunityCount++;
    else unmappedCommunities.push(node.id);
  }
  unmappedCommunities.sort();
  let mappedEntryPoints = 0;
  for (const entry of entryPoints) {
    if (mappedSources.has(entry)) mappedEntryPoints++;
  }
  return {
    mappedCommunities: mappedCommunityCount,
    totalCommunities: graph.nodes.length,
    mappedEntryPoints,
    totalEntryPoints: entryPoints.length,
    unmappedCommunities,
  };
}

export function targetContractGuidance(metadata: OracleMetadata): string[] {
  const { targetContract, suites } = metadata;
  const lines: string[] = [
    `Oracle target contract (${targetContract.boundary}): ${targetContract.summary}`,
    `Oracle target entrypoint: ${targetContract.entrypoint}`,
  ];
  for (const invariant of targetContract.invariants) {
    lines.push(`Oracle invariant: ${invariant}`);
  }
  if (targetContract.outOfScope.length) {
    lines.push(`Oracle out of scope: ${targetContract.outOfScope.join('; ')}`);
  }
  lines.push(`Oracle suites: ${suites.map(suite => `${suite.id} (${suite.description})`).join('; ')}`);
  return lines;
}

export function sourceBuildCacheDir(stateDir: string, sourceFingerprint: string): string {
  return join(resolve(stateDir), 'oracle-source-build', sourceFingerprint);
}

export async function resolveRuntimeOracle(
  spec: Spec,
  options: { readonly sourceFingerprint?: string } = {},
): Promise<RuntimeOracleConfig | undefined> {
  const oracle = spec.target.oracle;
  if (!oracle) return undefined;
  if (isManualOracle(oracle)) {
    return {
      command: oracle.command,
      timeoutMs: oracle.timeoutMs,
      readablePaths: oracle.readablePaths,
      network: oracle.network,
      confinement: oracle.confinement,
      services: oracle.services,
    };
  }
  const metadata = await readOracleMetadata(oracle.dir);
  const metaReadable = (metadata.readablePaths ?? []).map(entry => absolute(oracle.dir, entry));
  for (const entry of metaReadable) {
    if (containsPath(spec.stateDir, entry) || containsPath(entry, spec.stateDir)) {
      throw new OracleMetadataError(`Oracle metadata readablePaths cannot overlap stateDir: ${entry}`);
    }
  }
  const readablePaths = [...new Set([oracle.dir, ...(oracle.readablePaths ?? []), ...metaReadable])];
  const managedReadablePaths: string[] = [];
  const extraEnv: Record<string, string> = {
    RAA_ORACLE_DIR: oracle.dir,
  };
  const effectiveSourceBuild = oracle.sourceBuild ?? metadata.sourceBuild;
  const effectiveFingerprint = options.sourceFingerprint ?? metadata.provenance?.sourceFingerprint;
  if (effectiveSourceBuild && effectiveFingerprint) {
    const buildDir = sourceBuildCacheDir(spec.stateDir, effectiveFingerprint);
    if (existsSync(buildDir)) {
      managedReadablePaths.push(buildDir);
      extraEnv.RAA_SOURCE_BUILD_DIR = buildDir;
    }
  }
  return {
    command: metadata.command,
    timeoutMs: oracle.timeoutMs ?? metadata.timeoutMs,
    readablePaths,
    ...(managedReadablePaths.length ? { managedReadablePaths } : {}),
    network: oracle.network ?? metadata.network,
    confinement: oracle.confinement ?? metadata.confinement,
    services: oracle.services ?? metadata.services,
    extraEnv,
  };
}

export interface OracleInspection {
  readonly configured: boolean;
  readonly managed: boolean;
  readonly dir?: string;
  readonly exists: boolean;
  readonly valid: boolean;
  readonly fresh: boolean;
  readonly staleReason?: string;
  readonly currentDigest?: string;
  readonly recordedDigest?: string;
  readonly sourceFingerprint?: string;
  readonly metadata?: OracleMetadata;
  readonly traceability?: OracleTraceability;
  readonly error?: string;
}

export async function inspectOracleStatus(
  spec: Spec,
  options: { readonly sourceFingerprint?: string; readonly graph?: CommunityGraphResult } = {},
): Promise<OracleInspection> {
  const oracle = spec.target.oracle;
  if (!oracle) {
    return { configured: false, managed: false, exists: false, valid: false, fresh: false };
  }
  if (!isManagedOracle(oracle)) {
    return { configured: true, managed: false, exists: true, valid: true, fresh: true };
  }
  const metadataPath = join(oracle.dir, ORACLE_METADATA_FILE);
  if (!existsSync(metadataPath)) {
    return {
      configured: true,
      managed: true,
      dir: oracle.dir,
      exists: false,
      valid: false,
      fresh: false,
      staleReason: 'missing',
    };
  }
  let metadata: OracleMetadata;
  try {
    metadata = await readOracleMetadata(oracle.dir);
  } catch (error) {
    return {
      configured: true,
      managed: true,
      dir: oracle.dir,
      exists: true,
      valid: false,
      fresh: false,
      staleReason: 'invalid-metadata',
      error: error instanceof Error ? error.message : String(error),
    };
  }
  let currentDigest: string;
  try {
    currentDigest = await computeOracleDigest(oracle.dir);
  } catch (error) {
    return {
      configured: true,
      managed: true,
      dir: oracle.dir,
      exists: true,
      valid: false,
      fresh: false,
      staleReason: 'digest-error',
      metadata,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const traceability = options.graph
    ? computeCommunityTraceability(options.graph, metadata.suites, spec.source.entryPoints)
    : metadata.provenance?.traceability;
  const prov = metadata.provenance;
  let staleReason: string | undefined;
  if (!prov) staleReason = 'uncertified';
  else if (prov.status !== 'certified') staleReason = `status:${prov.status}`;
  else if (prov.oracleDigest !== currentDigest) staleReason = 'oracle-modified';
  else if (options.sourceFingerprint && prov.sourceFingerprint !== options.sourceFingerprint) {
    staleReason = 'source-changed';
  }
  return {
    configured: true,
    managed: true,
    dir: oracle.dir,
    exists: true,
    valid: true,
    fresh: staleReason === undefined,
    ...(staleReason ? { staleReason } : {}),
    currentDigest,
    recordedDigest: prov?.oracleDigest,
    sourceFingerprint: options.sourceFingerprint ?? prov?.sourceFingerprint,
    metadata,
    ...(traceability ? { traceability } : {}),
  };
}
