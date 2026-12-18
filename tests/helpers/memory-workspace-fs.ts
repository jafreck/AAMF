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

function absolutePath(input: unknown): string | undefined {
  const path = input instanceof URL && input.protocol === 'file:' ? fileURLToPath(input)
    : Buffer.isBuffer(input) ? input.toString() : input;
  return typeof path === 'string' ? resolve(path) : undefined;
}

function isWithin(directory: string, path: string): boolean {
  return path === directory || path.startsWith(`${directory}${sep}`);
}

export function isMemoryPath(input: unknown): boolean {
  const path = absolutePath(input);
  return path !== undefined && isWithin(root, path);
}

const restore: Array<() => void> = [];
export interface MemoryFsPoint {
  readonly method: string;
  readonly paths: readonly string[];
  readonly phase: 'before' | 'after';
}
const observers = new Map<string, (point: MemoryFsPoint) => void>();

export function observeMemoryWorkspace(directory: string, onOperation: (point: MemoryFsPoint) => void): () => void {
  const path = resolve(directory);
  if (!isMemoryPath(path) || path === root || observers.has(path)) throw new Error(`Invalid memory workspace observer: ${path}`);
  observers.set(path, onOperation);
  return () => { observers.delete(path); };
}

function observe(method: string, args: readonly unknown[], execute: () => unknown): unknown {
  const paths = args.flatMap(arg => {
    const path = absolutePath(arg);
    return path === undefined ? [] : [path];
  });
  const listeners = [...observers].filter(([dir]) => paths.some(path => isWithin(dir, path)));
  if (!listeners.length) return execute();
  for (const [, notify] of listeners) notify({ method, paths, phase: 'before' });
  const after = (value: unknown) => {
    for (const [, notify] of listeners) notify({ method, paths, phase: 'after' });
    return value;
  };
  const result = execute();
  return result instanceof Promise ? result.then(after) : after(result);
}

function patch<T, K extends keyof T>(module: T, key: K, replacement: T[K]): void {
  const original = module[key];
  module[key] = replacement;
  restore.push(() => { module[key] = original; });
}

type FsMethod = (...args: never[]) => unknown;

function route<F extends FsMethod>(onDisk: F, inMemory: FsMethod, pathIndex = 0, method = onDisk.name): F {
  return new Proxy(onDisk, {
    apply(target, receiver: unknown, args: unknown[]) {
      if (!isMemoryPath(args[pathIndex])) return Reflect.apply(target, receiver, args);
      return observe(method, [args[pathIndex]], () => Reflect.apply(inMemory, receiver, args));
    },
  });
}

function installRoutes(): void {
  const mem = workspaceFs.promises;
  for (const key of [
    'access', 'appendFile', 'chmod', 'lstat', 'mkdir', 'mkdtemp', 'readdir',
    'readFile', 'readlink', 'realpath', 'rm', 'rmdir', 'stat', 'unlink', 'writeFile',
  ] as const) {
    patch(nodePromises, key, route(nodePromises[key], mem[key], 0, key));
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
    if (!inMemory) return diskLink(from, to);
    await observe('link', [from, to], () => mem.link(from, to));
  });
  patch(nodePromises, 'rename', async (from, to) => {
    const inMemory = isMemoryPath(from);
    if (inMemory !== isMemoryPath(to)) {
      throw Object.assign(new Error('Cannot rename between disk and a fake workspace'), { code: 'EXDEV' });
    }
    if (!inMemory) return diskRename(from, to);
    await observe('rename', [from, to], () => mem.rename(from, to));
  });
  patch(nodePromises, 'copyFile', async (from, to, mode = 0) => {
    const fromMemory = isMemoryPath(from);
    const toMemory = isMemoryPath(to);
    if (fromMemory === toMemory) {
      if (!fromMemory) return diskCopyFile(from, to, mode);
      await observe('copyFile', [from, to], () => mem.copyFile(from, to, mode));
      return;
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
  observers.clear();
  for (const undo of restore.reverse()) undo();
  restore.length = 0;
  syncBuiltinESMExports();
  workspaceFs.rmSync(root, { recursive: true, force: true });
});
