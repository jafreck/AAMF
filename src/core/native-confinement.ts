import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import pLimit from 'p-limit';
import type { AgentName } from '../agents/types.js';
import { verifyNativeWorktreeOwnership } from './native-git-run.js';
import { WorkspaceIsolationError, type WorkspaceIsolationPolicy } from './workspace-isolation.js';

export interface NativeConfinement {
  operatorRoot: string;
  gitDir: string;
  controlDir: string;
  stateDir: string;
  sourceRoot: string;
  extraPath?: readonly string[];
}

interface ProtectedCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cleanup: () => Promise<void>;
  /** Promotes this command's verified `CARGO_TARGET_DIR` into the warm CoW seed cache (controlDir only). */
  promoteCargoSeed?: () => Promise<void>;
}

interface HostMount { at: string; device: string; root: string }
interface ValidatedPolicy extends NativeConfinement {
  mounts: HostMount[];
  protectedIds: Set<string>;
  protectedAncestors: Set<string>;
}

interface Grants {
  worktree: string;
  writeTarget: boolean;
  read: string[];
  writeDirs: string[];
  writeFiles: string[];
  readOnlyFiles: string[];
}

const execute = promisify(execFile);
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const cargoSeedLocks = new Map<string, ReturnType<typeof pLimit>>();

function cargoSeedLock(stateDir: string): ReturnType<typeof pLimit> {
  let lock = cargoSeedLocks.get(stateDir);
  if (!lock) {
    lock = pLimit(1);
    cargoSeedLocks.set(stateDir, lock);
  }
  return lock;
}

/**
 * Validate and sanitize a privately cloned directory tree top-down.
 * Rejects symlinks, special files (FIFOs/sockets/devices), hard links (`nlink > 1`),
 * and special permission bits (setuid/setgid/sticky), and normalizes directory/file
 * modes so subsequent sandboxed invocations and `rm -rf` cleanup never hit `EACCES`.
 */
export async function sanitizeClonedSeedTree(root: string): Promise<boolean> {
  const rootInfo = await lstat(root).catch(() => undefined);
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return false;
  await chmod(root, 0o700);
  const entries = await readdir(root);
  for (const name of entries) {
    const entryPath = join(root, name);
    const info = await lstat(entryPath).catch(() => undefined);
    if (!info) return false;
    if (info.isSymbolicLink()) return false;
    if ((info.mode & 0o7000) !== 0) return false;
    if (info.isDirectory()) {
      if (!await sanitizeClonedSeedTree(entryPath)) return false;
    } else if (info.isFile()) {
      if (info.nlink > 1) return false;
      const desiredMode = (info.mode & 0o100) !== 0 ? 0o700 : 0o600;
      if ((info.mode & 0o777) !== desiredMode) {
        await chmod(entryPath, desiredMode);
      }
    } else {
      return false;
    }
  }
  return true;
}

/** Ensure any read-only directories inside `root` are writable before `rm -rf`. */
export async function makeTreeRemovable(root: string): Promise<void> {
  const info = await lstat(root).catch(() => undefined);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return;
  await chmod(root, 0o700).catch(() => undefined);
  for (const name of await readdir(root).catch(() => [])) {
    await makeTreeRemovable(join(root, name));
  }
}

async function hasDisallowedEntries(root: string): Promise<boolean> {
  const entries = await readdir(root);
  for (const name of entries) {
    const entryPath = join(root, name);
    const info = await lstat(entryPath).catch(() => undefined);
    if (!info || info.isSymbolicLink() || (info.mode & 0o7000) !== 0) return true;
    if (info.isDirectory()) {
      if ((info.mode & 0o700) !== 0o700) return true;
      if (await hasDisallowedEntries(entryPath)) return true;
    } else if (info.isFile()) {
      if (info.nlink > 1) return true;
    } else {
      return true;
    }
  }
  return false;
}

async function cloneDirCow(src: string, dest: string): Promise<boolean> {
  try {
    if (process.platform === 'darwin') {
      await execute('/bin/cp', ['-cRP', `${src}/.`, dest], { timeout: 30_000 });
      return true;
    }
    if (process.platform === 'linux') {
      await execute('/bin/cp', ['--reflink=always', '-RP', '--preserve=timestamps', `${src}/.`, dest], { timeout: 30_000 });
      return true;
    }
  } catch {
    // Filesystem may not support CoW/reflinks; fall back cleanly to an empty target dir.
  }
  return false;
}

async function assertCanonicalRealDir(dir: string): Promise<boolean> {
  const info = await lstat(dir).catch(() => undefined);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return false;
  const real = await realpath(dir).catch(() => undefined);
  return real === dir;
}

