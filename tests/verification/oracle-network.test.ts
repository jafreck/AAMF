import { dirname } from 'node:path';
import type { SandboxExecRequest } from '@cadre-dev/framework/runtime';
import { expect, it } from 'vitest';
import { scriptCommands } from '../helpers/sandbox.ts';
import { fixture } from '../helpers/verification.ts';
import { disposable } from '../../src/verification/sandbox.ts';

it('offers configured network channels only to oracle commands', async () => {
  const { spec, env } = await fixture();
  spec.oracle = {
    captureCommand: 'capture',
    verifyCommand: 'verify',
    network: 'unix-socket',
    loopbackListeners: [{ name: 'worker-rpc', host: '127.0.0.1' }],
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
  expect(seen[0]?.loopbackListeners).toEqual([{ name: 'worker-rpc', host: '127.0.0.1' }]);
  const socketDir = seen[0]?.unixSocketDir;
  expect(socketDir).toBeDefined();
  expect(seen[0]?.writableRoots).toContain(dirname(socketDir!));
  expect(seen[0]?.writableRoots).not.toContain(socketDir);
  expect(seen[1]?.unixSocketDir).toBeUndefined();
  expect(seen[1]?.loopbackListeners).toBeUndefined();
  expect(seen[1]?.env?.AAMF_ORACLE_SOCKET_DIR).toBeUndefined();
  expect(seen[1]?.writableRoots).not.toContain(dirname(socketDir!));
});

it('exposes configured oracle assets and policy config to verification commands', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { spec, env } = await fixture();
  const assets = join(env.cwd, '..', 'oracle-assets');
  const policy = join(env.cwd, '..', 'policy.config.json');
  await mkdir(assets, { recursive: true });
  await writeFile(policy, '{}');
  spec.oracle = {
    captureCommand: 'capture',
    verifyCommand: 'verify',
    assetsPath: assets,
    policyConfigPath: policy,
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
  expect(seen[0]?.env?.AAMF_ORACLE_ASSETS).toBe(assets);
  expect(seen[0]?.env?.AAMF_ORACLE_POLICY_CONFIG).toBe(policy);
  expect(seen[0]?.readableRoots).toContain(assets);
  expect(seen[1]?.env?.AAMF_ORACLE_ASSETS).toBe(assets);
  expect(seen[1]?.env?.AAMF_ORACLE_POLICY_CONFIG).toBe(policy);
  expect(seen[1]?.readableRoots).toContain(assets);
});
