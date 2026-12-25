import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, open as file, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { backup as sqliteBackup, type DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { preservesPosixMode } from './platform.ts';
import { bindVerificationEnvironment, type Spec } from './spec.ts';
import { objects } from './state/identity.ts';
import { backupSource, matchingRun, sourceBinding } from './state/operator.ts';
import { hash, open } from './state/schema.ts';
import { validateBaseline } from './verification/oracle.ts';
import { lock, openGit } from './workspace/index.ts';

const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const manifest = z.strictObject({
  version: z.literal(1), format: z.enum(['sha1', 'sha256']),
  database: checksum, bundle: checksum,
  logs: z.record(z.string(), checksum).optional(),
  retained: z.strictObject({
    id: z.string(), config: checksum, revision: z.int().nonnegative(), source: checksum,
    baseline: checksum.nullable(),
    pins: z.array(z.strictObject({ commit: z.string(), tree: z.string() })).nonempty(),
  }),
});

export interface BackupOptions { withLogs?: boolean }

async function sync(path: string, directory = false) {
  if (directory && !preservesPosixMode()) return;
  await using handle = await file(path, preservesPosixMode() ? 'r' : 'r+');
  await handle.sync();
}

async function digest(path: string) {
  const sum = createHash('sha256');
  for await (const chunk of createReadStream(path)) sum.update(chunk);
  return sum.digest('hex');
}

function retained(db: DatabaseSync, spec: Spec) {
  const { id, config, revision } = matchingRun(db, spec);
  const source = backupSource(db);
  if (!source.manifest) throw new Error('Missing source manifest');
  sourceBinding(db, source.fingerprint);
  if (spec.oracle && !source.baseline) throw new Error('Missing oracle baseline');
  if (source.baseline !== null) validateBaseline(source.baseline);
  return {
    id, config, revision, source: source.fingerprint,
    baseline: source.baseline === null ? null : hash(source.baseline),
    pins: objects(db).sort((a, b) => a.commit.localeCompare(b.commit)),
  };
}

async function copyLogs(sourceDir: string, destinationDir: string): Promise<Record<string, string> | undefined> {
  const names = await readdir(sourceDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const logs: Record<string, string> = {};
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    if (basename(name) !== name || name === '.' || name === '..') throw new Error(`Invalid backup log name: ${name}`);
    const source = join(sourceDir, name);
    if (!(await lstat(source)).isFile()) continue;
    if (!Object.keys(logs).length) await mkdir(destinationDir, { mode: 0o700 });
    const target = join(destinationDir, name);
    await copyFile(source, target);
    await sync(target);
    logs[name] = await digest(target);
  }
  if (!Object.keys(logs).length) return undefined;
  await sync(destinationDir, true);
  return logs;
}

export async function backup(spec: Spec, destination: string, options: BackupOptions = {}) {
  await bindVerificationEnvironment(spec);
  const root = resolve(destination);
  const release = await lock(spec);
  try {
    using db = open(join(spec.pipeline.stateDir, 'run.db'), true);
    const binding = retained(db, spec);
    await using git = await openGit(spec, binding.id);
    await mkdir(root, { mode: 0o700 });
    try {
      const database = join(root, 'run.db');
      const bundle = join(root, 'git.bundle');
      // Source manifest and immutable baseline bytes live inside this same DB snapshot.
      await sqliteBackup(db, database);
      await git.bundle(bundle, binding.pins);
      await sync(database);
      await sync(bundle);
      const logs = options.withLogs
        ? await copyLogs(join(spec.pipeline.stateDir, '.aamf-agent-logs'), join(root, 'logs'))
        : undefined;
      const data = manifest.parse({
        version: 1, format: git.format, database: await digest(database), bundle: await digest(bundle),
        ...(logs ? { logs } : {}), retained: binding,
      });
      await writeFile(join(root, 'manifest.json'), JSON.stringify(data), { flag: 'wx', flush: true });
      await sync(root, true);
      await sync(dirname(root), true);
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      throw error;
    }
  } finally {
    await release();
  }
}

export async function restore(spec: Spec, directory: string) {
  await bindVerificationEnvironment(spec);
  const root = resolve(directory);
  const data = manifest.parse(JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8')));
  const state = resolve(spec.pipeline.stateDir);
  const target = resolve(spec.target.outputPath);
  const release = await lock(spec);
  try {
    if ((await readdir(state)).some(name => name !== 'run.lock') || (await readdir(target)).length) {
      throw new Error('Restore requires empty state and target roots');
    }
    const stage = await mkdtemp(join(state, 'restore-'));
    try {
      for (const [name, expected] of [['run.db', data.database], ['git.bundle', data.bundle]]) {
        const source = join(root, name);
        const copy = join(stage, name);
        if (!(await lstat(source)).isFile()) throw new Error(`Invalid backup file: ${name}`);
        await copyFile(source, copy);
        if (await digest(copy) !== expected) throw new Error(`Invalid backup digest: ${name}`);
        await sync(copy);
      }
      const database = join(stage, 'run.db');
      {
        using db = open(database, true);
        if (hash(retained(db, spec)) !== hash(data.retained)) throw new Error('Backup identity or pin mismatch');
      }
      const stagedLogs = data.logs ? join(stage, 'logs') : undefined;
      if (data.logs && stagedLogs) {
        await mkdir(stagedLogs, { mode: 0o700 });
        for (const [name, expected] of Object.entries(data.logs)) {
          if (basename(name) !== name || name === '.' || name === '..') throw new Error(`Invalid backup log name: ${name}`);
          const source = join(root, 'logs', name);
          const copy = join(stagedLogs, name);
          if (!(await lstat(source)).isFile()) throw new Error(`Invalid backup log file: ${name}`);
          await copyFile(source, copy);
          if (await digest(copy) !== expected) throw new Error(`Invalid backup digest: logs/${name}`);
          await sync(copy);
        }
      }
      const repo = await mkdtemp(join(target, '.restore-'));
      try {
        const isolated = { ...spec, target: { ...spec.target, outputPath: repo }, pipeline: { ...spec.pipeline, stateDir: stage } };
        await using git = await openGit(isolated, data.retained.id, data.format);
        await git.unbundle(join(stage, 'git.bundle'), data.retained.pins);
        await rename(join(repo, '.git'), join(target, '.git'));
        await sync(target, true);
        if (stagedLogs) await rename(stagedLogs, join(state, '.aamf-agent-logs'));
        await rename(database, join(state, 'run.db'));
        await sync(state, true);
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  } finally {
    await release();
  }
}
