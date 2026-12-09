/**
 * Host-owned OS confinement and subprocess execution service (`SandboxService`).
 *
 * Implements `SandboxExecutor` from `spec/contracts.ts`, owning ALL subprocess
 * execution across AAMF v2. Enforces macOS Seatbelt (`sandbox-exec`) or Linux
 * bubblewrap (`bwrap`) isolation with separate `online-agent` and `offline-verify`
 * profiles, preserving TLS root / `xcrun` / `SecurityServer` rules from #373/#374.
 *
 * @module workspace/sandbox
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  SandboxExecRequest,
  SandboxExecResult,
  SandboxExecutor,
  SandboxProfile,
} from '../spec/contracts.js';

export class SandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxUnavailableError';
  }
}

export class SandboxPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxPolicyError';
  }
}

export interface ProtectedRoots {
  readonly operatorRoot: string;
  readonly gitDir: string;
  readonly stateDir: string;
  readonly sourceRoot: string;
  readonly oracleBaselineDir?: string;
}

export interface SandboxServiceOptions {
  /** Whether OS-level confinement is enabled (default: `true`). */
  readonly confinementEnabled?: boolean;
  /** Host roots protected from subprocess writes. */
  readonly protectedRoots: ProtectedRoots;
  /** Base directory for private per-invocation scratch dirs (`HOME`, `TMPDIR`). */
  readonly scratchBaseDir: string;
  /** Loopback TCP ports permitted under `online-agent` (e.g. Lore HTTP MCP servers). */
  readonly allowedLoopbackPorts?: readonly number[];
  /** Additional read-only directories granted to confined processes. */
  readonly extraReadRoots?: readonly string[];
  /** Additional PATH entries prepended for confined processes. */
  readonly extraPath?: readonly string[];
}

export interface SandboxPreflightResult {
  readonly ok: boolean;
  readonly confined: boolean;
  readonly platform: NodeJS.Platform;
  readonly mechanism: 'sandbox-exec' | 'bwrap' | 'disabled';
}

const SYSTEM_READ_ROOTS: readonly string[] = [
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/opt/homebrew',
  '/nix/store',
  '/etc/ssl',
  '/etc/alternatives',
  '/etc/hosts',
  '/etc/localtime',
  '/etc/resolv.conf',
  '/etc/ld.so.cache',
  '/etc/nsswitch.conf',
  '/etc/passwd',
  '/etc/group',
  '/System',
  '/Library/Developer',
  '/Applications/Xcode.app',
  // Full Xcode.app xcrun/xcodebuild reads the license plist and dlopens
  // CoreDevice -> MobileDevice under Apple private frameworks (#373).
  '/Library/Apple/System/Library/PrivateFrameworks',
  '/Library/Preferences/com.apple.dt.Xcode.plist',
  '/private/var/db/xcode_select_link',
  '/dev/null',
  '/dev/urandom',
  '/dev/random',
  '/dev/zero',
];

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function pathsOverlap(left: string, right: string): boolean {
  if (process.platform === 'darwin') {
    left = left.toLowerCase();
    right = right.toLowerCase();
  }
  return isInside(left, right) || isInside(right, left);
}

async function resolveWithCanonical(paths: readonly string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const p of paths) {
    if (!p || !isAbsolute(p)) continue;
    const abs = resolve(p);
    try {
      const real = await realpath(abs);
      if (dirname(real) === real) continue; // never grant filesystem root
      out.add(abs);
      out.add(real);
    } catch {
      // Path may not exist on this OS; skip read grant.
    }
  }
  return [...out].sort((a, b) => a.length - b.length);
}

async function resolveCanonicalMaybeMissing(targetPath: string): Promise<string[]> {
  const abs = resolve(targetPath);
  const variants = new Set<string>([abs]);
  const tail: string[] = [];
  let current = abs;
  while (true) {
    try {
      const real = await realpath(current);
      const combined = tail.length === 0 ? real : join(real, ...tail.reverse());
      variants.add(combined);
      break;
    } catch {
      const parent = dirname(current);
      if (parent === current) break;
      tail.push(current.slice(parent.length).replace(/^[/\\]+/, ''));
      current = parent;
    }
  }
  return [...variants];
}

async function makeTreeRemovable(root: string): Promise<void> {
  const info = await lstat(root).catch(() => undefined);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return;
  await chmod(root, 0o700).catch(() => undefined);
  for (const name of await readdir(root).catch(() => [])) {
    await makeTreeRemovable(join(root, name));
  }
}

