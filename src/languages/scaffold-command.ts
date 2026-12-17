/**
 * Declarative Language Pack `scaffoldCommand` execution.
 *
 * A configured command replaces the built-in (or generic) scaffolder and runs
 * through the host-owned `SandboxExecutor` under the same `offline-verify`
 * confinement as verification commands. Inputs and a per-input completion
 * marker live in a root-level `.aamf/` state directory that is excluded from
 * target Git snapshots, so reruns against the same output skip completed
 * commands instead of clobbering their results.
 *
 * @module languages/scaffold-command
 */

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from '../logging/logger.js';
import type { LanguageScaffoldFn, ScaffoldOptions, ScaffoldResult } from './types.js';

/** Root-level directory reserved for scaffold-hook inputs and completion markers. */
export const SCAFFOLD_STATE_DIR = '.aamf';
const SCAFFOLD_UNITS_FILE = 'compilation-units.json';

/** True for root-level scaffold-hook state, which must never be promoted into target Git snapshots. */
export function isScaffoldStatePath(relPosixPath: string): boolean {
  const normalized = relPosixPath.replaceAll('\\', '/').replace(/^\.\//, '');
  return normalized === SCAFFOLD_STATE_DIR || normalized.startsWith(`${SCAFFOLD_STATE_DIR}/`);
}

/** Prefer a configured `scaffoldCommand`; unconfigured packs keep their built-in or generic scaffolder. */
export function withScaffoldCommand(
  command: string | undefined,
  fallback: LanguageScaffoldFn,
): LanguageScaffoldFn {
  if (command === undefined) return fallback;
  return (options, result, logger) => runScaffoldCommand(command, options, result, logger);
}

async function runScaffoldCommand(
  command: string,
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
): Promise<void> {
  if (!command.trim()) throw new Error('Language Pack scaffoldCommand must not be blank');
  const { sandbox } = options;
  if (!sandbox) throw new Error('Language Pack scaffoldCommand requires a host sandbox');

  const root = await realpath(options.outputPath);
  const stateDir = join(root, SCAFFOLD_STATE_DIR);
  const unitsJson = `${JSON.stringify(options.compilationUnits, null, 2)}\n`;
  const key = createHash('sha256').update(JSON.stringify([
    command,
    options.targetLanguage,
    options.targetFramework ?? null,
    options.projectName,
    unitsJson,
  ])).digest('hex');
  const marker = join(stateDir, `scaffold-${key}.done`);

  await ensureStateDir(stateDir);
  if (await stateFileStat(marker)) {
    result.filesSkipped++;
    logger.debug(`Skipped completed Language Pack scaffoldCommand for ${options.targetLanguage}`);
    return;
  }
  await writeStateFile(join(stateDir, SCAFFOLD_UNITS_FILE), unitsJson);

  const before = await listTree(root);
  const res = await sandbox.exec({
    command,
    shell: true,
    cwd: options.outputPath,
    profile: 'offline-verify',
    env: {
      ...options.env,
      AAMF_COMPILATION_UNITS_FILE: join(options.outputPath, SCAFFOLD_STATE_DIR, SCAFFOLD_UNITS_FILE),
      AAMF_OUTPUT_PATH: options.outputPath,
      AAMF_PROJECT_NAME: options.projectName,
      AAMF_TARGET_LANGUAGE: options.targetLanguage,
      ...(options.targetFramework ? { AAMF_TARGET_FRAMEWORK: options.targetFramework } : {}),
    },
    writableRoots: [options.outputPath, ...(options.writableRoots ?? [])],
    timeoutMs: options.commandTimeoutMs,
    signal: options.signal,
  });
  if (res.timedOut || res.cancelled || res.exitCode !== 0) {
    const reason = res.timedOut ? `timed out (${res.durationMs}ms)` : res.cancelled ? 'cancelled' : `exited ${res.exitCode}`;
    const output = [res.stderr.trim(), res.stdout.trim()].filter(Boolean).join('\n');
    throw new Error(`Language Pack scaffoldCommand ${reason}${output ? `: ${output}` : ''}`);
  }

  for (const [path, kind] of await listTree(root)) {
    if (before.has(path)) continue;
    if (kind === 'dir') result.dirsCreated++;
    else result.filesCreated++;
  }
  // The command may have rewritten `.aamf/`; re-validate before the host writes the marker.
  await ensureStateDir(stateDir);
  await writeStateFile(marker, `${key}\n`);
  logger.debug(`Executed Language Pack scaffoldCommand for ${options.targetLanguage}`);
}

async function ensureStateDir(stateDir: string): Promise<void> {
  try {
    const info = await lstat(stateDir);
    if (!info.isDirectory()) throw new Error(`Unsafe scaffold state directory: ${stateDir}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(stateDir);
  }
}

async function stateFileStat(path: string): Promise<{ dev: number; ino: number } | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1) {
      throw new Error(`Unsafe scaffold state file (expected a single regular inode): ${path}`);
    }
    return { dev: info.dev, ino: info.ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** Write host-owned state without following links or truncating an inode shared outside the worktree. */
async function writeStateFile(path: string, content: string): Promise<void> {
  const existing = await stateFileStat(path);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | (existing ? 0 : constants.O_EXCL);
  const handle = await open(path, flags, 0o644);
  try {
    const pinned = await handle.stat();
    if (!pinned.isFile() || pinned.nlink !== 1 || (existing && (pinned.dev !== existing.dev || pinned.ino !== existing.ino))) {
      throw new Error(`Unsafe scaffold state file (expected a single regular inode): ${path}`);
    }
    await handle.truncate(0);
    await handle.writeFile(content, 'utf-8');
  } finally {
    await handle.close();
  }
}

async function listTree(root: string): Promise<Map<string, 'file' | 'dir'>> {
  const tree = new Map<string, 'file' | 'dir'>();
  const visit = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || (dir === root && entry.name === SCAFFOLD_STATE_DIR)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        tree.set(path, 'dir');
        await visit(path);
      } else {
        tree.set(path, 'file');
      }
    }
  };
  await visit(root);
  return tree;
}
