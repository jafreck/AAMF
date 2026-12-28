import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, realpath, rm, stat, statfs } from 'node:fs/promises';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Sandbox } from '@cadre-dev/framework/sandbox';
import { defaultCliForRuntime } from './agents/provider.ts';
import { explain, isAutoOracle, resolveOracleDir, type Spec } from './config.ts';
import { probeSource } from './knowledge/index.ts';
import { checkCapabilities, language, resolveCommands } from './languages/index.ts';
import { containsPath, errorCode, nullDevice, preservesPosixMode, resolveExecutable } from './platform.ts';
import { resolveRuntimeOracle } from './verification/oracle-manifest.ts';
import { isShellBuiltin } from './verification/sandbox.ts';

const exec = promisify(execFile);

async function location(input: string) {
  const parts: string[] = [];
  let root = resolve(input);
  for (;;) {
    try {
      await lstat(root);
      break;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT' || root === dirname(root)) throw error;
      parts.unshift(basename(root));
      root = dirname(root);
    }
  }
  if (!(await stat(root)).isDirectory()) throw new Error(`Not a directory: ${root}`);
  const existing = await realpath(root);
  return { existing, path: join(existing, ...parts) };
}

export async function checkPaths(spec: Spec) {
  const [source, target, state] = await Promise.all([
    location(spec.source.path),
    location(spec.target.path),
    location(spec.stateDir),
  ]);
  if (source.path !== source.existing) throw new Error(`Missing source directory: ${source.path}`);
  if (
    containsPath(target.path, source.path)
    || containsPath(state.path, source.path)
    || containsPath(target.path, state.path)
    || containsPath(state.path, target.path)
  ) {
    throw new Error('Source, target and run state must use distinct non-overlapping roots');
  }
  const readMode = preservesPosixMode() ? constants.R_OK | constants.X_OK : constants.R_OK;
  const writeMode = preservesPosixMode() ? constants.W_OK | constants.X_OK : constants.W_OK;
  await access(source.path, readMode);
  for (const dir of [target.existing, state.existing]) {
    await access(dir, writeMode);
    if (!(await statfs(dir)).bavail) throw new Error(`No disk space at ${dir}`);
  }
  if (isAutoOracle(spec.target.oracle)) {
    const oracleLoc = await location(resolveOracleDir(spec));
    if (
      containsPath(source.path, oracleLoc.path)
      || containsPath(oracleLoc.path, source.path)
      || containsPath(target.path, oracleLoc.path)
      || containsPath(oracleLoc.path, target.path)
    ) {
      throw new Error('Oracle directory must not overlap with source or target directories');
    }
    await access(oracleLoc.existing, writeMode);
  } else if (spec.target.oracle?.assetsPath) {
    const dir = spec.target.oracle.assetsPath;
    if (!(await stat(dir)).isDirectory()) throw new Error(`Missing oracle assets directory: ${dir}`);
    await access(dir, readMode);
  }
  if (spec.agents.runtime === 'replay') {
    const dir = spec.agents.replayDir;
    if (!dir || !(await stat(dir)).isDirectory()) throw new Error('Missing replay directory');
    await access(dir, readMode);
  }
  return { source, target, state };
}

async function gitHealth(target: string, autoInit: boolean, signal: AbortSignal) {
  const options = {
    timeout: 10000,
    signal,
    env: {
      PATH: process.env.PATH,
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: nullDevice(),
      GIT_OPTIONAL_LOCKS: '0',
    },
  };
  const version = (await exec('git', ['--version'], options)).stdout.trim();
  const match = /^git version (\d+)\.(\d+)/.exec(version);
  if (!match || Number(match[1]) < 2 || (match[1] === '2' && Number(match[2]) < 38)) {
    throw new Error(`Git 2.38 or newer is required for git merge-tree --write-tree: ${version}`);
  }
  const directory = join(target, '.git');
  try {
    await lstat(directory);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    if (!autoInit) throw new Error(`No Git repository at ${target} and autoInit is disabled`);
    return { version, initializationRequired: true };
  }
  const format = await exec('git', [`--git-dir=${directory}`, 'rev-parse', '--show-object-format'], options);
  return { version, format: format.stdout.trim(), initializationRequired: false };
}

export function targetTools(spec: Spec): string[] {
  const adapter = language(spec, spec.target.language);
  const commands = resolveCommands(spec);
  const oracleCommand = resolveRuntimeOracle(spec, { allowMissingAuto: true })?.command;
  const raw = [
    commands.build?.workspace,
    commands.build?.unit,
    commands.test?.workspace,
    commands.test?.unit,
    ...(spec.checks.lint !== 'off' ? [commands.lint?.workspace, commands.lint?.unit] : []),
    ...(spec.checks.autoFormat ? [commands.format?.fix] : []),
    commands.format?.check,
    oracleCommand,
  ].filter((cmd): cmd is string => Boolean(cmd));
  const env = adapter.env.localBinDirs.length
    ? {
        ...process.env,
        PATH: [
          ...adapter.env.localBinDirs.map(dir => join(spec.target.path, dir)),
          process.env.PATH ?? '',
        ].join(delimiter),
      }
    : process.env;
  const executables = new Set<string>();
  for (const command of raw) {
    const name = /^([a-zA-Z0-9_+.-]+)(?:\s|$)/.exec(command.trim())?.[1];
    if (!name || isShellBuiltin(name) || executables.has(name)) continue;
    if (!resolveExecutable(name, env)) {
      throw new Error(`Missing target tool executable: ${name}`);
    }
    executables.add(name);
  }
  return [...executables];
}

async function probeRuntime(spec: Spec, sandbox: Sandbox, cwd: string, signal: AbortSignal) {
  const { runtime, cliCommand } = spec.agents;
  if (runtime === 'replay') return { runtime };
  const command = cliCommand ?? defaultCliForRuntime(runtime);
  const resolved = resolveExecutable(command);
  if (!resolved) {
    throw new Error(`Missing agent runtime executable for ${runtime}: ${command}`);
  }
  const readableRoots = [dirname(resolve(resolved))];
  const result = await sandbox.exec({
    command: resolved,
    args: ['--version'],
    cwd,
    network: { mode: 'none' },
    writableRoots: [],
    readableRoots,
    timeout: { totalMs: 10000 },
    signal,
  });
  signal.throwIfAborted();
  if (result.exitCode !== 0 || result.timedOut) {
    throw new Error(`Cannot probe agent runtime ${runtime} (${command})`);
  }
  return { runtime, version: `${result.stdout}\n${result.stderr}`.trim().split('\n')[0] };
}

export async function preflight(spec: Spec, skipIndex: boolean, signal: AbortSignal) {
  signal.throwIfAborted();
  checkCapabilities(spec);
  const { target, state } = await checkPaths(spec);
  const git = await gitHealth(target.path, spec.target.git.autoInit, signal);
  const source = await probeSource(spec, skipIndex);
  const commands = targetTools(spec);
  const scratch = join(state.existing, `.raa-probe-${randomUUID()}`);
  await mkdir(scratch, { mode: 0o700 });
  try {
    const sandbox = new Sandbox({ scratchBaseDir: scratch });
    const confinement = await sandbox.verify();
    if (!confinement.confined || !confinement.ok) throw new Error('OS confinement is required');
    const agent = await probeRuntime(spec, sandbox, scratch, signal);
    signal.throwIfAborted();
    return {
      ok: true,
      node: process.version,
      git,
      commands,
      confinement,
      agent,
      files: source.files.length,
      indexers: source.indexers,
      settings: explain(spec),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
