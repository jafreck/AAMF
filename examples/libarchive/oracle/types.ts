export const REQUIRED_BINARIES = [
  'bsdtar',
  'bsdcpio',
  'bsdcat',
  'bsdunzip',
  'libarchive-probe',
] as const;

export type BinaryName = (typeof REQUIRED_BINARIES)[number];

export type BinarySet = Record<BinaryName, string>;

export type CargoProfile = 'debug' | 'release';

export const COVERAGE_CATEGORIES = [
  'formats-and-filters',
  'upstream-and-edge-corpus',
  'streaming-and-memory',
  'core-library-and-extraction',
  'cli-tools',
  'security-and-fuzzing',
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

export interface ProbeXattr {
  name: string;
  hex: string;
}

export interface ProbeSparseSegment {
  offset: number;
  length: number;
}

export interface ProbeInspectEntry {
  pathname: string | null;
  filetype: string;
  mode: number;
  nlink?: number;
  size: number | null;
  uid: number;
  gid: number;
  uname: string | null;
  gname: string | null;
  mtime: number | null;
  mtime_nsec?: number;
  atime?: number | null;
  atime_nsec?: number;
  ctime?: number | null;
  ctime_nsec?: number;
  symlink?: string | null;
  hardlink?: string | null;
  rdevmajor?: number;
  rdevminor?: number;
  is_encrypted?: boolean;
  is_metadata_encrypted?: boolean;
  fflags?: string | null;
  acl?: string | null;
  acl_default?: string | null;
  xattrs?: ProbeXattr[];
  sparse?: ProbeSparseSegment[];
  data_bytes?: number | null;
  sha256?: string | null;
}

export interface ProbeInspectResult {
  status: string;
  format?: string | null;
  format_code?: number;
  filters?: string[];
  error?: string | null;
  entries?: ProbeInspectEntry[];
}

export interface NormalizedInspectEntry {
  pathname: string | null;
  filetype: string;
  mode: number;
  nlink: number | null;
  size: number | null;
  uid: number;
  gid: number;
  uname: string | null;
  gname: string | null;
  mtime: number | null;
  mtime_nsec: number;
  atime: number | null;
  atime_nsec: number;
  ctime: number | null;
  ctime_nsec: number;
  symlink: string | null;
  hardlink: string | null;
  rdevmajor: number;
  rdevminor: number;
  is_encrypted: boolean;
  is_metadata_encrypted: boolean;
  fflags: string | null;
  acl: string | null;
  acl_default: string | null;
  xattrs: ProbeXattr[];
  sparse: ProbeSparseSegment[];
  data_bytes: number | null;
  sha256: string | null;
}

export interface NormalizedInspectResult {
  status: string;
  format: string | null;
  filters: string[];
  entries: NormalizedInspectEntry[];
}

export interface ProbeReadDiskEntry {
  pathname: string;
  filetype: string;
  mode?: number;
  size: number;
  nlink: number;
  uid?: number;
  gid?: number;
  uname?: string | null;
  gname?: string | null;
  mtime?: number | null;
  mtime_nsec?: number;
  symlink?: string | null;
  rdevmajor?: number;
  rdevminor?: number;
  fflags?: string | null;
  xattrs?: ProbeXattr[];
  sparse?: ProbeSparseSegment[];
}

export interface NormalizedReadDiskEntry {
  pathname: string;
  filetype: string;
  mode: number | null;
  size: number | null;
  nlink: number | null;
  uid: number | null;
  gid: number | null;
  uname: string | null;
  gname: string | null;
  mtime: number | null;
  symlink: string | null;
  rdevmajor: number;
  rdevminor: number;
  fflags: string | null;
  xattrs: ProbeXattr[];
  sparse: ProbeSparseSegment[];
}

export interface ProbeMatchResult {
  matched: string[];
  excluded: string[];
  unmatched_inclusions: string[];
}

export interface ProbeLinkResolverEntry {
  pathname: string | null;
  hardlink: string | null;
  size: number;
  nlink: number;
}

export interface ProbeLinkResolverResult {
  entries: ProbeLinkResolverEntry[];
}

export interface InspectOptions {
  raw?: boolean;
  skipData?: boolean;
  noSeek?: boolean;
  chunkSize?: number;
  maxExpandBytes?: number;
  passphrases?: string[];
  options?: string[];
}

export interface CreateEntrySpec {
  pathname: string;
  filetype?: 'file' | 'dir' | 'symlink' | 'char' | 'block' | 'fifo' | 'socket';
  mode?: number;
  uid?: number;
  gid?: number;
  uname?: string;
  gname?: string;
  ino?: number;
  nlink?: number;
  dev?: number;
  mtime?: number;
  mtimeNsec?: number;
  atime?: number;
  atimeNsec?: number;
  ctime?: number;
  ctimeNsec?: number;
  symlink?: string;
  hardlink?: string;
  rdev?: readonly [number, number];
  size?: number;
  fflags?: string;
  acl?: string;
  aclDefault?: string;
  xattrs?: readonly (readonly [string, string])[];
  sparse?: readonly (readonly [number, number])[];
  dataB64?: string;
}

export interface CreateSpec {
  format: string;
  filters?: readonly string[];
  options?: readonly string[];
  passphrase?: string;
  bytesPerBlock?: number;
  bytesInLastBlock?: number;
  entries: readonly CreateEntrySpec[];
}

export interface MatchSpec {
  includePatterns?: readonly string[];
  excludePatterns?: readonly string[];
  includeMtimeNewer?: number;
  includeMtimeOlder?: number;
  includeUid?: number;
  includeGid?: number;
  includeUname?: string;
  includeGname?: string;
}

export interface ZipWireExpectation {
  requireZip64?: boolean;
  expectedAesStrength?: number;
  expectedMethod?: number;
}

export interface SnapshotEntry {
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  mode?: number;
  size?: number;
  sha256?: string;
  hardlinkGroup?: number | null;
  target?: string;
  mtime?: number;
  mtimeNsec?: number;
  isSparseOnDisk?: boolean;
}

export interface ProducedArchive {
  label: string;
  path: string;
  format?: string;
  inspectOpts?: InspectOptions;
  selfInspected?: NormalizedInspectResult;
  passphrase?: string;
  wrongPassphrase?: string;
  crossExtract?: boolean;
  stripDiskTimes?: boolean;
  cliInterop?: 'bsdtar' | 'bsdcpio' | 'bsdcat' | 'bsdunzip';
  cliMember?: string;
}

export interface ScenarioRunOutput {
  result: unknown;
  producedArchives: ProducedArchive[];
}

export interface AuditSummary {
  rustFiles: number;
  crateRoots: number;
  lockPackages: number;
}

export interface ReferenceBuildHandle {
  binaries: BinarySet;
  rusageExec?: string;
  cached: boolean;
  cacheDir?: string;
  cleanup: () => Promise<void>;
}

export interface ScenarioOutcome {
  id: string;
  category: CoverageCategory;
  unit: string;
  status: 'pass' | 'fail';
  elapsedMs: number;
  detail?: string;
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
