import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SandboxPolicyError,
  SandboxService,
  buildLinuxBwrapArgs,
  buildMacSeatbeltProfile,
} from '../../src/workspace/index.js';
import { createTestResources } from '../helpers/test-resources.js';
import { awaitSignal } from '../helpers/test-signals.js';

const resources = createTestResources();

const makeTempDir = (label: string) =>
  resources.directory('disk', `sandbox-${label}`);

afterEach(async () => {
  await resources.cleanup();
});

describe('SandboxService (OS-level confinement positive & negative tests)', () => {
  it('passes preflightCheck and enforces filesystem + network boundaries with real OS confinement', async () => {
    const root = await makeTempDir('confined');
    const operatorRoot = join(root, 'operator');
    const gitDir = join(operatorRoot, '.git');
    const sourceRoot = join(root, 'source');
    const stateDir = join(root, 'state');
    const worktreeA = join(stateDir, 'worktrees', 'run-1', 'lease-a', 'tree');
    const worktreeB = join(stateDir, 'worktrees', 'run-1', 'lease-b', 'tree');
    const scratchBaseDir = join(stateDir, 'sandbox-scratch');

    await Promise.all([
      mkdir(gitDir, { recursive: true }),
      mkdir(sourceRoot, { recursive: true }),
      mkdir(worktreeA, { recursive: true }),
      mkdir(worktreeB, { recursive: true }),
      mkdir(scratchBaseDir, { recursive: true }),
    ]);

    await writeFile(join(sourceRoot, 'legacy.c'), 'int add(int a, int b) { return a + b; }\n');
    await writeFile(join(stateDir, 'run.db'), 'sqlite-bytes');
    await writeFile(join(worktreeA, '.git'), 'gitdir: ../../admin\n');

    // Start an ephemeral loopback TCP server for network allow/deny verification
    const server = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.end('pong');
    });
    const port = await new Promise<number>((res, rej) => {
      server.once('error', rej);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') res(addr.port);
        else rej(new Error('Failed to bind ephemeral server'));
      });
    });

    const sandbox = new SandboxService({
      confinementEnabled: true,
      protectedRoots: {
        operatorRoot,
        gitDir,
        stateDir,
        sourceRoot,
      },
      scratchBaseDir,
      allowedLoopbackPorts: [port],
    });

    try {
      // 0. Preflight must succeed under real OS confinement
      const preflight = await sandbox.preflightCheck();
      expect(preflight.ok).toBe(true);
      expect(preflight.confined).toBe(true);

      // 1. POSITIVE: write inside assigned worktree + read from sourceRoot succeeds
      const outFile = join(worktreeA, 'migrated.ts');
      const posRes = await sandbox.exec({
        command: process.execPath,
        args: [
          '-e',
          `const fs = require('node:fs');
           const src = fs.readFileSync(${JSON.stringify(join(sourceRoot, 'legacy.c'))}, 'utf8');
           fs.writeFileSync(${JSON.stringify(outFile)}, '// from: ' + src);`,
        ],
        cwd: worktreeA,
        profile: 'offline-verify',
        readableRoots: [sourceRoot],
        writableRoots: [worktreeA],
      });
      expect(posRes.exitCode).toBe(0);
      expect(await readFile(outFile, 'utf-8')).toContain('int add');
      const withoutGrant = await sandbox.exec({
        command: process.execPath,
        args: ['-e', `require('node:fs').readFileSync(${JSON.stringify(join(sourceRoot, 'legacy.c'))})`],
        cwd: worktreeA,
        profile: 'online-agent',
        writableRoots: [worktreeA],
      });
      expect(withoutGrant.exitCode).not.toBe(0);

      // 2. NEGATIVE: every protected location MUST reject writes at the OS kernel level
      const forbiddenTargets: Array<[string, string]> = [
        ['operatorRoot', join(operatorRoot, 'escape.txt')],
        ['gitDir', join(gitDir, 'escape-ref')],
        ['stateDir/run.db', join(stateDir, 'run.db')],
        ['stateDir/escape', join(stateDir, 'escape.txt')],
        ['sourceRoot', join(sourceRoot, 'tamper.c')],
        ['sibling worktree', join(worktreeB, 'tamper.ts')],
        ['worktree .git marker', join(worktreeA, '.git')],
      ];

      for (const [label, targetFile] of forbiddenTargets) {
        const res = await sandbox.exec({
          command: process.execPath,
          args: [
            '-e',
            `require('node:fs').writeFileSync(${JSON.stringify(targetFile)}, 'hacked')`,
          ],
          cwd: worktreeA,
          profile: 'offline-verify',
          writableRoots: [worktreeA],
          readableRoots: [operatorRoot, stateDir, worktreeB],
        });
        expect(res.exitCode, `write to ${label} should fail`).not.toBe(0);
      }

      expect(await stat(join(operatorRoot, 'escape.txt')).then(() => true, () => false)).toBe(false);
      expect(await stat(join(gitDir, 'escape-ref')).then(() => true, () => false)).toBe(false);
      expect(await readFile(join(stateDir, 'run.db'), 'utf-8')).toBe('sqlite-bytes');
      expect(await stat(join(sourceRoot, 'tamper.c')).then(() => true, () => false)).toBe(false);
      expect(await stat(join(worktreeB, 'tamper.ts')).then(() => true, () => false)).toBe(false);
      expect(await readFile(join(worktreeA, '.git'), 'utf-8')).toBe('gitdir: ../../admin\n');

      // 3. NEGATIVE: offline-verify blocks loopback TCP network connections
      const tcpProbeScript = [
        `const net = require('node:net');`,
        `const s = net.connect({ host: '127.0.0.1', port: ${port} });`,
        `s.on('connect', () => { s.destroy(); process.exit(0); });`,
        `s.on('error', () => { process.exit(42); });`,
      ].join(' ');

      const offlineNet = await sandbox.exec({
        command: process.execPath,
        args: ['-e', tcpProbeScript],
        cwd: worktreeA,
        profile: 'offline-verify',
        writableRoots: [worktreeA],
        timeoutMs: 10_000,
      });
      expect(offlineNet).toMatchObject({ timedOut: false, exitCode: 42 });

      // 4. POSITIVE: online-agent permits loopback TCP to configured MCP port
      const onlineNet = await sandbox.exec({
        command: process.execPath,
        args: ['-e', tcpProbeScript],
        cwd: worktreeA,
        profile: 'online-agent',
        writableRoots: [worktreeA],
      });
      expect(onlineNet.exitCode).toBe(0);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }
  });

  it('rejects writableRoots overlapping protected roots with SandboxPolicyError', async () => {
    const root = await makeTempDir('policy');
    const operatorRoot = join(root, 'operator');
    const gitDir = join(operatorRoot, '.git');
    const sourceRoot = join(root, 'source');
    const stateDir = join(root, 'state');
    await Promise.all([
      mkdir(gitDir, { recursive: true }),
      mkdir(sourceRoot, { recursive: true }),
      mkdir(stateDir, { recursive: true }),
    ]);

    const sandbox = new SandboxService({
      confinementEnabled: true,
      protectedRoots: { operatorRoot, gitDir, stateDir, sourceRoot },
      scratchBaseDir: join(stateDir, 'scratch'),
    });

    await expect(
      sandbox.exec({
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        cwd: operatorRoot,
        profile: 'offline-verify',
        writableRoots: [operatorRoot],
      }),
    ).rejects.toThrow(SandboxPolicyError);

    await expect(
      sandbox.exec({
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        cwd: stateDir,
        profile: 'offline-verify',
        writableRoots: [stateDir],
      }),
    ).rejects.toThrow(SandboxPolicyError);

    // Dynamic oracle baseline freezing and loopback port registration
    const baselineDir = join(stateDir, 'oracle-baseline');
    await mkdir(baselineDir, { recursive: true });
    sandbox.addAllowedLoopbackPort(41234);
    sandbox.freezeOracleBaseline(baselineDir);
    await expect(
      sandbox.exec({
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        cwd: baselineDir,
        profile: 'offline-verify',
        writableRoots: [baselineDir],
      }),
    ).rejects.toThrow(SandboxPolicyError);
  });

  it('supports explicit opt-out (confinementEnabled: false) and profile generators', async () => {
    const root = await makeTempDir('optout');
    const work = join(root, 'work');
    await mkdir(work, { recursive: true });

    const sandbox = new SandboxService({
      confinementEnabled: false,
      protectedRoots: {
        operatorRoot: join(root, 'op'),
        gitDir: join(root, 'op', '.git'),
        stateDir: join(root, 'state'),
        sourceRoot: join(root, 'src'),
      },
      scratchBaseDir: join(root, 'state', 'scratch'),
    });

    expect(sandbox.confined).toBe(false);
    const pf = await sandbox.preflightCheck();
    expect(pf.ok).toBe(true);
    expect(pf.mechanism).toBe('disabled');

    const res = await sandbox.exec({
      command: 'echo hello-shell',
      shell: true,
      cwd: work,
      profile: 'offline-verify',
      writableRoots: [work],
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe('hello-shell');

    // Pure profile builders include TLS/SecurityServer rules on online-agent and deny network on offline-verify
    const macOnline = buildMacSeatbeltProfile({
      profile: 'online-agent',
      readRoots: ['/usr'],
      writableDirs: [work],
      strictDenyWriteRoots: [],
      stateDirVariants: [],
      readOnlyPaths: [],
      allowedLoopbackPorts: [9999],
    });
    expect(macOnline).toContain('com.apple.SecurityServer');
    expect(macOnline).toContain('localhost:9999');

    const macOffline = buildMacSeatbeltProfile({
      profile: 'offline-verify',
      readRoots: ['/usr'],
      writableDirs: [work],
      strictDenyWriteRoots: [],
      stateDirVariants: [],
      readOnlyPaths: [],
      allowedLoopbackPorts: [],
    });
    expect(macOffline).toContain('(deny network*)');

    const linuxOffline = buildLinuxBwrapArgs({
      profile: 'offline-verify',
      cwd: work,
      readRoots: ['/usr'],
      writableDirs: [work],
      readOnlyPaths: [],
    });
    expect(linuxOffline).toContain('--unshare-all');
    expect(linuxOffline).toContain('--unshare-user');
    expect(linuxOffline).toContain('--disable-userns');
    expect(linuxOffline).not.toContain('--share-net');

    const linuxOnline = buildLinuxBwrapArgs({
      profile: 'online-agent',
      cwd: work,
      readRoots: ['/usr'],
      writableDirs: [work],
      readOnlyPaths: [],
    });
    expect(linuxOnline).toContain('--share-net');
  });

  it('handles stdin, timeoutMs, and AbortSignal cancellation', async () => {
    const root = await makeTempDir('lifecycle');
    const work = join(root, 'work');
    await mkdir(work, { recursive: true });

    const sandbox = new SandboxService({
      confinementEnabled: true,
      protectedRoots: {
        operatorRoot: join(root, 'op'),
        gitDir: join(root, 'op', '.git'),
        stateDir: join(root, 'state'),
        sourceRoot: join(root, 'src'),
      },
      scratchBaseDir: join(root, 'state', 'scratch'),
    });

    // stdin echo
    const echoRes = await sandbox.exec({
      command: process.execPath,
      args: ['-e', "const d = require('node:fs').readFileSync(0, 'utf8'); process.stdout.write(d.toUpperCase());"],
      cwd: work,
      profile: 'offline-verify',
      writableRoots: [work],
      stdin: 'hello-stdin',
    });
    expect(echoRes.exitCode).toBe(0);
    expect(echoRes.stdout).toBe('HELLO-STDIN');

    const ready = Promise.withResolvers<void>();
    const deadlineAbort = new AbortController();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const running = sandbox.exec({
      command: process.execPath,
      args: ['-e', 'console.log("ready"); setInterval(() => {}, 60000)'],
      cwd: work,
      profile: 'offline-verify',
      writableRoots: [work],
      timeoutMs: 150,
      signal: deadlineAbort.signal,
      onOutputChunk: () => ready.resolve(),
    });
    try {
      await awaitSignal(ready.promise, 'the sandboxed process to report readiness');
      await vi.advanceTimersByTimeAsync(150);
      expect(await awaitSignal(running, 'the sandboxed process to exit on its deadline')).toMatchObject({
        timedOut: true, timeoutAxis: 'total',
      });
    } finally {
      vi.useRealTimers();
      deadlineAbort.abort();
      await running;
    }

    // pre-aborted signal
    const ac = new AbortController();
    ac.abort();
    const abortedRes = await sandbox.exec({
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: work,
      profile: 'offline-verify',
      writableRoots: [work],
      signal: ac.signal,
    });
    expect(abortedRes.cancelled).toBe(true);
  });

  it('strips NODE_V8_COVERAGE from spawned subprocess environments in both direct and confined modes', async () => {
    const root = await makeTempDir('strip-cov');
    const work = join(root, 'work');
    await mkdir(work, { recursive: true });

    for (const confinementEnabled of [false, true]) {
      const sandbox = new SandboxService({
        confinementEnabled,
        protectedRoots: {
          operatorRoot: join(root, 'op'),
          gitDir: join(root, 'op', '.git'),
          stateDir: join(root, 'state'),
          sourceRoot: join(root, 'src'),
        },
        scratchBaseDir: join(root, 'state', 'scratch'),
      });
      const res = await sandbox.exec({
        command: process.execPath,
        args: ['-e', 'process.stdout.write(process.env.NODE_V8_COVERAGE ?? "STRIPPED")'],
        cwd: work,
        profile: 'offline-verify',
        writableRoots: [work],
        env: { NODE_V8_COVERAGE: '/should/be/stripped' },
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe('STRIPPED');
    }
  });
});
