import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join, delimiter } from 'node:path';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { awaitSignal } from '../helpers/test-signals.js';
import {
  spawnWithTimeout,
  resolveLoginPath,
  resolveCommandPath,
  clearCommandPathCache,
  killProcessTree,
  killAllActiveProcesses,
  ProcessScope,
  withProcessSignal,
} from '../../src/util/process.js';

describe('ProcessScope', () => {
  it.skipIf(process.platform === 'win32')('owns third-party spawns and kills descendants that outlive their leader', async () => {
    const scope = new ProcessScope();
    const child = scope.run(() => spawn(process.execPath, ['-e', [
      "const { spawn } = require('node:child_process');",
      'const descendant = spawn(process.execPath, [\'-e\', "process.on(\'SIGTERM\', () => {}); console.log(\'ready\'); setInterval(() => {}, 1000)"], { stdio: [\'ignore\', \'pipe\', \'ignore\'] });',
      "descendant.stdout.once('data', () => console.log(descendant.pid));",
      "process.on('SIGTERM', () => process.exit(0));",
      'setInterval(() => {}, 1000);',
    ].join(' ')], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }));
    try {
      const pid = await new Promise<number>((resolve, reject) => {
        child.once('error', reject);
        child.stdout.once('data', (data: Buffer) => { resolve(Number(data.toString().trim())); });
      });
      expect(Number.isInteger(pid)).toBe(true);
      await scope.terminate();
      await vi.waitFor(() => {
        expect(() => process.kill(pid, 0)).toThrow();
      });
    } finally {
      await scope.terminate();
    }
  });

  it('terminates only its own real child processes, including work spawned after awaits', async () => {
    const first = new ProcessScope();
    const second = new ProcessScope();
    const start = (scope: ProcessScope) => {
      let markReady!: () => void;
      const ready = new Promise<void>(resolve => { markReady = resolve; });
      const result = scope.run(async () => {
        await Promise.resolve();
        return spawnWithTimeout(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'], {
          onStdoutData: () => markReady(),
        });
      });
      return { ready, result };
    };
    const a = start(first);
    const b = start(second);
    let secondExited = false;
    void b.result.then(() => { secondExited = true; });
    try {
      await Promise.all([a.ready, b.ready]);
      await first.terminate();
      expect((await a.result).exitCode).not.toBe(0);
      expect(secondExited).toBe(false);
      const result = await second.run(() => spawnWithTimeout(process.execPath, ['-e', 'console.log("still running")']));
      expect(result.stdout.trim()).toBe('still running');
    } finally {
      await Promise.all([first.terminate(), second.terminate()]);
      await Promise.all([a.result, b.result]);
    }
  });

  it('cancels and awaits only its own backend operations and preserves caller cancellation', async () => {
    const first = new ProcessScope();
    const second = new ProcessScope();
    const caller = new AbortController();
    const signals: AbortSignal[] = [];
    const start = (scope: ProcessScope, signal?: AbortSignal) => scope.run(() =>
      withProcessSignal(scopedSignal => new Promise<void>(resolve => {
        if (!scopedSignal) throw new Error('Expected an owned cancellation signal');
        signals.push(scopedSignal);
        scopedSignal.addEventListener('abort', () => { resolve(); }, { once: true });
      }), signal),
    );
    const a = start(first);
    const b = start(second, caller.signal);
    try {
      await first.terminate();
      await a;
      expect(signals[0]?.aborted).toBe(true);
      expect(signals[1]?.aborted).toBe(false);
      caller.abort();
      await b;
      expect(signals[1]?.aborted).toBe(true);
      await expect(first.run(() => withProcessSignal(async () => undefined))).rejects.toThrow();
    } finally {
      await Promise.all([first.terminate(), second.terminate()]);
    }
  });

  it('reports an unresponsive backend rather than hanging during cleanup', async () => {
    const scope = new ProcessScope();
    let release!: () => void;
    const operation = scope.run(() => withProcessSignal(() => new Promise<void>(resolve => { release = resolve; })));
    try {
      await expect(scope.terminate(20)).rejects.toThrow('Timed out waiting for scoped processes to stop');
    } finally {
      release();
      await operation;
      await scope.terminate();
    }
  });

  it('preserves the provided signal outside a runtime scope', async () => {
    const controller = new AbortController();
    await withProcessSignal(async signal => {
      expect(signal).toBe(controller.signal);
    }, controller.signal);
  });
});

