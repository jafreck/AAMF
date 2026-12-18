import { Server, Socket } from 'node:net';
import { afterEach, beforeEach, vi } from 'vitest';

const guard = vi.hoisted(() => {
  const violations: string[] = [];
  const deny = (operation: string) => () => {
    violations.push(operation);
    throw new Error(`Native I/O forbidden in memory integration suite: ${operation}`);
  };
  return { violations, deny };
});

vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const blocked = {
    spawn: guard.deny('spawn'), spawnSync: guard.deny('spawnSync'),
    exec: guard.deny('exec'), execSync: guard.deny('execSync'),
    execFile: guard.deny('execFile'), execFileSync: guard.deny('execFileSync'), fork: guard.deny('fork'),
  };
  return { ...real, ...blocked, default: { ...real, ...blocked } };
});

let restore: Array<() => void> = [];

beforeEach(() => {
  const connect = vi.spyOn(Socket.prototype, 'connect').mockImplementation(guard.deny('net.connect'));
  const listen = vi.spyOn(Server.prototype, 'listen').mockImplementation(guard.deny('net.listen'));
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(guard.deny('fetch'));
  restore = [() => connect.mockRestore(), () => listen.mockRestore(), () => fetch.mockRestore()];
});

export function takeBlockedNativeCalls(): string[] {
  return guard.violations.splice(0);
}

afterEach(() => {
  for (const restoreMock of restore) restoreMock();
  const calls = takeBlockedNativeCalls();
  if (calls.length > 0) throw new Error(`Memory integration scenario attempted native I/O: ${calls.join(', ')}`);
});
