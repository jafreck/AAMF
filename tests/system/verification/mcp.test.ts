import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Sandbox } from '@cadre-dev/framework/sandbox';
import { describe, expect, it } from 'vitest';
import { startVerifyMcpServer } from '../../../src/verification/mcp.ts';

describe('host-side verify MCP HTTP server', () => {
  it('enforces bearer authentication, 413 limits, FIFO rejection, and serves verify_workspace and log queries to an OS-confined agent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-verify-mcp-'));
    try {
      const workDir = join(root, 'work');
      const logDir = join(root, 'oracle-logs');
      const outsideFile = join(logDir, 'escape.txt');
      await mkdir(workDir, { recursive: true });
      await mkdir(logDir, { recursive: true });
      await writeFile(join(logDir, 'scenario.log'), 'line-a\nFAIL_TOKEN\nline-c\n', 'utf8');
      if (process.platform !== 'win32') {
        execFileSync('mkfifo', [join(logDir, 'hang.fifo')]);
      }

      let verifyCalls = 0;
      let seenFilter: string | undefined;
      const server = await startVerifyMcpServer({
        cwd: workDir,
        sourceRoot: join(root, 'source'),
        oracleLogDirs: [logDir],
        signal: new AbortController().signal,
        check: async req => {
          verifyCalls += 1;
          seenFilter = req.oracleFilter;
          expect(req.cwd).toBe(workDir);
          return [{ name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 8, output: 'ALL PASS' }];
        },
      });

      try {
        const unauth = await fetch(server.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        expect(unauth.status).toBe(401);

        const wrongPath = await fetch(server.url.replace(/\/mcp$/, '/other'), {
          method: 'POST',
          headers: { ...server.headers, 'content-type': 'application/json' },
          body: '{}',
        });
        expect(wrongPath.status).toBe(404);

        const oversized = await fetch(server.url, {
          method: 'POST',
          headers: { ...server.headers, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: { pad: 'a'.repeat(300_000) } }),
        });
        expect(oversized.status).toBe(413);

        if (process.platform !== 'win32') {
          const fifoRes = await fetch(server.url, {
            method: 'POST',
            headers: { ...server.headers, 'content-type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 3,
              method: 'tools/call',
              params: { name: 'read_oracle_log', arguments: { file: 'hang.fifo' } },
            }),
          });
          expect(fifoRes.status).toBe(200);
          const fifoBody = await fifoRes.json() as { result?: { isError?: boolean } };
          expect(fifoBody.result?.isError).toBe(true);
        }

        const port = Number(new URL(server.url).port);
        const sandbox = new Sandbox({
          mode: 'auto',
          scratchBaseDir: join(root, 'scratch'),
          protectedRoots: { deniedWriteRoots: [logDir] },
        });
        const clientScript = [
          "const fs = require('node:fs');",
          `const url = ${JSON.stringify(server.url)};`,
          `const headers = ${JSON.stringify({ ...server.headers, 'content-type': 'application/json' })};`,
          'let escaped = false;',
          `try { fs.writeFileSync(${JSON.stringify(outsideFile)}, 'nope'); escaped = true; } catch {}`,
          'async function rpc(id, method, params) {',
          '  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });',
          '  if (!res.ok) throw new Error("HTTP " + res.status);',
          '  return res.json();',
          '}',
          '(async () => {',
          '  const init = await rpc(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "sandbox-client", version: "0.1.0" } });',
          '  const read = await rpc(2, "tools/call", { name: "read_oracle_log", arguments: { file: "scenario.log", contains: "FAIL_TOKEN" } });',
          '  const verify = await rpc(3, "tools/call", { name: "verify_workspace", arguments: { oracleFilter: "case-1" } });',
          '  console.log(JSON.stringify({ escaped, server: init.result.serverInfo.name, read: JSON.parse(read.result.content[0].text), verify: JSON.parse(verify.result.content[0].text) }));',
          '})().catch(err => { console.error(err); process.exit(1); });',
        ].join('\n');

        if (process.platform !== 'win32') {
          const res = await sandbox.exec({
            command: process.execPath,
            args: ['-e', clientScript],
            cwd: workDir,
            writableRoots: [workDir],
            readableRoots: [logDir],
            network: { mode: 'online', allowedLoopbackPorts: [port] },
            timeout: { totalMs: 15_000 },
          });
          expect(res.exitCode, res.stderr).toBe(0);
          const parsed = JSON.parse(res.stdout.trim()) as {
            escaped: boolean;
            server: string;
            read: { content: string };
            verify: { passed: boolean };
          };
          expect(parsed.escaped).toBe(false);
          expect(parsed.server).toBe('raa-verify');
          expect(parsed.read.content).toBe('L2: FAIL_TOKEN');
          expect(parsed.verify.passed).toBe(true);
          expect(verifyCalls).toBe(1);
          expect(seenFilter).toBe('case-1');
          await expect(readFile(outsideFile, 'utf8')).rejects.toThrow();
        }
      } finally {
        await server.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('streams SSE progress notifications during verify_workspace when Accept includes text/event-stream', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-verify-mcp-sse-'));
    try {
      let finishVerify!: () => void;
      const verifyGate = new Promise<void>(resolveGate => {
        finishVerify = resolveGate;
      });
      const server = await startVerifyMcpServer({
        cwd: root,
        sourceRoot: root,
        signal: new AbortController().signal,
        progressIntervalMs: 15,
        check: async () => {
          await verifyGate;
          return [{ name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' }];
        },
      });
      try {
        const res = await fetch(server.url, {
          method: 'POST',
          headers: {
            ...server.headers,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/call',
            params: {
              name: 'verify_workspace',
              arguments: {},
              _meta: { progressToken: 'tok-7' },
            },
          }),
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/event-stream');
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let released = false;
        const messages: Array<Record<string, unknown>> = [];
        for (;;) {
          const { value, done } = await reader.read();
          if (value) buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find(line => line.startsWith('data: '));
            if (!dataLine) continue;
            const parsed = JSON.parse(dataLine.slice('data: '.length)) as Record<string, unknown>;
            messages.push(parsed);
            if (!released && parsed.method === 'notifications/progress') {
              released = true;
              finishVerify();
            }
          }
          if (done) break;
        }
        expect(messages.some(msg => msg.method === 'notifications/progress')).toBe(true);
        const finalMsg = messages.find(msg => msg.id === 7);
        expect(finalMsg).toBeDefined();
      } finally {
        await server.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('emits SSE keepalive comments, aborts on client disconnect, and aborts in-flight checks on close', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-verify-mcp-keepalive-'));
    try {
      let releaseKeepalive!: () => void;
      const keepaliveGate = new Promise<void>(resolveGate => {
        releaseKeepalive = resolveGate;
      });
      let abortedOnDisconnect = false;
      let startedDisconnectCheck!: () => void;
      const disconnectStarted = new Promise<void>(resolveStart => {
        startedDisconnectCheck = resolveStart;
      });
      let resolveDisconnectDone!: () => void;
      const disconnectDone = new Promise<void>(resolveDone => {
        resolveDisconnectDone = resolveDone;
      });
      let abortedDuringClose = false;
      let startedInflight!: () => void;
      const inflightStarted = new Promise<void>(resolveStart => {
        startedInflight = resolveStart;
      });
      let calls = 0;

      const server = await startVerifyMcpServer({
        cwd: root,
        sourceRoot: root,
        signal: new AbortController().signal,
        progressIntervalMs: 15,
        check: async req => {
          calls += 1;
          if (calls === 1) {
            await keepaliveGate;
            return [{ name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' }];
          }
          if (calls === 2) {
            startedDisconnectCheck();
            await new Promise<void>((_resolve, reject) => {
              const onAbort = () => {
                abortedOnDisconnect = true;
                resolveDisconnectDone();
                reject(new Error('disconnected'));
              };
              if (req.signal.aborted) onAbort();
              else req.signal.addEventListener('abort', onAbort, { once: true });
            });
            return [];
          }
          startedInflight();
          await new Promise<void>((_resolve, reject) => {
            const onAbort = () => {
              abortedDuringClose = true;
              reject(new Error('aborted'));
            };
            if (req.signal.aborted) onAbort();
            else req.signal.addEventListener('abort', onAbort, { once: true });
          });
          return [];
        },
      });

      try {
        const res = await fetch(server.url, {
          method: 'POST',
          headers: {
            ...server.headers,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 8,
            method: 'tools/call',
            params: { name: 'verify_workspace', arguments: {} },
          }),
        });
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let raw = '';
        let released = false;
        for (;;) {
          const { value, done } = await reader.read();
          if (value) raw += decoder.decode(value, { stream: true });
          if (!released && raw.includes(': keepalive')) {
            released = true;
            releaseKeepalive();
          }
          if (done) break;
        }
        expect(raw).toContain(': keepalive');
        expect(raw).not.toContain('notifications/progress');
        expect(raw).toContain('"id":8');

        const disconnectController = new AbortController();
        const disconnectFetch = fetch(server.url, {
          method: 'POST',
          headers: {
            ...server.headers,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          signal: disconnectController.signal,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 9,
            method: 'tools/call',
            params: { name: 'verify_workspace', arguments: {} },
          }),
        }).catch(() => undefined);
        await disconnectStarted;
        disconnectController.abort();
        await disconnectDone;
        await disconnectFetch;
        expect(abortedOnDisconnect).toBe(true);

        const inflightFetch = fetch(server.url, {
          method: 'POST',
          headers: { ...server.headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 10,
            method: 'tools/call',
            params: { name: 'verify_workspace', arguments: {} },
          }),
        }).catch(() => undefined);
        await inflightStarted;
        await server.close();
        await inflightFetch;
        expect(abortedDuringClose).toBe(true);
      } finally {
        await server.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('aborts an in-flight verify_workspace check when a non-SSE POST /mcp client disconnects', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-verify-mcp-disconnect-'));
    try {
      let abortedOnDisconnect = false;
      let markStarted!: () => void;
      const started = new Promise<void>(resolveStart => {
        markStarted = resolveStart;
      });
      let markAborted!: () => void;
      const aborted = new Promise<void>(resolveAbort => {
        markAborted = resolveAbort;
      });

      const server = await startVerifyMcpServer({
        cwd: root,
        sourceRoot: root,
        signal: new AbortController().signal,
        check: async req => {
          markStarted();
          await new Promise<void>((_resolve, reject) => {
            const onAbort = () => {
              abortedOnDisconnect = true;
              markAborted();
              reject(new Error('client disconnected'));
            };
            if (req.signal.aborted) onAbort();
            else req.signal.addEventListener('abort', onAbort, { once: true });
          });
          return [];
        },
      });

      try {
        const disconnectController = new AbortController();
        const requestPromise = fetch(server.url, {
          method: 'POST',
          headers: {
            ...server.headers,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          signal: disconnectController.signal,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 11,
            method: 'tools/call',
            params: { name: 'verify_workspace', arguments: {} },
          }),
        });
        const requestAborted = expect(requestPromise).rejects.toThrow();
        await started;
        disconnectController.abort();
        await aborted;
        await requestAborted;
        expect(abortedOnDisconnect).toBe(true);
      } finally {
        await server.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
