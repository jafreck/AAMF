import { randomUUID } from 'node:crypto';
import nodeFs from 'node:fs';
import nodePromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFsFromVolume, Volume } from 'memfs';
import { afterAll } from 'vitest';

// Keep paths routed to memfs when callers canonicalize the host temp directory.
const root = join(nodeFs.realpathSync(tmpdir()), `aamf-memory-workspaces-${randomUUID()}`);
export const workspaceFs = createFsFromVolume(new Volume());
const { copyFile: diskCopyFile, rename: diskRename, link: diskLink } = nodePromises;

export function isMemoryPath(input: unknown): boolean {
  const path = input instanceof URL && input.protocol === 'file:' ? fileURLToPath(input)
    : Buffer.isBuffer(input) ? input.toString() : input;
  if (typeof path !== 'string') return false;
  const absolute = resolve(path);
  return absolute === root || absolute.startsWith(`${root}${sep}`);
}

const restore: Array<() => void> = [];

function patch<T, K extends keyof T>(module: T, key: K, replacement: T[K]): void {
  const original = module[key];
  module[key] = replacement;
  restore.push(() => { module[key] = original; });
}

type FsMethod = (...args: never[]) => unknown;

function route<F extends FsMethod>(onDisk: F, inMemory: FsMethod, pathIndex = 0): F {
  return new Proxy(onDisk, {
    apply(target, receiver: unknown, args: unknown[]) {
      return Reflect.apply(isMemoryPath(args[pathIndex]) ? inMemory : target, receiver, args);
    },
  });
}

function installRoutes(): void {
  const mem = workspaceFs.promises;
  for (const key of [
    'access', 'appendFile', 'chmod', 'lstat', 'mkdir', 'mkdtemp', 'readdir',
    'readFile', 'readlink', 'realpath', 'rm', 'rmdir', 'stat', 'unlink', 'writeFile',
  ] as const) {
    patch(nodePromises, key, route(nodePromises[key], mem[key]));
  }
  const flags = ['O_WRONLY', 'O_RDWR', 'O_CREAT', 'O_EXCL', 'O_TRUNC', 'O_APPEND', 'O_NOFOLLOW', 'O_NONBLOCK'] as const;
  const diskOpen = nodePromises.open;
  patch(nodePromises, 'open', route(diskOpen, (...[path, flag, mode]: Parameters<typeof diskOpen>) => {
    const mapped = typeof flag === 'number' ? flags.reduce((mask, name) =>
      nodeFs.constants[name] & flag ? mask | workspaceFs.constants[name] : mask, 0) : flag;
    return mem.open(path, mapped, mode);
  }));
  patch(nodePromises, 'symlink', route(nodePromises.symlink, mem.symlink, 1));
  patch(nodePromises, 'link', async (from, to) => {
    const inMemory = isMemoryPath(from);
    if (inMemory !== isMemoryPath(to)) {
      throw Object.assign(new Error('Cannot link between disk and a fake workspace'), { code: 'EXDEV' });
    }
    return (inMemory ? mem.link : diskLink)(from, to);
  });
  patch(nodePromises, 'rename', async (from, to) => {
    const inMemory = isMemoryPath(from);
    if (inMemory !== isMemoryPath(to)) {
      throw Object.assign(new Error('Cannot rename between disk and a fake workspace'), { code: 'EXDEV' });
    }
    return (inMemory ? mem.rename : diskRename)(from, to);
  });
  patch(nodePromises, 'copyFile', async (from, to, mode = 0) => {
    const fromMemory = isMemoryPath(from);
    const toMemory = isMemoryPath(to);
    if (fromMemory === toMemory) {
      return (fromMemory ? mem.copyFile : diskCopyFile)(from, to, mode);
    }
    if (mode & nodeFs.constants.COPYFILE_FICLONE_FORCE) {
      throw Object.assign(new Error('Cannot clone between disk and a fake workspace'), { code: 'EXDEV' });
    }
    const dest = toMemory ? mem : nodePromises;
    const content = fromMemory ? await mem.readFile(from) : await nodePromises.readFile(from);
    const { mode: sourceMode } = await (fromMemory ? mem.stat(from) : nodePromises.stat(from));
    await dest.writeFile(to, content, { mode: Number(sourceMode), flag: mode & nodeFs.constants.COPYFILE_EXCL ? 'wx' : 'w' });
  });
  patch(nodeFs, 'existsSync', route(nodeFs.existsSync, workspaceFs.existsSync));
  patch(nodeFs, 'mkdirSync', route(nodeFs.mkdirSync, workspaceFs.mkdirSync));
  patch(nodeFs, 'readFileSync', route(nodeFs.readFileSync, workspaceFs.readFileSync));
  patch(nodeFs, 'rmSync', route(nodeFs.rmSync, workspaceFs.rmSync));
  patch(nodeFs, 'statSync', route(nodeFs.statSync, workspaceFs.statSync.bind(workspaceFs)));
  patch(nodeFs, 'createReadStream', route(nodeFs.createReadStream, workspaceFs.createReadStream.bind(workspaceFs)));
  // Cadre also imports Node's named fs exports. Keep those live bindings in sync.
  syncBuiltinESMExports();
}

export function newMemoryWorkspaceRoot(): string {
  if (restore.length === 0) installRoutes();
  return join(root, randomUUID());
}

afterAll(() => {
  for (const undo of restore.reverse()) undo();
  restore.length = 0;
  syncBuiltinESMExports();
  workspaceFs.rmSync(root, { recursive: true, force: true });
});
