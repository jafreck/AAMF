import { dirname } from 'node:path';
import type { SandboxExecRequest } from '@cadre-dev/framework/runtime';
import { expect, it } from 'vitest';
import { scriptCommands } from '../helpers/sandbox.ts';
import { fixture } from '../helpers/verification.ts';
import { disposable } from '../../src/verification/sandbox.ts';

it('offers a Unix socket directory only to oracle commands', async () => {
  const { spec, env } = await fixture();
  spec.oracle = {
    captureCommand: 'capture',
    verifyCommand: 'verify',
    network: 'unix-socket',
  };
  const seen: SandboxExecRequest[] = [];
  const commands = scriptCommands(async request => {
    seen.push(request);
    return {};
  });
  try {
    await disposable(spec, env, async job => {
      await job.run('oracle', {}, { oracle: true });
      await job.run('build');
    });
  } finally {
    commands.mockRestore();
  }
  expect(seen).toHaveLength(2);
  expect(seen[0]?.unixSocketDir).toBe(seen[0]?.env?.AAMF_ORACLE_SOCKET_DIR);
  expect(seen[0]?.unixSocketDir?.endsWith('/oracle-network/sockets')).toBe(true);
  const socketDir = seen[0]?.unixSocketDir;
  expect(socketDir).toBeDefined();
  expect(seen[0]?.writableRoots).toContain(dirname(socketDir!));
  expect(seen[0]?.writableRoots).not.toContain(socketDir);
  expect(seen[1]?.unixSocketDir).toBeUndefined();
  expect(seen[1]?.env?.AAMF_ORACLE_SOCKET_DIR).toBeUndefined();
  expect(seen[1]?.writableRoots).not.toContain(dirname(socketDir!));
});
