import { readdir, copyFile as fsCopyFile, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  atomicWriteFile,
  atomicWriteJSON,
  ensureDir,
  exists,
  readJSON,
} from '@cadre-dev/framework/util/fs';

export {
  atomicWriteFile as atomicWrite,
  ensureDir,
  exists as fileExists,
  readJSON as readJson,
  atomicWriteJSON as writeJson,
};

/**
 * Return true when `candidatePath` resolves inside (or equal to) `rootPath`.
 */
export function isPathInsideRoot(rootPath: string, candidatePath: string): boolean {
  const rel = relative(resolve(rootPath), resolve(candidatePath));
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * List files in a directory, optionally filtering by a simple suffix pattern
 * (e.g. ".json", ".ts").
 */
export async function listFiles(dirPath: string, pattern?: string): Promise<string[]> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  let files = entries.filter((e) => e.isFile()).map((e) => e.name);
  if (pattern) {
    const suffix = pattern.startsWith('.') ? pattern : `.${pattern}`;
    files = files.filter((f) => extname(f) === suffix);
  }
  return files;
}

/**
 * Copy a file from src to dest, creating the destination directory if needed.
 */
export async function copyFile(src: string, dest: string): Promise<void> {
  await ensureDir(dirname(dest));
  await fsCopyFile(src, dest);
}

/**
 * Recursively remove a directory. No-op if it does not exist.
 */
export async function removeDir(dirPath: string): Promise<void> {
  await rm(dirPath, { recursive: true, force: true });
}

/**
 * Count the number of lines in a file by streaming it in chunks and
 * counting newline characters. Does not read the entire file into memory.
 */
export async function countFileLines(filePath: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let count = 0;
    const stream = createReadStream(filePath);
    stream.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (let i = 0; i < buf.length; i++) {
        if (buf[i] === 0x0a) count++;
      }
    });
    stream.on('end', () => resolve(count));
    stream.on('error', (err) => reject(err));
  });
}
