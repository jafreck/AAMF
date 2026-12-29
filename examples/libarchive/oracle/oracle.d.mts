import type { OracleManifest } from './scenarios.mjs';

export interface ExecResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string | Buffer;
  stderr: string | Buffer;
}
export type ExecFn = (
  command: string,
  args: string[],
  options?: { cwd?: string; input?: Buffer | string; encoding?: BufferEncoding | null; env?: NodeJS.ProcessEnv; isSetup?: boolean; timeoutMs?: number },
) => ExecResult;
export interface OracleDeps {
  exec?: ExecFn;
  candidateBinaries?: Record<string, string>;
  referenceBinaries?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
}
export function loadManifest(baselineDir: string): Promise<OracleManifest>;
export function collectUpstreamUuFixtures(sourceDir: string): Promise<Record<string, Buffer>>;
export function buildReferenceBinaries(
  sourceDir: string,
  exec: ExecFn,
  options?: { cacheDir?: string; env?: NodeJS.ProcessEnv },
): Promise<{ binaries: Record<string, string>; cached: boolean; cleanup: () => Promise<void> }>;
export function verifyReferenceIdentity(
  versionParsed: { version?: string | null; details?: string | null },
  sourceDir: string | null,
  exec: ExecFn,
): void;
export function capture(options: Record<string, unknown>, deps?: OracleDeps): Promise<string>;
export function verify(options: Record<string, unknown>, deps?: OracleDeps): Promise<string>;
export function differential(options: Record<string, unknown>, deps?: OracleDeps): Promise<string>;
export function runUnit(options: Record<string, unknown>, deps?: OracleDeps): Promise<string>;
