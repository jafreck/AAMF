import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { LoopbackListener } from '@cadre-dev/framework/sandbox';
import { z } from 'zod';
import {
  isAutoOracle,
  resolveOracleDir,
  type OracleConfinement,
  type OracleNetwork,
  type Spec,
} from '../config.ts';

const nonEmpty = z.string().regex(/\S/).refine(value => !value.includes('\0'), 'Unexpected NUL');
const timeout = z.int().positive().max(2_147_483_647);

export const oracleManifestNetworkSchema = z.enum(['none', 'loopback', 'unix-socket']);
export const oracleManifestConfinementSchema = z.enum(['confined', 'none']);
export const oracleBoundaryModeSchema = z.enum(['driver', 'harness', 'c-abi']);

export const oracleLoopbackListenerSchema = z.strictObject({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/),
  host: z.literal('127.0.0.1').default('127.0.0.1'),
});

function validateSandboxCombo(
  value: {
    readonly network?: OracleNetwork;
    readonly confinement?: OracleConfinement;
    readonly loopbackListeners?: readonly LoopbackListener[];
  },
  ctx: z.RefinementCtx,
) {
  if (value.network === 'loopback' && value.loopbackListeners?.length) {
    ctx.addIssue({
      code: 'custom',
      path: ['loopbackListeners'],
      message: 'loopback network mode cannot be combined with explicit loopbackListeners',
    });
  }
  if (value.confinement === 'none' && value.loopbackListeners?.length) {
    ctx.addIssue({
      code: 'custom',
      path: ['loopbackListeners'],
      message: 'loopbackListeners requires OS confinement',
    });
  }
}

export const oracleVerifySectionSchema = z.strictObject({
  command: nonEmpty,
  timeoutMs: timeout.optional(),
  confinement: oracleManifestConfinementSchema.default('confined'),
  network: oracleManifestNetworkSchema.default('none'),
  loopbackListeners: z.array(oracleLoopbackListenerSchema).default([]).refine(
    listeners => new Set(listeners.map(item => item.name)).size === listeners.length,
    'Duplicate loopback listener name',
  ),
}).superRefine(validateSandboxCombo);

export const oracleCertifySectionSchema = z.strictObject({
  command: nonEmpty,
  timeoutMs: timeout.optional(),
  confinement: oracleManifestConfinementSchema.default('confined'),
  network: oracleManifestNetworkSchema.default('none'),
  loopbackListeners: z.array(oracleLoopbackListenerSchema).default([]).refine(
    listeners => new Set(listeners.map(item => item.name)).size === listeners.length,
    'Duplicate loopback listener name',
  ),
  sourceBuild: nonEmpty.nullable().optional(),
}).superRefine(validateSandboxCombo);

export const oracleListSectionSchema = z.strictObject({
  command: nonEmpty,
});

export const runtimeManifestProbeSchema = z.object({
  schemaVersion: z.literal(1),
  verify: oracleVerifySectionSchema,
  targetContract: z.object({
    boundaryMode: oracleBoundaryModeSchema.nullable().optional(),
  }).optional(),
});

export interface ResolvedRuntimeOracle {
  readonly command: string;
  readonly timeoutMs?: number;
  readonly assetsPath?: string;
  readonly harnessPath?: string;
  readonly network?: OracleNetwork;
  readonly confinement: OracleConfinement;
  readonly loopbackListeners?: readonly LoopbackListener[];
}

export function resolveRuntimeOracle(
  spec: Pick<Spec, 'stateDir' | 'target'>,
  options: { readonly allowMissingAuto?: boolean } = {},
): ResolvedRuntimeOracle | undefined {
  const oracle = spec.target.oracle;
  if (!oracle) return undefined;
  if (!isAutoOracle(oracle)) {
    return {
      command: oracle.command,
      timeoutMs: oracle.timeoutMs,
      assetsPath: oracle.assetsPath,
      network: oracle.network,
      confinement: oracle.confinement,
      loopbackListeners: oracle.loopbackListeners,
    };
  }
  const dir = resolveOracleDir(spec);
  const manifestPath = join(dir, 'oracle.manifest.json');
  if (!existsSync(manifestPath)) {
    if (options.allowMissingAuto) return undefined;
    throw new Error(`Missing oracle manifest at ${manifestPath}; run "raa oracle generate" first`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const manifest = runtimeManifestProbeSchema.parse(raw);
  const harnessDir = join(dir, 'harness');
  const hasHarness = existsSync(harnessDir) && statSync(harnessDir).isDirectory();
  return {
    command: manifest.verify.command,
    timeoutMs: manifest.verify.timeoutMs,
    assetsPath: dir,
    harnessPath: hasHarness ? harnessDir : undefined,
    network: manifest.verify.network,
    confinement: oracle.confinement === 'none' ? 'none' : manifest.verify.confinement,
    loopbackListeners: manifest.verify.loopbackListeners.length
      ? manifest.verify.loopbackListeners
      : undefined,
  };
}
