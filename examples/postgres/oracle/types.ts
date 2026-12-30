export const REQUIRED_CANDIDATE_BINARIES = [
  'postgres',
  'initdb',
  'pg_ctl',
  'pg_controldata',
  'pg_resetwal',
  'pg_checksums',
  'pg_waldump',
] as const;

export const REQUIRED_REFERENCE_BINARIES = [
  'postgres',
  'initdb',
  'pg_ctl',
  'pg_controldata',
  'pg_resetwal',
  'pg_checksums',
  'pg_waldump',
  'pg_dump',
  'pg_restore',
  'pg_basebackup',
  'psql',
  'pgbench',
  'pg_regress',
  'pg_isolation_regress',
  'isolationtester',
] as const;

export type CandidateBinaryName = (typeof REQUIRED_CANDIDATE_BINARIES)[number];
export type ReferenceBinaryName = (typeof REQUIRED_REFERENCE_BINARIES)[number];

export type CandidateBinarySet = Record<CandidateBinaryName, string>;
export type ReferenceBinarySet = Record<ReferenceBinaryName, string>;

export type CargoProfile = 'debug' | 'release';

export const COVERAGE_CATEGORIES = [
  'wire-protocol-and-auth',
  'reference-pg-suites',
  'sql-and-sqllogictest',
  'mvcc-and-isolation',
  'storage-durability-and-pgdata',
  'differential-fuzzing',
] as const;

export type CoverageCategory = (typeof COVERAGE_CATEGORIES)[number];

export interface ExecOptions {
  encoding?: BufferEncoding | null;
  input?: string | Buffer;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBuffer?: number;
  isSetup?: boolean;
}

export interface ExecResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string | Buffer;
  stderr: string | Buffer;
}

export type ExecFn = (command: string, args: string[], options?: ExecOptions) => ExecResult;

export interface PgEndpoint {
  host: string;
  port: number;
  socketPath?: string;
}

export interface PgErrorFields {
  severity: string;
  sqlstate: string;
  message: string;
  detail?: string;
  hint?: string;
  position?: string;
  constraint?: string;
  table?: string;
  column?: string;
  raw: Record<string, string>;
}

export interface PgColumnDescription {
  name: string;
  tableOid: number;
  columnAttr: number;
  typeOid: number;
  typeSize: number;
  typeModifier: number;
  formatCode: number;
}

export interface PgResultSet {
  columns: PgColumnDescription[];
  rows: Array<Array<string | null>>;
  commandTag: string;
  copyOut?: string;
  empty: boolean;
  suspended?: boolean;
}

export interface PgNotification {
  pid: number;
  channel: string;
  payload: string;
}

export interface QueryOutcome {
  ok: boolean;
  results: PgResultSet[];
  error: PgErrorFields | null;
  txStatus: string;
  suspended: boolean;
  notifications: PgNotification[];
  protocolEvents?: string[];
}

export interface AuditSummary {
  rustFiles: number;
  crateRoots: number;
  lockPackages: number;
  containedUnsafeFiles: number;
}

export interface ReferenceBuildHandle {
  binaries: ReferenceBinarySet;
  cached: boolean;
  cacheDir?: string;
  cleanup: () => Promise<void>;
}

export interface ScenarioResult {
  detail: string;
  digest: string;
}

export interface ScenarioContext {
  reference: ReferenceBinarySet;
  candidate: CandidateBinarySet;
  sourceDir: string | null;
  assetsDir: string;
  workDir: string;
  exec: ExecFn;
  seed: number;
  queryTimeoutMs: number;
  suiteTimeoutMs: number;
  isRelease: boolean;
  requireUpstreamSlt: boolean;
}

export interface Scenario {
  id: string;
  category: CoverageCategory;
  unit: string;
  description: string;
  run: (ctx: ScenarioContext) => Promise<ScenarioResult>;
}

export interface ScenarioOutcome {
  id: string;
  category: CoverageCategory;
  unit: string;
  status: 'pass' | 'fail';
  elapsedMs: number;
  detail?: string;
  digest?: string;
  error?: string;
  phaseId?: string;
  isSetup?: boolean;
}

export interface ReleaseVerificationReport {
  status: 'passed' | 'skipped';
  reason?: string;
  buildElapsedMs?: number;
  verifyElapsedMs?: number;
  scenarios?: string[];
}

export interface DifferentialReport {
  mode: 'differential' | 'certify-reference';
  reference: {
    project: string;
    version: string;
    commit: string;
    pgControlVersion: number;
    catalogVersionNo: number;
    runtimeDetails: string | null;
  };
  seed: number;
  selected: number;
  passed: number;
  failed: number;
  audit?: AuditSummary;
  releaseVerification?: ReleaseVerificationReport;
  outcomes: ScenarioOutcome[];
}
