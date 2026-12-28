import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Sandbox } from '@cadre-dev/framework/sandbox';
import { describe, expect, it } from 'vitest';
import { startVerifyMcpServer } from '../../../src/verification/mcp.ts';

describe('host-side verify MCP HTTP server', () => {
  it('enforces bearer authentication and serves verify_workspace and log queries to an OS-confined agent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-verify-mcp-'));
    try {
      const workDir = join(root, 'work');
      const logDir = join(root, 'oracle-logs');
      const outsideFile = join(logDir, 'escape.txt');
      await mkdir(workDir, { recursive: true });
      await mkdir(logDir, { recursive: true });
      await writeFile(join(logDir, 'scenario.log'), 'line-a\nFAIL_TOKEN\nline-c\n', 'utf8');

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
          `let escaped = false;`,
          `try { fs.writeFileSync(${JSON.stringify(outsideFile)}, 'nope'); escaped = true; } catch {}`,
          'async function rpc(id, method, params) {',
          '  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });',
          '  if (!res.ok) throw new Error("HTTP " + res.status);',
          '  return res.json();',
          '}',
          '(async () => {',
          '  const init = await rpc(1, "initialize", { protocolVersion: "2025-03-26" });',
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
          expect(parsed.read.content).toBe('FAIL_TOKEN');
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
});
