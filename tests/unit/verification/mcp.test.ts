import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CheckResult } from '../../../src/contracts.ts';
import { createVerifyMcpHandler } from '../../../src/verification/mcp.ts';

function parseToolPayload(response: { result?: unknown } | null): { payload: Record<string, unknown>; isError: boolean } {
  const result = response?.result as { content?: Array<{ text: string }>; isError?: boolean };
  return {
    payload: JSON.parse(result.content?.[0]?.text ?? '{}') as Record<string, unknown>,
    isError: Boolean(result.isError),
  };
}

describe('verify MCP JSON-RPC handler', () => {
  it('handles initialize, notifications, ping, tools/list, and unknown methods', async () => {
    const handler = createVerifyMcpHandler({
      cwd: '/tmp/target',
      sourceRoot: '/tmp/source',
      signal: new AbortController().signal,
      check: async () => [],
    });

    const init = await handler({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    expect(init?.result).toMatchObject({
      protocolVersion: '2025-03-26',
      serverInfo: { name: 'raa-verify' },
    });

    const notif = await handler({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notif).toBeNull();

    const ping = await handler({ jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(ping?.result).toEqual({});

    const listed = await handler({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(listed).not.toBeNull();
    const tools = (listed!.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map(tool => tool.name)).toEqual([
      'verify_workspace',
      'list_oracle_logs',
      'read_oracle_log',
    ]);

    const unknown = await handler({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
    expect(unknown?.error?.code).toBe(-32601);
  });

  it('streams and slices oracle logs with exact line counts, line-numbered matches, >64KB line truncation, and path safety', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-unit-mcp-'));
    try {
      const logDir = join(root, 'logs');
      const outside = join(root, 'outside');
      await mkdir(join(logDir, 'scenarios'), { recursive: true });
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, 'secret.txt'), 'TOP_SECRET\n', 'utf8');
      await writeFile(
        join(logDir, 'oracle.stdout.log'),
        'line 1 ok\nline 2 ERROR alpha\nline 3 ok\nline 4 ERROR beta\n',
        'utf8',
      );
      await writeFile(join(logDir, 'huge-line.log'), `${'Z'.repeat(80_000)}\nsecond line\n`, 'utf8');
      await writeFile(join(logDir, 'scenarios', 'case.log'), 'detail\n', 'utf8');
      await symlink(join(outside, 'secret.txt'), join(logDir, 'escape.log'));

      const handler = createVerifyMcpHandler({
        cwd: join(root, 'target'),
        sourceRoot: join(root, 'source'),
        signal: new AbortController().signal,
        oracleLogDirs: [logDir],
        check: async () => [],
      });

      const listRes = parseToolPayload(await handler({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_oracle_logs', arguments: {} },
      }));
      expect(listRes.isError).toBe(false);
      expect((listRes.payload.files as Array<{ path: string }>).map(file => file.path)).toEqual([
        'huge-line.log',
        'oracle.stdout.log',
        'scenarios/case.log',
      ]);

      const readRes = parseToolPayload(await handler({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'read_oracle_log',
          arguments: { file: 'oracle.stdout.log', contains: 'ERROR', offsetLine: 2, limitLines: 1 },
        },
      }));
      expect(readRes.isError).toBe(false);
      expect(readRes.payload).toMatchObject({
        file: 'oracle.stdout.log',
        totalLines: 4,
        matchedLines: 2,
        offsetLine: 2,
        returnedLines: 1,
        truncated: false,
        content: 'L4: line 4 ERROR beta',
      });

      const hugeFirst = parseToolPayload(await handler({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'read_oracle_log',
          arguments: { file: 'huge-line.log', offsetLine: 1, limitLines: 5 },
        },
      }));
      expect(hugeFirst.isError).toBe(false);
      expect(hugeFirst.payload).toMatchObject({
        totalLines: 2,
        matchedLines: 2,
        offsetLine: 1,
        returnedLines: 1,
        truncated: true,
      });
      expect(String(hugeFirst.payload.content)).toContain('... [line truncated]');

      const hugeSecond = parseToolPayload(await handler({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'read_oracle_log',
          arguments: { file: 'huge-line.log', offsetLine: 2, limitLines: 5 },
        },
      }));
      expect(hugeSecond.isError).toBe(false);
      expect(hugeSecond.payload).toMatchObject({
        returnedLines: 1,
        truncated: false,
        content: 'second line',
      });

      const dirRead = parseToolPayload(await handler({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'read_oracle_log', arguments: { file: 'scenarios' } },
      }));
      expect(dirRead.isError).toBe(true);

      const unpermittedDir = parseToolPayload(await handler({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'list_oracle_logs', arguments: { logDir: outside } },
      }));
      expect(unpermittedDir.isError).toBe(true);

      const traversal = parseToolPayload(await handler({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'read_oracle_log', arguments: { file: '../outside/secret.txt' } },
      }));
      expect(traversal.isError).toBe(true);

      const symlinkEscape = parseToolPayload(await handler({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'read_oracle_log', arguments: { file: 'escape.log' } },
      }));
      expect(symlinkEscape.isError).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs verify_workspace and exposes newly created oracle logDirs to subsequent log queries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-unit-mcp-verify-'));
    try {
      const freshLogDir = join(root, 'run-2');
      await mkdir(freshLogDir, { recursive: true });
      await writeFile(join(freshLogDir, 'report.json'), '{"failed":1}\n', 'utf8');

      const seenRequests: Array<{
        includeTest?: boolean;
        includeOracle?: boolean;
        includeLint?: boolean;
        oracleFilter?: string;
      }> = [];
      const handler = createVerifyMcpHandler({
        cwd: join(root, 'target'),
        sourceRoot: join(root, 'source'),
        signal: new AbortController().signal,
        check: async req => {
          seenRequests.push({
            includeTest: req.includeTest,
            includeOracle: req.includeOracle,
            includeLint: req.includeLint,
            oracleFilter: req.oracleFilter,
          });
          const checks: CheckResult[] = [
            { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
            {
              name: 'oracle',
              passed: false,
              severity: 'hard',
              exitCode: 1,
              durationMs: 12,
              output: 'FAIL',
              logDir: freshLogDir,
            },
          ];
          return checks;
        },
      });

      const verifyRes = parseToolPayload(await handler({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'verify_workspace',
          arguments: { includeTest: false, includeLint: false, oracleFilter: 'hdfs-reduce-push-commit-read' },
        },
      }));
      expect(verifyRes.isError).toBe(false);
      expect(verifyRes.payload.passed).toBe(false);
      expect(seenRequests).toEqual([{
        includeTest: false,
        includeOracle: true,
        includeLint: false,
        oracleFilter: 'hdfs-reduce-push-commit-read',
      }]);

      const badFilter = parseToolPayload(await handler({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'verify_workspace',
          arguments: { oracleFilter: 'bad; rm -rf /' },
        },
      }));
      expect(badFilter.isError).toBe(true);

      const readRes = parseToolPayload(await handler({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'read_oracle_log', arguments: { file: 'report.json' } },
      }));
      expect(readRes.isError).toBe(false);
      expect(readRes.payload.content).toBe('{"failed":1}');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