async function seedCargoTargetDir(stateDir: string, destTargetDir: string): Promise<void> {
  const seedDir = join(stateDir, 'cargo-target-seed');
  await cargoSeedLock(stateDir)(async () => {
    if (!await assertCanonicalRealDir(seedDir)) return;
    if (!await assertCanonicalRealDir(destTargetDir)) return;
    const entries = await readdir(seedDir).catch(() => undefined);
    if (!entries || entries.length === 0) return;
    if (await hasDisallowedEntries(seedDir).catch(() => true)) return;
    const cloned = await cloneDirCow(seedDir, destTargetDir);
    if (cloned) {
      await rm(join(destTargetDir, '.cargo-lock'), { force: true }).catch(() => undefined);
    } else {
      // Remove any partial copy if CoW failed midway.
      for (const child of await readdir(destTargetDir).catch(() => [])) {
        await rm(join(destTargetDir, child), { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });
}

async function promoteCargoTargetSeed(stateDir: string, sourceTargetDir: string): Promise<void> {
  const seedDir = join(stateDir, 'cargo-target-seed');
  await cargoSeedLock(stateDir)(async () => {
    // Reject symlinks or path aliases on sourceTargetDir before reading with host privileges.
    if (!await assertCanonicalRealDir(sourceTargetDir)) return;
    const entries = await readdir(sourceTargetDir).catch(() => undefined);
    if (!entries || entries.length === 0) return;
    const tmpDir = join(stateDir, `cargo-target-seed.tmp-${randomUUID().slice(0, 8)}`);
    const oldDir = join(stateDir, `cargo-target-seed.old-${randomUUID().slice(0, 8)}`);
    await mkdir(tmpDir, { mode: 0o700 });
    try {
      const cloned = await cloneDirCow(sourceTargetDir, tmpDir);
      if (!cloned) {
        await makeTreeRemovable(tmpDir);
        await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        return;
      }
      // Validate and sanitize tmpDir AFTER cloning (outside any confined process's write scope)
      // to eliminate post-exit TOCTOU races and normalize read-only directory modes.
      const safe = await sanitizeClonedSeedTree(tmpDir).catch(() => false);
      if (!safe) {
        await makeTreeRemovable(tmpDir);
        await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        return;
      }
      await rm(join(tmpDir, '.cargo-lock'), { force: true }).catch(() => undefined);
      const existingStat = await lstat(seedDir).catch(() => undefined);
      if (existingStat) {
        await rename(seedDir, oldDir);
      }
      try {
        await rename(tmpDir, seedDir);
      } catch (err) {
        if (existingStat) await rename(oldDir, seedDir).catch(() => undefined);
        throw err;
      }
      if (existingStat) {
        await makeTreeRemovable(oldDir);
        await rm(oldDir, { recursive: true, force: true }).catch(() => undefined);
      }
    } catch {
      await makeTreeRemovable(tmpDir);
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}

function requireSafe(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new WorkspaceIsolationError(`Native process confinement: ${detail}`);
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function overlaps(left: string, right: string): boolean {
  // Default APFS is case insensitive. Be conservative even on case-sensitive APFS volumes.
  if (process.platform === 'darwin') [left, right] = [left.toLowerCase(), right.toLowerCase()];
  return inside(left, right) || inside(right, left);
}

async function fileId(path: string): Promise<string> {
  const { dev, ino } = await lstat(path, { bigint: true });
  return `${dev}:${ino}`;
}

async function linuxMounts(): Promise<HostMount[]> {
  if (process.platform !== 'linux') return [];
  const unescape = (path: string) => path.replace(/\\([0-7]{3})/g, (_, n: string) => String.fromCharCode(parseInt(n, 8)));
  return (await readFile('/proc/self/mountinfo', 'utf8')).trimEnd().split('\n').map(line => {
    const [, , device, root, at] = line.split(' ');
    requireSafe(device && root && at, 'unrecognized Linux mount table');
    return { at: unescape(at), device, root: unescape(root) };
  }).sort((a, b) => b.at.length - a.at.length);
}

async function assertGrantLocation(policy: ValidatedPolicy, path: string): Promise<void> {
  const candidate = policy.mounts.find(mount => inside(mount.at, path));
  for (const forbidden of [policy.operatorRoot, policy.gitDir, policy.sourceRoot]) {
    requireSafe(!overlaps(forbidden, path), `write grant ${path} overlaps protected root ${forbidden}`);
    const blocked = policy.mounts.find(mount => inside(mount.at, forbidden));
    if (candidate && blocked && candidate.device === blocked.device) {
      requireSafe(!overlaps(join(candidate.root, relative(candidate.at, path)), join(blocked.root, relative(blocked.at, forbidden))),
        `write grant aliases a protected mount: ${path}`);
    }
  }
  const existing = await existingAncestor(path);
  if (existing === path) requireSafe(!policy.protectedAncestors.has(await fileId(path)), `write grant contains a protected root: ${path}`);
  for (let dir = existing; dirname(dir) !== dir; dir = dirname(dir)) {
    requireSafe(!policy.protectedIds.has(await fileId(dir)), `write grant aliases a protected root: ${path}`);
  }
}

async function canonicalDir(path: string): Promise<string> {
  requireSafe(isAbsolute(path) && resolve(path) === path && !/\p{Cc}/u.test(path), `invalid absolute path ${path}`);
  const canonical = await realpath(path);
  requireSafe((await stat(canonical)).isDirectory() && dirname(canonical) !== canonical, `invalid root ${path}`);
  return canonical;
}

async function validatePolicy(input: NativeConfinement): Promise<ValidatedPolicy> {
  // The trusted launcher itself must not load a host library relative to an
  // untrusted cwd before installing the kernel policy.
  for (const key of Object.keys(process.env)) {
    if (/^(?:LD_|DYLD_)/.test(key)) requireSafe(!process.env[key], `unset ${key} before starting a native process`);
  }
  const [operatorRoot, gitDir, controlDir, stateDir, sourceRoot] = await Promise.all([
    canonicalDir(input.operatorRoot), canonicalDir(input.gitDir), canonicalDir(input.controlDir),
    canonicalDir(input.stateDir), canonicalDir(input.sourceRoot),
  ]);
  const forbidden = [operatorRoot, gitDir, sourceRoot];
  const ancestors = new Set<string>();
  for (const root of forbidden) {
    for (let dir = root; dirname(dir) !== dir && !ancestors.has(dir); dir = dirname(dir)) ancestors.add(dir);
  }
  const policy = { operatorRoot, gitDir, controlDir, stateDir, sourceRoot, mounts: await linuxMounts(),
    protectedIds: new Set(await Promise.all(forbidden.map(fileId))),
    protectedAncestors: new Set(await Promise.all([...ancestors].map(fileId))) };
  requireSafe(stateDir === input.stateDir && controlDir === input.controlDir &&
    controlDir === join(stateDir, 'native-worktrees', 'control'), 'state and control must be real, designated native directories');
  await assertGrantLocation(policy, stateDir);
  return policy;
}

/** The selection comes from the runtime, NOT a marker or a sandbox label supplied by the worker. */
async function ownedTree(policy: ValidatedPolicy, path: string): Promise<string> {
  const dir = await canonicalDir(path);
  const parts = relative(policy.stateDir, dir).split(sep);
  requireSafe(path === dir && (dir === policy.controlDir ||
    (parts.length === 3 && parts[0] === 'workspaces' && parts[2] === 'target') ||
    (parts.length === 2 && parts[0] === 'integrator-verify')), `not a designated native worktree: ${path}`);
  await assertGrantLocation(policy, dir);
  await verifyNativeWorktreeOwnership(policy.stateDir, policy.gitDir, dir, policy.operatorRoot);
  return dir;
}

async function assertNoAliases(root: string, mounts: readonly string[]): Promise<void> {
  // A read-only bind/profile on the *other* name does not protect an inode already
  // hard-linked into a writable tree. Never follow symlinks while checking it.
  requireSafe(!mounts.some(mount => inside(root, mount)), `nested mount in writable tree ${root}`);
  const rootDev = (await lstat(root)).dev;
  const visit = async (path: string): Promise<void> => {
    const info = await lstat(path);
    requireSafe(info.dev === rootDev, `nested filesystem in writable tree: ${path}`);
    if (!info.isDirectory()) {
      requireSafe((info.isFile() || info.isSymbolicLink()) && info.nlink === 1,
        `special file or hard link in writable tree: ${path}`);
      return;
    }
    for (const name of await readdir(path)) await visit(join(path, name));
  };
  await visit(root);
}

async function existingAncestor(path: string): Promise<string> {
  try {
    // lstat first: a dangling symlink is NOT an absent, safe output path.
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return existingAncestor(dirname(path));
    throw error;
  }
  requireSafe(await realpath(path) === path, `symlink in proposed grant ${path}`);
  return path;
}

interface AgentRequest {
  backend: 'copilot' | 'claude';
  agent: AgentName;
  workItemId: string;
  canWrite: boolean;
  cwd: string;
  contextPath: string;
  outputPath: string;
  isolation?: WorkspaceIsolationPolicy;
  mcpServers?: Record<string, Record<string, unknown>>;
  signal?: AbortSignal;
}

async function agentGrants(policy: ValidatedPolicy, request: AgentRequest): Promise<Grants> {
  const { isolation } = request;
  const tree = await ownedTree(policy, isolation?.workspaceTargetDir ?? policy.controlDir);
  const migration = dirname(policy.stateDir);
  const kb = join(migration, 'knowledge-base');
  const planning = join(migration, 'artifacts', 'planning');
  const evidence = [kb, join(migration, 'artifacts'), join(migration, 'logs', 'commands'), join(migration, 'reports')];
  for (const dir of evidence) await existingAncestor(dir);
  requireSafe(await realpath(request.contextPath) === request.contextPath && (await lstat(request.contextPath)).isFile() &&
    (isolation || inside(join(migration, 'artifacts', 'contexts'), request.contextPath)), 'unexpected scenario context');
  const grants: Grants = {
    worktree: tree, writeTarget: false,
    read: [request.contextPath, ...evidence],
    writeDirs: [], writeFiles: [], readOnlyFiles: [],
  };
  if (isolation) {
    requireSafe(dirname(tree) === isolation.workspaceRoot &&
      relative(policy.stateDir, tree).split(sep)[0] === 'workspaces' &&
      isolation.workspaceArtifactsDir === join(dirname(tree), 'artifacts') &&
      request.cwd === tree && isolation.disableSharedTargetKb && !request.mcpServers?.['aamf-kb-target'],
    'inconsistent isolated native worker directories or shared target KB');
    requireSafe(inside(isolation.workspaceArtifactsDir, request.contextPath) &&
      await realpath(request.contextPath) === request.contextPath, 'worker context is not private');
  } else {
    requireSafe(request.cwd === tree, 'non-worker native agents must launch in the designated control worktree');
  }
  if (!request.canWrite) return grants;
  const output = request.outputPath;
  requireSafe(isAbsolute(output) && resolve(output) === output, `invalid scenario output ${output}`);
  await assertGrantLocation(policy, output);
  if (!isolation && request.agent === 'knowledge-builder') {
    const modules = join(kb, 'modules');
    const chunk = /^kb-chunk-\d+$/.test(request.workItemId);
    requireSafe(output === kb || (chunk && output === modules), `unexpected knowledge output ${output}`);
    await existingAncestor(modules);
    await mkdir(modules, { recursive: true, mode: 0o700 });
    if (request.workItemId !== 'kb-synthesis') grants.writeDirs.push(modules);
    if (!chunk) {
      grants.writeFiles.push(...['index', 'architecture', 'patterns', 'data-models', 'integrations'].map(name => join(kb, `${name}.md`)));
    }
  } else if (!isolation && request.agent === 'migration-planner' && output === planning) {
    await mkdir(planning, { recursive: true, mode: 0o700 });
    for (const name of ['strategy.md', 'compilation-units.json', 'competing-strategies.md']) {
      grants.writeFiles.push(join(planning, name));
    }
  } else {
    requireSafe(request.agent !== 'knowledge-builder' && request.agent !== 'migration-planner' &&
      inside(tree, output) && !inside(join(tree, '.git'), output), `unexpected output for ${request.agent}: ${output}`);
    grants.writeTarget = true;
  }
  return grants;
}

const systemRead = [
  '/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt/homebrew', '/nix/store',
  '/etc/ssl', '/etc/alternatives', '/etc/hosts', '/etc/localtime', '/etc/resolv.conf', '/etc/ld.so.cache',
  '/etc/nsswitch.conf', '/etc/passwd', '/etc/group', '/System', '/Library/Developer', '/Applications/Xcode.app',
  // Full Xcode.app xcrun/xcodebuild reads the root-owned license-agreement plist and dlopens
  // CoreDevice -> MobileDevice, which symlinks into SIP-protected Apple private frameworks.
  '/Library/Apple/System/Library/PrivateFrameworks', '/Library/Preferences/com.apple.dt.Xcode.plist',
  '/private/var/db/xcode_select_link', '/dev/null', '/dev/urandom', '/dev/random', '/dev/zero',
];

async function readRoots(paths: readonly string[]): Promise<string[]> {
  const roots = new Set<string>();
  for (const path of paths) {
    try {
      const canonical = await realpath(path);
      requireSafe(isAbsolute(path) && dirname(canonical) !== canonical, `unsafe read root ${path}`);
      roots.add(path);
      roots.add(canonical);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  // Bind parents before children; writable overrides are installed separately.
  return [...roots].sort((a, b) => a.length - b.length);
}

interface SandboxPaths {
  read: string[];
  dirs: string[];
  files: string[];
  readOnlyFiles: string[];
}

function lorePorts(agent: AgentRequest): number[] {
  const ports = new Set<number>();
  for (const cfg of Object.values(agent.mcpServers ?? {})) {
    const url = new URL(String(cfg.url));
    requireSafe(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
      url.port !== '' && !url.username && !url.password, 'only a port-bound loopback Lore endpoint is supported');
    ports.add(Number(url.port));
  }
  return [...ports];
}

/** Only provider CLIs get networking and TLS trust-root lookup; offline commands stay isolated. */
export function nativeMacSandboxProfile(paths: SandboxPaths, agentPorts?: readonly number[]): string {
  const pathRules = (type: 'subpath' | 'literal', entries: readonly string[]) =>
    entries.map(path => `(${type} ${JSON.stringify(path)})`).join(' ');
  const rules = [
    '(version 1)', '(deny default)',
    '(allow process-exec process-fork sysctl-read file-read-metadata)',
    '(allow file-read* (literal "/"))',
    '(allow signal (target same-sandbox))',
    `(allow file-read* file-map-executable ${pathRules('subpath', paths.read)})`,
    `(allow file-read* file-map-executable file-write* ${pathRules('subpath', paths.dirs)} ${pathRules('literal', paths.files)})`,
    '(allow file-write-data (literal "/dev/null"))',
    '(deny file-link)',
    // Keep ownership directories (and all Git markers) immutable, including on rename.
    `(deny file-write* ${pathRules('literal', paths.dirs)} ${pathRules('subpath', paths.readOnlyFiles)})`,
  ];
  if (agentPorts) {
    // Security.framework requires com.apple.SecurityServer to load system root CAs from
    // /System/Library/Keychains/SystemRootCertificates.keychain. Host user and system
    // keychains remain inaccessible because ~/Library/Keychains and /Library/Keychains
    // are excluded from file-read* and HOME points to an empty scratch directory.
    rules.push(
      `(allow network-outbound (remote tcp "*:443") ${agentPorts.map(p => `(remote tcp "localhost:${p}")`).join(' ')} (literal "/private/var/run/mDNSResponder"))`,
      '(allow mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.trustd.agent") (global-name "com.apple.SecurityServer"))',
    );
  }
  return rules.join('\n');
}

/** Enforce kernel Landlock ABI v4 TCP port rules without depending on util-linux 2.42+ setpriv. */
export function linuxLandlockTcpArgs(agentPorts: readonly number[]): string[] {
  const ports = [...new Set([53, 443, ...agentPorts])];
  for (const port of ports) requireSafe(Number.isInteger(port) && port >= 1 && port <= 65_535, `invalid TCP port ${port}`);
  const script = [
    'import ctypes,os,struct,sys',
    'c=ctypes.CDLL(None,use_errno=True);c.syscall.restype=ctypes.c_long',
    'def k(n,*a):',
    ' r=c.syscall(ctypes.c_long(n),*a)',
    ' if r<0:sys.exit(f"landlock syscall {n}: {os.strerror(ctypes.get_errno())}")',
    ' return r',
    'if c.prctl(ctypes.c_int(38),ctypes.c_ulong(1),ctypes.c_ulong(0),ctypes.c_ulong(0),ctypes.c_ulong(0))<0:sys.exit(f"prctl: {os.strerror(ctypes.get_errno())}")',
    'attr=ctypes.create_string_buffer(struct.pack("<QQ",0,3),16)',
    'fd=k(444,attr,ctypes.c_size_t(16),ctypes.c_uint32(0))',
    `for p in (${ports.join(',')},):k(445,ctypes.c_int(fd),ctypes.c_uint32(2),ctypes.create_string_buffer(struct.pack("<QQ",2,p),16),ctypes.c_uint32(0))`,
    'k(446,ctypes.c_int(fd),ctypes.c_uint32(0));os.close(fd);os.execv(sys.argv[1],sys.argv[1:])',
  ].join('\n');
  return ['/usr/bin/python3', '-I', '-B', '-c', script];
}

/** Only provider CLIs get networking; the kernel must enforce TCP port restrictions before exec. */
export function nativeBubblewrapArgs(paths: SandboxPaths, agentPorts?: readonly number[]): string[] {
  const args = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL'];
  if (agentPorts) args.push('--share-net');
  for (const path of paths.read) {
    if (!inside('/dev', path)) args.push('--ro-bind', path, path);
  }
  args.push('--proc', '/proc', '--dev', '/dev');
  for (const path of [...paths.dirs, ...paths.files]) args.push('--bind', path, path);
  for (const file of paths.readOnlyFiles) args.push('--ro-bind', file, file);
  // Make the root tmpfs (and every synthesized ancestor directory) read-only without affecting child --bind mounts.
  args.push('--remount-ro', '/', '--');
  if (agentPorts) args.push(...linuxLandlockTcpArgs(agentPorts));
  return args;
}

// Mount namespaces alone don't prevent connecting to an AF_UNIX socket inode
// in a read-only mount. Permit only IP and anonymous stream/seqpacket socketpairs; for
// online agents Landlock can mediate TCP but NOT UDP/SCTP/raw sockets.
function linuxSocketFilter(online: boolean): Buffer {
  const arch = process.arch;
  requireSafe(arch === 'x64' || arch === 'arm64', `unsupported bwrap seccomp architecture ${arch}`);
  const load = (offset: number) => [0x20, 0, 0, offset];
  const eq = (value: number, yes: number, no: number) => [0x15, yes, no, value];
  const ret = (value: number) => [0x06, 0, 0, value];
  const deny = ret(0x00050001), allow = ret(0x7fff0000); // SECCOMP_RET_ERRNO|EPERM, ALLOW
  const oneOf = (...values: number[]) => [...values.map((v, i) => eq(v, values.length - i, 0)), deny];
  const stream = [load(24), [0x54, 0, 0, 0xf], ...oneOf(1)]; // args[1] & SOCK_TYPE_MASK
  const socket = [load(16), ...oneOf(2, 10), ...(online ? [...stream, load(32), ...oneOf(0, 6)] : []), allow];
  // Anonymous socketpairs cannot connect to host AF_UNIX paths; Rust Command::spawn uses SOCK_SEQPACKET (5) on fork+pre_exec.
  const pair = [load(24), [0x54, 0, 0, 0xf], ...oneOf(1, 5), allow];
  const code = [
    load(4), eq(arch === 'x64' ? 0xc000003e : 0xc00000b7, 1, 0), ret(0x80000000),
    load(0), [0x35, 0, 1, 0x40000000], deny, // exclude the alternate x32 syscall table
    eq(425, 0, 1), deny, // io_uring_setup: alternate socket operations
    eq(arch === 'x64' ? 41 : 198, 0, socket.length), ...socket,
    eq(arch === 'x64' ? 53 : 199, 0, pair.length), ...pair, allow,
  ];
  const out = Buffer.alloc(code.length * 8);
  code.forEach(([op, yes, no, value], i) => {
    out.writeUInt16LE(op!, i * 8); out[i * 8 + 2] = yes!; out[i * 8 + 3] = no!;
    out.writeUInt32LE(value!, i * 8 + 4);
  });
  return out;
}

function searchPath(extra: readonly string[]): string {
  return [...new Set([...extra, ...(process.env.PATH ?? '').split(delimiter), '/usr/bin', '/bin']
    .filter(path => isAbsolute(path)))].join(delimiter);
}

async function cliPackageRoots(program: string, backend: AgentRequest['backend']): Promise<string[]> {
  // npm launchers may reside in a user prefix instead of /usr or a Homebrew prefix.
  const pkg = backend === 'copilot' ? 'copilot' : 'claude-code';
  const scope = backend === 'copilot' ? '@github' : '@anthropic-ai';
  for (let dir = dirname(await realpath(program)); dirname(dir) !== dir; dir = dirname(dir)) {
    if (basename(dir) === pkg && basename(dirname(dir)) === scope && basename(dirname(dirname(dir))) === 'node_modules') {
      return [dir, join(dirname(dir), `${pkg}-${process.platform}-${process.arch}`)];
    }
  }
  return [];
}

async function executablePath(name: string, path: string): Promise<string> {
  requireSafe(isAbsolute(name) || (name !== '' && !name.includes(sep)), `invalid executable ${name}`);
  for (const candidate of isAbsolute(name) ? [name] : path.split(delimiter).map(dir => join(dir, name))) {
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch { /* try the next absolute PATH entry */ }
  }
  throw new WorkspaceIsolationError(`Native process confinement: executable not available: ${name}`);
}

async function configureToolchain(env: NodeJS.ProcessEnv, mac: boolean, read: string[]): Promise<void> {
  if (mac) {
    const active = await realpath('/private/var/db/xcode_select_link').catch(() => '/Library/Developer/CommandLineTools');
    const clt = active === '/Library/Developer/CommandLineTools';
    if (clt || active === '/Applications/Xcode.app/Contents/Developer') {
      // Avoid xcrun's per-user preference/cache service; point at the installed compiler and SDK directly.
      const bin = clt ? join(active, 'usr', 'bin') : join(active, 'Toolchains', 'XcodeDefault.xctoolchain', 'usr', 'bin');
      const sdk = join(active, ...(clt ? [] : ['Platforms', 'MacOSX.platform', 'Developer']), 'SDKs', 'MacOSX.sdk');
      if (await stat(sdk).then(s => s.isDirectory(), () => false)) {
        env.DEVELOPER_DIR = active;
        env.SDKROOT = sdk;
        env.PATH = [bin, env.PATH].join(delimiter);
      }
    }
  }
  // Only public crates.io index/archive data; Cargo's lock, unpacked sources, credentials,
  // build artifacts and HOME stay private. Never reuse a host credential/config file.
  for (const kind of ['cache', 'index']) {
    const source = join(homedir(), '.cargo', 'registry', kind);
    for (const item of await readdir(source, { withFileTypes: true }).catch(() => [])) {
      if (!item.isDirectory() || !/^index\.crates\.io-[0-9a-f]{16}$/.test(item.name)) continue;
      const cache = join(source, item.name);
      if (await realpath(cache) !== cache) continue;
      const dest = join(env.CARGO_HOME!, 'registry', kind);
      await mkdir(dest, { recursive: true, mode: 0o700 });
      await symlink(cache, join(dest, item.name));
      read.push(cache);
    }
  }
}

async function prepare(
  policy: ValidatedPolicy, grants: Grants, executable: string, extraPath: readonly string[], agent?: AgentRequest,
): Promise<ProtectedCommand & { wrapper: string }> {
  const mac = process.platform === 'darwin';
  requireSafe(mac || process.platform === 'linux', `unsupported platform ${process.platform}`);
  const sandbox = mac ? '/usr/bin/sandbox-exec' : '/usr/bin/bwrap';
  await access(sandbox, constants.X_OK).catch(() => { throw new WorkspaceIsolationError(`Native process confinement requires ${sandbox}`); });
  if (!mac && agent) await access('/usr/bin/python3', constants.X_OK).catch(() => {
    throw new WorkspaceIsolationError('Native Linux provider access requires /usr/bin/python3 for Landlock TCP rules');
  });
  const toolDirs = extraPath.map(dir => dir.replace(/^~(?=\/|$)/, homedir()));
  const path = searchPath(toolDirs);
  const program = await executablePath(executable, path);
  const invocationDir = join(policy.stateDir, `native-process-${randomUUID()}`);
  const scratch = join(invocationDir, 'scratch');
  // Place CARGO_TARGET_DIR directly under non-writable invocationDir (not inside writable scratch)
  // so confined processes cannot unlink or replace the directory inode with a symlink.
  const cargoTargetDir = join(invocationDir, 'cargo-target');
  const wrapper = join(invocationDir, 'launch');
  const placeholders: { path: string; ino: bigint }[] = [];
  await mkdir(invocationDir, { mode: 0o700 });
  const cleanup = async (): Promise<void> => {
    try {
      for (const entry of placeholders) {
        const info = await lstat(entry.path, { bigint: true }).catch(() => undefined);
        if (info?.ino === entry.ino && info.size === 0n) await rm(entry.path);
      }
    } finally {
      await makeTreeRemovable(invocationDir);
      await rm(invocationDir, { recursive: true, force: true });
    }
  };
  try {
    await mkdir(scratch, { mode: 0o700 });
    await mkdir(cargoTargetDir, { mode: 0o700 });
    const env: NodeJS.ProcessEnv = {
      PATH: path, LANG: 'en_US.UTF-8', HOME: join(scratch, 'home'), TMPDIR: join(scratch, 'tmp'),
      XDG_CACHE_HOME: join(scratch, 'cache'), XDG_CONFIG_HOME: join(scratch, 'config'), XDG_DATA_HOME: join(scratch, 'data'),
      XDG_RUNTIME_DIR: join(scratch, 'run'), CARGO_HOME: join(scratch, 'cargo'), CARGO_TARGET_DIR: cargoTargetDir,
      RUSTUP_HOME: join(homedir(), '.rustup'), RUSTUP_AUTO_INSTALL: '0',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    };
    for (const value of Object.values(env)) {
      if (value && inside(scratch, value)) await mkdir(value, { mode: 0o700 });
    }
    await seedCargoTargetDir(policy.stateDir, cargoTargetDir);
    const tools: string[] = agent ? await cliPackageRoots(program, agent.backend) : [];
    for (const dir of toolDirs) {
      const bin = await canonicalDir(dir);
      requireSafe(!inside(bin, homedir()) && ![policy.stateDir, policy.operatorRoot, policy.gitDir].some(root => overlaps(root, bin)),
        `tool directory overlaps a protected location: ${dir}`);
      tools.push(dir, bin);
    }
    await configureToolchain(env, mac, tools);
    const dirs = [...grants.writeDirs, ...(grants.writeTarget ? [grants.worktree] : [])];
    const mounts = policy.mounts.map(mount => mount.at);
    for (const dir of dirs) await assertNoAliases(dir, mounts);
    for (const file of grants.writeFiles) {
      const ancestor = await existingAncestor(file);
      if (ancestor === file) {
        requireSafe((await lstat(file)).isFile(), `not a regular output: ${file}`);
        await assertNoAliases(file, mounts);
      } else if (!mac) {
        // A writable file bind needs an inode. Never grant the containing planning directory.
        const fd = await open(file, 'wx', 0o600);
        try { placeholders.push({ path: file, ino: (await fd.stat({ bigint: true })).ino }); }
        finally { await fd.close(); }
      }
    }
    for (const path of [join(homedir(), '.cargo', 'bin'), join(homedir(), '.rustup', 'toolchains'), join(homedir(), '.rustup', 'settings.toml')]) {
      if (await realpath(path).catch(() => undefined) === path) tools.push(path);
    }
    const read = await readRoots([...systemRead, ...tools, program, process.execPath, policy.gitDir, policy.sourceRoot, grants.worktree, ...grants.read]);
    const paths = { read, dirs: [...dirs, scratch, cargoTargetDir], files: grants.writeFiles, readOnlyFiles: [
      ...grants.readOnlyFiles, ...(grants.writeTarget ? [join(grants.worktree, '.git')] : []),
    ] };
    const command = mac ? sandbox : '/bin/sh';
    const ports = agent && lorePorts(agent);
    let prefix: string[];
    if (mac) {
      prefix = ['-p', nativeMacSandboxProfile(paths, ports)];
    } else {
      const filter = join(invocationDir, 'sockets.bpf');
      if (agent) env.RES_OPTIONS = 'use-vc'; // glibc DNS over TCP, not unrestricted UDP
      await writeFile(filter, linuxSocketFilter(Boolean(agent)), { flag: 'wx', mode: 0o400 });
      // The script is constant. "$@" is the literal argument vector (never shell source).
      // Preserve the actual spawn cwd: differential/capture may start in a read-only tree.
      prefix = ['-p', '-c', 'exec /usr/bin/bwrap --seccomp 3 --chdir "$PWD" "$@" 3<"$0"', filter, ...nativeBubblewrapArgs(paths, ports)];
    }
    try {
      await execute(command, [...prefix, '/usr/bin/true'], { cwd: grants.worktree, env, timeout: 10_000 });
    } catch (error) {
      const { stderr, signal, code } = error as { stderr?: string; signal?: string; code?: number };
      throw new WorkspaceIsolationError(`Native process confinement unavailable (${sandbox}): ${stderr?.trim() || signal || code || 'kernel refused sandbox'}`);
    }
    return { command, args: [...prefix, program], env, cleanup, wrapper };
  } catch (error) { await cleanup(); throw error; }
}

/** Spawn with this exact environment and await cleanup in finally, after the process has terminated. */
export async function protectNativeCommand(
  policy: NativeConfinement, executable: string, args: readonly string[], writableDir: string, extraOutputDirs: readonly string[] = [],
): Promise<ProtectedCommand> {
  const validated = await validatePolicy(policy);
  const worktree = await ownedTree(validated, writableDir);
  const migration = dirname(validated.stateDir);
  const oracle = join(migration, 'artifacts', 'oracle');
  const units = join(migration, 'artifacts', 'planning', 'compilation-units.json');
  await existingAncestor(oracle);
  await existingAncestor(units);
  const grants: Grants = { worktree, writeTarget: true, read: [oracle, units], writeDirs: [], writeFiles: [], readOnlyFiles: [] };
  for (const dir of new Set(extraOutputDirs)) {
    requireSafe(dir === await canonicalDir(dir), `symlinked output directory: ${dir}`);
    await assertGrantLocation(validated, dir);
    if (dir !== oracle) {
      requireSafe(dirname(dir) === join(validated.stateDir, 'stub-contract-verifiers') &&
        /^check-[A-Za-z0-9_-]+$/.test(basename(dir)) && !grants.readOnlyFiles.length, `unexpected command output directory: ${dir}`);
      const witness = join(dir, 'verifier.mjs');
      requireSafe((await lstat(witness)).isFile(), `missing pinned verifier: ${witness}`);
      grants.readOnlyFiles.push(witness);
    }
    grants.writeDirs.push(dir);
  }
  // Operator commands may use project-relative comparison scripts. Never turn
  // the containing home, .git, .aamf (other workers' state), or dotfiles into read grants.
  const aamf = dirname(dirname(migration));
  if (basename(aamf) === '.aamf' && basename(dirname(migration)) === 'migration') {
    const project = dirname(aamf);
    requireSafe(!inside(project, homedir()) && dirname(project) !== project, 'project root must not contain the home directory');
    for (const item of await readdir(project, { withFileTypes: true })) {
      const path = join(project, item.name);
      if (!item.name.startsWith('.') && (item.isDirectory() || item.isFile()) &&
        !overlaps(path, validated.operatorRoot) && !overlaps(path, validated.gitDir)) grants.read.push(path);
    }
  }
  const wrapped = await prepare(validated, grants, executable, policy.extraPath ?? []);
  try {
    // Drop ambient credentials even if the calling process API merges env.
    // Only public runtime paths/IDs are transferred; provider tokens never enter command children.
    const inputs = ['AAMF_SOURCE_PATH', 'AAMF_TARGET_PATH', 'AAMF_ORACLE_DIR', 'AAMF_UNIT_ID', 'AAMF_STUB_TASK_ID',
      'AAMF_STUB_MODULES', 'AAMF_PROJECT_NAME', 'AAMF_TARGET_LANGUAGE', 'AAMF_COMPILATION_UNITS_FILE'];
    const base = Object.entries(wrapped.env).map(([k, v]) => quote(`${k}=${v!}`)).join(' ');
    const script = ['#!/bin/sh -p', `set -- ${[wrapped.command, ...wrapped.args].map(quote).join(' ')} "$@"`,
      ...inputs.map(k => `if [ "\${${k}+x}" = x ]; then set -- "${k}=$${k}" "$@"; fi`),
      `exec /usr/bin/env -i ${base} "$@"`, ''].join('\n');
    await writeFile(wrapped.wrapper, script, { mode: 0o500, flag: 'wx' });
    const canPromoteCargoSeed = worktree === validated.controlDir && Boolean(wrapped.env.CARGO_TARGET_DIR);
    return {
      command: wrapped.wrapper,
      args: [...args],
      env: wrapped.env,
      cleanup: wrapped.cleanup,
      ...(canPromoteCargoSeed
        ? { promoteCargoSeed: () => promoteCargoTargetSeed(validated.stateDir, wrapped.env.CARGO_TARGET_DIR!) }
        : {}),
    };
  } catch (error) { await wrapped.cleanup(); throw error; }
}

/** Cadre accepts an executable, not an argv prefix. The protected, one-shot exec trampoline
 * keeps Cadre in charge of the real process group, cancellation, timeout, and streaming. */
export async function withNativeAgentCli<T>(
  input: NativeConfinement, request: AgentRequest, executable: string, extraPath: readonly string[],
  invoke: (cliCommand: string) => Promise<T>,
): Promise<T> {
  request.signal?.throwIfAborted();
  const policy = await validatePolicy(input);
  const grants = await agentGrants(policy, request);
  const wrapped = await prepare(policy, grants, executable, extraPath, request);
  try {
    // Only the explicit provider credential is read at exec time; never put credential
    // values in the wrapper, policy, argv, or on disk. No SSH agent or host CLI state.
    const auth = request.backend === 'copilot'
      ? ['COPILOT_GITHUB_TOKEN'] : ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'];
    const addDirs: string[] = [];
    for (const dir of new Set([policy.sourceRoot, dirname(request.contextPath), ...grants.read, ...grants.writeDirs, ...grants.writeFiles.map(dirname)])) {
      if (await stat(dir).then(s => s.isDirectory(), () => false)) addDirs.push('--add-dir', dir);
    }
    const cadre = ['CADRE_WORK_ITEM_ID', 'CADRE_WORKTREE_PATH', 'CADRE_PHASE', 'CADRE_SESSION_ID'];
    const program = wrapped.args.at(-1)!;
    const bootstrap = [
      "'use strict';",
      `const env = ${JSON.stringify(wrapped.env)};`,
      `for (const key of ${JSON.stringify(auth)}) { if (process.env[key]) { env[key] = process.env[key]; break; } }`,
      `for (const key of ${JSON.stringify(cadre)}) if (process.env[key]) env[key] = process.env[key];`,
      'const args = process.argv.slice(1);',
      // Cadre puts its optional usage file in the shared system temp directory.
      // Use the supported JSONL usage fallback; never grant a shared temp write.
      ...(request.backend === 'copilot' ? ["const i = args.indexOf('--usage-output-file'); if (i !== -1) args.splice(i, 2);"] : []),
      `args.push(...${JSON.stringify(addDirs)});`,
      `process.execve(${JSON.stringify(program)}, [${JSON.stringify(program)}, ...args], env);`,
    ].join('\n');
    const scrub = Object.keys(process.env).filter(key => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !auth.includes(key) && !cadre.includes(key));
    // Privileged shell *mode* grants no privileges; it disables imported functions/startup files.
    // No Node (including NODE_OPTIONS), repo program, or CLI code executes until after the kernel boundary.
    const argv = [wrapped.command, ...wrapped.args.slice(0, -1), process.execPath, '-e', bootstrap, '--'];
    const script = ['#!/bin/sh -p', ...(scrub.length ? [`unset ${scrub.join(' ')} || exit 1`] : []),
      `export HOME=${quote(wrapped.env.HOME!)} TMPDIR=${quote(wrapped.env.TMPDIR!)} PATH=${quote(wrapped.env.PATH!)}`,
      `exec ${argv.map(quote).join(' ')} "$@"`, ''].join('\n');
    await writeFile(wrapped.wrapper, script, { mode: 0o500, flag: 'wx' });
    request.signal?.throwIfAborted();
    return await invoke(wrapped.wrapper);
  } finally { await wrapped.cleanup(); }
}
