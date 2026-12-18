import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { newMemoryWorkspaceRoot } from './memory-workspace-fs.js';

export async function writeWorkspaceFile(root: string, path: string, contents: string): Promise<void> {
  const file = resolve(root, path);
  const local = relative(root, file);
  if (!local || isAbsolute(path) || isAbsolute(local) || local === '..' || local.startsWith(`..${sep}`)) {
    throw new Error(`Fixture write must name a file under ${root}: ${path}`);
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents, 'utf8');
}

export function createTestResources() {
  const teardowns: (() => void | Promise<void>)[] = [];

  return {
    defer(teardown: () => void | Promise<void>): void {
      teardowns.push(teardown);
    },
    async directory(kind: 'memory' | 'disk', label: string): Promise<string> {
      if (!/^[\w.-]+$/.test(label) || label === '.' || label === '..') {
        throw new Error(`Invalid fixture directory label: ${label}`);
      }
      const path = kind === 'disk'
        ? await mkdtemp(join(tmpdir(), `aamf-${label}-`))
        : join(newMemoryWorkspaceRoot(), label);
      if (kind === 'memory') await mkdir(path, { recursive: true });
      teardowns.push(() => rm(path, { recursive: true, force: true }));
      return path;
    },
    async cleanup(): Promise<void> {
      const failures: unknown[] = [];
      while (teardowns.length > 0) {
        try {
          await teardowns.pop()!();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length) throw new AggregateError(failures, 'Test resource cleanup failed');
    },
  };
}
