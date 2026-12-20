import './memory-workspace-fs.ts';
import { SandboxService, type SandboxExecRequest } from '@cadre-dev/framework/runtime';
import { cp } from 'node:fs/promises';
import { vi } from 'vitest';

vi.mock('@cadre-dev/framework/workspace', async importOriginal => ({
  ...await importOriginal<typeof import('@cadre-dev/framework/workspace')>(),
  async cloneDirCow(source: string, target: string) {
    await cp(source, target, { recursive: true });
    return true;
  },
}));

// Keep real gate construction, evidence validation and integrity checks. Only
// the external command and the native directory clone are simulated.
export function scriptCommands(run: (request: SandboxExecRequest) => Promise<{ stdout?: string; stderr?: string; exitCode?: number }>) {
  return vi.spyOn(SandboxService.prototype, 'exec').mockImplementation(async request => ({
    durationMs: 0, timedOut: false, exitCode: 0, stdout: '', stderr: '', ...await run(request),
  }));
}