describe('spawnWithTimeout', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-process-test-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('should capture stdout', async () => {
    const result = await spawnWithTimeout('echo', ['hello']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('hello');
    expect(result.killed).toBe(false);
  });

  it('should capture exit code', async () => {
    const result = await spawnWithTimeout('node', ['-e', 'process.exit(42)']);
    expect(result.exitCode).toBe(42);
    expect(result.killed).toBe(false);
  });

  it('should capture stderr', async () => {
    const result = await spawnWithTimeout('node', ['-e', "console.error('err')"]);
    expect(result.stderr.trim()).toBe('err');
  });

  it('should kill process on timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ready = Promise.withResolvers<void>();
    const running = spawnWithTimeout(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 60000)'], {
      timeout: 300, onStdoutData: () => ready.resolve(),
    });
    try {
      await ready.promise;
      await vi.advanceTimersByTimeAsync(300);
      expect(await running).toMatchObject({ killed: true, stdout: 'ready\n' });
    } finally {
      vi.useRealTimers();
      await killAllActiveProcesses();
      await running;
    }
  });

  it('should complete normally without timeout option', async () => {
    const result = await spawnWithTimeout('echo', ['fast']);
    expect(result.exitCode).toBe(0);
    expect(result.killed).toBe(false);
    expect(result.stdout.trim()).toBe('fast');
  });

  it('should reject with error for invalid command', async () => {
    await expect(
      spawnWithTimeout('__no_such_binary__', []),
    ).rejects.toThrow();
  });

  it('should respect cwd option', async () => {
    const resolved = await realpath(tempDir);
    const result = await spawnWithTimeout('pwd', [], { cwd: tempDir });
    expect(result.stdout.trim()).toBe(resolved);
  });

  it('should track duration', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(0);
      const result = await spawnWithTimeout(process.execPath, ['-e', 'console.log("elapsed")'], {
        onStdoutData: () => vi.setSystemTime(150),
      });
      expect(result.duration).toBe(150);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should resolve login PATH and prepend expanded extraPath entries', async () => {
    const result = await resolveLoginPath({ shell: '/bin/sh', extraPath: ['~/aamf-extra-bin'] });
    expect(result.startsWith(`${homedir()}/aamf-extra-bin:`)).toBe(true);
  });

  it('should fall back to process PATH when shell invocation fails', async () => {
    const baseline = process.env.PATH ?? '';
    const result = await resolveLoginPath({ shell: '/definitely/not/a/shell' });
    expect(result).toBe(baseline);
  });

  it('should still prepend extraPath when shell invocation fails', async () => {
    const baseline = process.env.PATH ?? '';
    const result = await resolveLoginPath({
      shell: '/definitely/not/a/shell',
      extraPath: ['/tmp/aamf-extra'],
    });
    expect(result).toBe(`/tmp/aamf-extra:${baseline}`);
  });

  describe('resolveCommandPath', () => {
    beforeEach(() => {
      clearCommandPathCache();
    });

    it('should return undefined when environment is omitted', async () => {
      expect(await resolveCommandPath(undefined)).toBeUndefined();
    });

    it('should expand ~ and prepend deduplicated extraPath ahead of the login PATH', async () => {
      const result = await resolveCommandPath({
        extraPath: ['~/aamf-custom-bin', '/opt/aamf-tools', '~/aamf-custom-bin'],
      });
      expect(result).toBeDefined();
      const entries = result!.split(delimiter);
      expect(entries[0]).toBe(`${homedir()}/aamf-custom-bin`);
      expect(entries[1]).toBe('/opt/aamf-tools');
      expect(entries.filter(e => e === `${homedir()}/aamf-custom-bin`)).toHaveLength(1);
    });

    it('should resolve login shell PATH, cache it, and prepend expanded extraPath', async () => {
      const first = await resolveCommandPath({
        extraPath: ['~/aamf-login-bin'],
      });
      const second = await resolveCommandPath({
        extraPath: ['~/aamf-login-bin'],
      });
      expect(first).toBeDefined();
      expect(first).toBe(second);
      expect(first!.startsWith(`${homedir()}/aamf-login-bin${delimiter}`)).toBe(true);
    });

    it('should fall back to process PATH when $SHELL is unavailable', async () => {
      const originalShell = process.env.SHELL;
      process.env.SHELL = '/definitely/not/a/shell';
      try {
        const result = await resolveCommandPath({
          extraPath: ['/opt/fallback-bin'],
        });
        expect(result).toBeDefined();
        expect(result!.startsWith(`/opt/fallback-bin${delimiter}`)).toBe(true);
      } finally {
        if (originalShell === undefined) delete process.env.SHELL;
        else process.env.SHELL = originalShell;
      }
    });
  });

  it('killProcessTree should not throw for a non-existent pid', async () => {
    await expect(killProcessTree(999_999)).resolves.toBeUndefined();
  });

  describe('streaming callbacks', () => {
    it('should invoke onStdoutData for each stdout chunk', async () => {
      const chunks: string[] = [];
      const result = await spawnWithTimeout('echo', ['hello streaming'], {
        onStdoutData: (chunk) => chunks.push(chunk.toString()),
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe('hello streaming');
      // The callback should have received at least one chunk containing the output
      const combined = chunks.join('');
      expect(combined).toContain('hello streaming');
    });

    it('should invoke onStderrData for each stderr chunk', async () => {
      const chunks: string[] = [];
      const result = await spawnWithTimeout('node', ['-e', "console.error('err-stream')"], {
        onStderrData: (chunk) => chunks.push(chunk.toString()),
      });
      expect(result.stderr.trim()).toBe('err-stream');
      const combined = chunks.join('');
      expect(combined).toContain('err-stream');
    });

    it('should still produce full stdout/stderr when callbacks are provided', async () => {
      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];
      const result = await spawnWithTimeout('node', [
        '-e', "console.log('out1'); console.log('out2'); console.error('err1');",
      ], {
        onStdoutData: (chunk) => stdoutChunks.push(chunk.toString()),
        onStderrData: (chunk) => stderrChunks.push(chunk.toString()),
      });
      expect(result.stdout).toContain('out1');
      expect(result.stdout).toContain('out2');
      expect(result.stderr).toContain('err1');
    });
  });

  describe('killAllActiveProcesses', () => {
    it('kills an active child and leaves no processes in the registry', async () => {
      const ready = Promise.withResolvers<void>();
      const running = spawnWithTimeout(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 60000)'], {
        onStdoutData: () => ready.resolve(),
      });
      try {
        await awaitSignal(ready.promise, 'the tracked child to report ready');
      } finally {
        await killAllActiveProcesses();
      }
      const result = await running;
      expect(result.killed).toBe(false); // The flag is set by timeout, not external kill.
      expect(result.exitCode).not.toBe(0);
      await expect(killAllActiveProcesses()).resolves.toBeUndefined();
    });

    it('should be a no-op when no processes are active', async () => {
      await expect(killAllActiveProcesses()).resolves.toBeUndefined();
    });

    it.skipIf(process.platform === 'win32')('should kill descendants that survive their group leader', async () => {
      let resolveDescendantPid!: (pid: number) => void;
      const descendantPid = new Promise<number>(resolve => { resolveDescendantPid = resolve; });
      const script = [
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"], { stdio: 'ignore' });",
        'console.log(child.pid);',
        "process.on('SIGTERM', () => process.exit(0));",
        'setInterval(() => {}, 1000);',
      ].join(' ');
      const promise = spawnWithTimeout('node', ['-e', script], {
        onStdoutData: chunk => {
          const pid = Number(chunk.toString().trim());
          if (Number.isInteger(pid)) resolveDescendantPid(pid);
        },
      });
      const pid = await descendantPid;

      await expect(killAllActiveProcesses()).resolves.toBeUndefined();
      await promise;
      expect(() => process.kill(pid, 0)).toThrow();
    });
  });
});