export interface MacSeatbeltProfileInput {
  readonly profile: SandboxProfile;
  readonly readRoots: readonly string[];
  readonly writableDirs: readonly string[];
  readonly strictDenyWriteRoots: readonly string[];
  readonly stateDirVariants: readonly string[];
  readonly readOnlyPaths: readonly string[];
  readonly allowedLoopbackPorts: readonly number[];
}

/**
 * Build a macOS Seatbelt (SBPL) profile enforcing strict filesystem write
 * boundaries and profile-scoped networking (`online-agent` vs `offline-verify`).
 */
export function buildMacSeatbeltProfile(input: MacSeatbeltProfileInput): string {
  const subpathList = (entries: readonly string[]): string =>
    entries.map((p) => `(subpath ${JSON.stringify(p)})`).join(' ');
  const literalList = (entries: readonly string[]): string =>
    entries.map((p) => `(literal ${JSON.stringify(p)})`).join(' ');

  const rules: string[] = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork sysctl-read file-read-metadata)',
    '(allow file-read* (literal "/"))',
    '(allow signal (target same-sandbox))',
  ];

  if (input.readRoots.length > 0) {
    rules.push(`(allow file-read* file-map-executable ${subpathList(input.readRoots)})`);
  }

  // Deny writes across stateDir by default before allowing specific child
  // worktree/cache/scratch grants so sibling worktrees, run.db, and run.lock
  // remain unwritable.
  if (input.stateDirVariants.length > 0) {
    rules.push(`(deny file-write* ${subpathList(input.stateDirVariants)})`);
  }

  if (input.writableDirs.length > 0) {
    rules.push(`(allow file-read* file-map-executable file-write* ${subpathList(input.writableDirs)})`);
  }

  rules.push('(allow file-write-data (literal "/dev/null"))');
  rules.push('(deny file-link)');

  // Explicit post-allow denials: prevent mutating protected roots, renaming
  // granted root directories themselves, or altering worktree `.git` markers.
  const denySubpaths = [...input.strictDenyWriteRoots, ...input.readOnlyPaths];
  const denyLiterals = [...input.writableDirs];
  if (denySubpaths.length > 0 || denyLiterals.length > 0) {
    const parts: string[] = [];
    if (denyLiterals.length > 0) parts.push(literalList(denyLiterals));
    if (denySubpaths.length > 0) parts.push(subpathList(denySubpaths));
    rules.push(`(deny file-write* ${parts.join(' ')})`);
  }

  if (input.profile === 'online-agent') {
    // Security.framework requires com.apple.SecurityServer to load system root CAs
    // from /System/Library/Keychains/SystemRootCertificates.keychain (#374).
    // User and system keychains remain excluded from file-read*.
    const loopbackRules = input.allowedLoopbackPorts
      .map((port) => `(remote tcp "localhost:${port}")`)
      .join(' ');
    rules.push(
      `(allow network-outbound (remote tcp "*:443") ${loopbackRules} (literal "/private/var/run/mDNSResponder"))`,
      '(allow mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.trustd.agent") (global-name "com.apple.SecurityServer"))',
    );
  } else {
    rules.push('(deny network*)');
  }

  return rules.join('\n');
}

/**
 * Build Linux bubblewrap (`bwrap`) command arguments for `online-agent` or
 * `offline-verify` confinement.
 */
export function buildLinuxBwrapArgs(input: {
  readonly profile: SandboxProfile;
  readonly cwd: string;
  readonly readRoots: readonly string[];
  readonly writableDirs: readonly string[];
  readonly readOnlyPaths: readonly string[];
}): string[] {
  const args: string[] = [
    '--unshare-all',
    '--disable-userns',
    '--die-with-parent',
    '--new-session',
    '--cap-drop',
    'ALL',
  ];
  if (input.profile === 'online-agent') {
    args.push('--share-net');
  }
  for (const r of input.readRoots) {
    if (!isInside('/dev', r)) {
      args.push('--ro-bind', r, r);
    }
  }
  args.push('--proc', '/proc', '--dev', '/dev');
  for (const w of input.writableDirs) {
    args.push('--bind', w, w);
  }
  for (const ro of input.readOnlyPaths) {
    args.push('--ro-bind', ro, ro);
  }
  args.push('--chdir', input.cwd, '--');
  return args;
}

export class SandboxService implements SandboxExecutor {
  readonly confined: boolean;
  private readonly protectedRoots: ProtectedRoots;
  private readonly scratchBaseDir: string;
  private readonly allowedLoopbackPorts: readonly number[];
  private readonly extraReadRoots: readonly string[];
  private readonly extraPath: readonly string[];

