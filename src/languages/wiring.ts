import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { path } from '../contracts.ts';

async function inspect(cwd: string, file: string) {
  let location = cwd;
  for (const part of path.parse(file).split('/')) {
    location = join(location, part);
    const stat = await lstat(location).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!stat) return false;
    if (stat.isSymbolicLink()) throw new Error(`Refusing symlink in generated path: ${file}`);
    if (location === join(cwd, file) ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(`Invalid generated path: ${file}`);
    }
  }
  return true;
}

export async function applyWiring(cwd: string, wiring: Record<string, string>): Promise<void> {
  const entries = Object.entries(wiring);
  for (const [file] of entries) await inspect(cwd, file);
  for (const [file, content] of entries) {
    const dest = join(cwd, file);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content);
  }
}