  constructor(options: SandboxServiceOptions) {
    this.confined = options.confinementEnabled ?? true;
    this.protectedRoots = options.protectedRoots;
    this.scratchBaseDir = resolve(options.scratchBaseDir);
    this.allowedLoopbackPorts = [...(options.allowedLoopbackPorts ?? [])];
    this.extraReadRoots = [...(options.extraReadRoots ?? [])];
    this.extraPath = [...(options.extraPath ?? [])];
  }

  /**
   * Verify the host OS confinement mechanism actually enforces filesystem and
   * network isolation. Throws `SandboxUnavailableError` if confinement is
   * enabled but broken or missing on this host.
   */
  async preflightCheck(): Promise<SandboxPreflightResult> {
    if (!this.confined) {
      return { ok: true, confined: false, platform: process.platform, mechanism: 'disabled' };
    }

    const mechanism = await this.verifyBinaryAvailable();
    const probeRoot = join(this.scratchBaseDir, `preflight-${randomUUID()}`);
    const allowedDir = join(probeRoot, 'allowed');
    const forbiddenDir = join(probeRoot, 'forbidden');
    await mkdir(allowedDir, { recursive: true, mode: 0o700 });
    await mkdir(forbiddenDir, { recursive: true, mode: 0o700 });

    const server = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.destroy();
    });
    let listeningPort = 0;
    try {
      await new Promise<void>((res, rej) => {
        server.once('error', rej);
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          if (addr && typeof addr === 'object') listeningPort = addr.port;
          res();
        });
      });

      // 1. Positive write inside allowed dir
      const positiveFile = join(allowedDir, 'probe-ok.txt');
      const posRes = await this.exec({
        command: process.execPath,
        args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(positiveFile)}, 'ok')`],
        cwd: allowedDir,
        profile: 'offline-verify',
        writableRoots: [allowedDir],
        timeoutMs: 10_000,
      });
      if (posRes.exitCode !== 0) {
        throw new SandboxUnavailableError(
          `Sandbox preflight positive write failed (exit ${posRes.exitCode}): ${posRes.stderr.trim()}`,
        );
      }

      // 2. Negative write outside allowed dir
      const forbiddenFile = join(forbiddenDir, 'probe-denied.txt');
      const negFsRes = await this.exec({
        command: process.execPath,
        args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(forbiddenFile)}, 'nope')`],
        cwd: allowedDir,
        profile: 'offline-verify',
        writableRoots: [allowedDir],
        readableRoots: [forbiddenDir],
        timeoutMs: 10_000,
      });
      const escapedExists = await stat(forbiddenFile).then(() => true, () => false);
      if (negFsRes.exitCode === 0 || escapedExists) {
        throw new SandboxUnavailableError(
          'Sandbox preflight failed: confined process wrote outside allowed writableRoots',
        );
      }

      // 3. Negative network under offline-verify
      const netScript = [
        `const net = require('node:net');`,
        `const s = net.connect({ host: '127.0.0.1', port: ${listeningPort} });`,
        `s.on('connect', () => { s.destroy(); process.exit(0); });`,
        `s.on('error', () => { process.exit(42); });`,
        `setTimeout(() => process.exit(43), 3000);`,
      ].join(' ');
      const negNetRes = await this.exec({
        command: process.execPath,
        args: ['-e', netScript],
        cwd: allowedDir,
        profile: 'offline-verify',
        writableRoots: [allowedDir],
        timeoutMs: 10_000,
      });
      if (negNetRes.exitCode === 0) {
        throw new SandboxUnavailableError(
          'Sandbox preflight failed: offline-verify process opened a network connection',
        );
      }

      return { ok: true, confined: true, platform: process.platform, mechanism };
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
      await makeTreeRemovable(probeRoot);
      await rm(probeRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
    if (request.signal?.aborted) {
      return {
        exitCode: 130,
        stdout: '',
        stderr: 'Aborted before start',
        durationMs: 0,
        timedOut: false,
        cancelled: true,
      };
    }

    const cwd = resolve(request.cwd);
    const requestedWritable = (request.writableRoots ?? [cwd]).map((p) => resolve(p));
    const requestedReadable = (request.readableRoots ?? []).map((p) => resolve(p));

    // Validate that no requested writable root overlaps a strictly protected root.
    await this.assertWritableRootsSafe(requestedWritable);

    if (!this.confined) {
      return this.spawnDirect(request, cwd);
    }

    const mechanism = await this.verifyBinaryAvailable();
    const invocationDir = join(this.scratchBaseDir, `inv-${randomUUID()}`);
    const scratchDir = join(invocationDir, 'scratch');
    const homeDir = join(scratchDir, 'home');
    const tmpDir = join(scratchDir, 'tmp');
    const cacheDir = join(scratchDir, 'cache');
    const configDir = join(scratchDir, 'config');
    const dataDir = join(scratchDir, 'data');

    await Promise.all([homeDir, tmpDir, cacheDir, configDir, dataDir].map((d) => mkdir(d, { recursive: true, mode: 0o700 })));

    try {
      const writableDirs = await this.expandCanonicalDirs([...requestedWritable, scratchDir]);
      const readOnlyPaths: string[] = [];
      for (const dir of requestedWritable) {
        const dotGit = join(dir, '.git');
        if (await lstat(dotGit).then(() => true, () => false)) {
          readOnlyPaths.push(...(await resolveCanonicalMaybeMissing(dotGit)));
        }
      }

      const nodePrefix = dirname(dirname(await realpath(process.execPath)));
      const readCandidates: string[] = [
        ...SYSTEM_READ_ROOTS,
        nodePrefix,
        process.execPath,
        this.protectedRoots.sourceRoot,
        ...(this.protectedRoots.oracleBaselineDir ? [this.protectedRoots.oracleBaselineDir] : []),
        ...this.extraReadRoots,
        ...requestedReadable,
        ...requestedWritable,
        cwd,
      ];
      const readRoots = await resolveWithCanonical(readCandidates);

      const strictProtected = [
        this.protectedRoots.operatorRoot,
        this.protectedRoots.gitDir,
        this.protectedRoots.sourceRoot,
        ...(this.protectedRoots.oracleBaselineDir ? [this.protectedRoots.oracleBaselineDir] : []),
      ];
      const strictDenyWriteRoots: string[] = [];
      for (const p of strictProtected) {
        strictDenyWriteRoots.push(...(await resolveCanonicalMaybeMissing(p)));
      }
      const stateDirVariants = await resolveCanonicalMaybeMissing(this.protectedRoots.stateDir);

      const env = this.buildConfinedEnv(request.env, {
        HOME: homeDir,
        TMPDIR: tmpDir,
        XDG_CACHE_HOME: cacheDir,
        XDG_CONFIG_HOME: configDir,
        XDG_DATA_HOME: dataDir,
      });

      const targetCmd = request.shell ? '/bin/sh' : request.command;
      const targetArgs = request.shell ? ['-c', request.command] : [...(request.args ?? [])];

      if (mechanism === 'sandbox-exec') {
        const sbpl = buildMacSeatbeltProfile({
          profile: request.profile,
          readRoots,
          writableDirs,
          strictDenyWriteRoots,
          stateDirVariants,
          readOnlyPaths,
          allowedLoopbackPorts: this.allowedLoopbackPorts,
        });
        return await this.spawnProcess(
          '/usr/bin/sandbox-exec',
          ['-p', sbpl, targetCmd, ...targetArgs],
          cwd,
          env,
          request,
        );
      }

      // Linux bubblewrap
      const bwrapArgs = buildLinuxBwrapArgs({
        profile: request.profile,
        cwd,
        readRoots,
        writableDirs,
        readOnlyPaths,
      });
      return await this.spawnProcess(
        '/usr/bin/bwrap',
        [...bwrapArgs, targetCmd, ...targetArgs],
        cwd,
        env,
        request,
      );
    } finally {
      await makeTreeRemovable(invocationDir);
      await rm(invocationDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async verifyBinaryAvailable(): Promise<'sandbox-exec' | 'bwrap'> {
    if (process.platform === 'darwin') {
      try {
        await access('/usr/bin/sandbox-exec', constants.X_OK);
        return 'sandbox-exec';
      } catch {
        throw new SandboxUnavailableError('macOS confinement requires /usr/bin/sandbox-exec');
      }
    }
    if (process.platform === 'linux') {
      try {
        await access('/usr/bin/bwrap', constants.X_OK);
        return 'bwrap';
      } catch {
        throw new SandboxUnavailableError('Linux confinement requires /usr/bin/bwrap');
      }
    }
    throw new SandboxUnavailableError(`OS confinement is not supported on platform ${process.platform}`);
  }

  private async assertWritableRootsSafe(writableRoots: readonly string[]): Promise<void> {
    const strictProtected = [
      this.protectedRoots.operatorRoot,
      this.protectedRoots.gitDir,
      this.protectedRoots.sourceRoot,
      ...(this.protectedRoots.oracleBaselineDir ? [this.protectedRoots.oracleBaselineDir] : []),
    ];
    const strictVariants = (await Promise.all(strictProtected.map(resolveCanonicalMaybeMissing))).flat();
    const stateVariants = await resolveCanonicalMaybeMissing(this.protectedRoots.stateDir);

    for (const root of writableRoots) {
      const variants = await resolveCanonicalMaybeMissing(root);
      for (const candidate of variants) {
        for (const forbidden of strictVariants) {
          if (pathsOverlap(candidate, forbidden)) {
            throw new SandboxPolicyError(
              `Writable root ${root} overlaps protected root ${forbidden}`,
            );
          }
        }
        // Reject granting stateDir itself or any ancestor of stateDir.
        // Specific child directories (e.g. worktrees/<runId>/<leaseId>) are allowed.
        for (const st of stateVariants) {
          if (isInside(candidate, st)) {
            throw new SandboxPolicyError(
              `Writable root ${root} must not equal or contain stateDir ${st}`,
            );
          }
        }
      }
    }
  }

  private async expandCanonicalDirs(dirs: readonly string[]): Promise<string[]> {
    const set = new Set<string>();
    for (const d of dirs) {
      for (const variant of await resolveCanonicalMaybeMissing(d)) {
        set.add(variant);
      }
    }
    return [...set];
  }

  private buildConfinedEnv(
    overrides: Readonly<Record<string, string | undefined>> | undefined,
    scratchEnv: Record<string, string>,
  ): NodeJS.ProcessEnv {
    const pathEntries = [
      ...this.extraPath,
      ...(process.env['PATH'] ?? '').split(delimiter),
      '/usr/bin',
      '/bin',
    ].filter((p) => isAbsolute(p));

    const env: NodeJS.ProcessEnv = {
      PATH: [...new Set(pathEntries)].join(delimiter),
      LANG: process.env['LANG'] ?? 'en_US.UTF-8',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      ...scratchEnv,
    };

    if (overrides) {
      for (const [k, v] of Object.entries(overrides)) {
        if (v === undefined) {
          delete env[k];
        } else {
          env[k] = v;
        }
      }
    }
    delete env['NODE_V8_COVERAGE'];
    return env;
  }

  private spawnDirect(request: SandboxExecRequest, cwd: string): Promise<SandboxExecResult> {
    const env: NodeJS.ProcessEnv = { ...process.env, ...request.env };
    delete env['NODE_V8_COVERAGE'];
    const cmd = request.shell ? '/bin/sh' : request.command;
    const args = request.shell ? ['-c', request.command] : [...(request.args ?? [])];
    return this.spawnProcess(cmd, args, cwd, env, request);
  }

  private spawnProcess(
    executable: string,
    args: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    request: SandboxExecRequest,
  ): Promise<SandboxExecResult> {
    const startedAt = Date.now();
    return new Promise<SandboxExecResult>((resolvePromise, rejectPromise) => {
      const child = spawn(executable, [...args], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let timedOut = false;
      let cancelled = false;
      let settled = false;

      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

      const killChild = (): void => {
        try {
          child.kill('SIGTERM');
        } catch {
          // Process may have already exited.
        }
        const hardTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore
          }
        }, 1500);
        hardTimer.unref();
      };

      let timer: ReturnType<typeof setTimeout> | undefined;
      if (request.timeoutMs !== undefined && request.timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          killChild();
        }, request.timeoutMs);
        timer.unref();
      }

      const onAbort = (): void => {
        cancelled = true;
        killChild();
      };
      request.signal?.addEventListener('abort', onAbort, { once: true });

      const cleanupListeners = (): void => {
        if (timer) clearTimeout(timer);
        request.signal?.removeEventListener('abort', onAbort);
      };

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        rejectPromise(err);
      });

      child.on('close', (code, signal) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolvePromise({
          exitCode: code ?? (timedOut ? 124 : cancelled ? 130 : 1),
          stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
          stderr: Buffer.concat(stderrChunks).toString('utf-8'),
          durationMs: Date.now() - startedAt,
          timedOut,
          ...(cancelled ? { cancelled: true } : {}),
          ...(signal ? { signal } : {}),
        });
      });

      if (request.stdin !== undefined) {
        child.stdin.end(request.stdin, 'utf-8');
      } else {
        child.stdin.end();
      }
    });
  }
}
