import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, realpath, rm, stat, statfs } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { SandboxService } from '@cadre-dev/framework/runtime';
import { probeSource } from './knowledge/index.ts';
import { checkCapabilities, language } from './languages/index.ts';
import { containsPath, nullDevice, preservesPosixMode, resolveExecutable } from './platform.ts';
import { bindVerificationEnvironment, explain, type Spec } from './spec.ts';

const exec = promisify(execFile);

async function location(input: string) {
  const parts: string[] = [];
  let root = resolve(input);
  for (;;) {
    try {
      await lstat(root);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || root === dirname(root)) throw error;
      parts.unshift(basename(root));
      root = dirname(root);
    }
  }
  if (!(await stat(root)).isDirectory()) throw new Error(`Not a directory: ${root}`);
  const existing = await realpath(root);
  return { existing, path: join(existing, ...parts) };
}

function contains(parent: string, child: string) {
  return containsPath(parent, child);
}

export async function checkPaths(spec: Spec) {
  const [source, target, state] = await Promise.all([
    location(spec.source.path), location(spec.target.outputPath), location(spec.pipeline.stateDir),
  ]);
  if (source.path !== source.existing) throw new Error(`Missing source directory: ${source.path}`);
  if (contains(target.path, source.path) || contains(state.path, source.path) ||
      contains(target.path, state.path) || contains(state.path, target.path)) {
    throw new Error('Source, target and run state must use distinct non-overlapping output roots');
  }
  const readMode = preservesPosixMode() ? constants.R_OK | constants.X_OK : constants.R_OK;
  const writeMode = preservesPosixMode() ? constants.W_OK | constants.X_OK : constants.W_OK;
  await access(source.path, readMode);
  for (const dir of [target.existing, state.existing]) {
    await access(dir, writeMode);
    if (!(await statfs(dir)).bavail) throw new Error(`No disk space at ${dir}`);
  }
  if (spec.agents.runtime === 'replay') {
    const dir = spec.agents.replayDir;
    if (!dir || !(await stat(dir)).isDirectory()) throw new Error('Missing replay directory');
    await access(dir, readMode);
  }
  return { source, target, state };
}

async function gitHealth(target: string, autoInit: boolean, signal: AbortSignal) {
  const options = { timeout: 10000, signal, env: { PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: nullDevice(), GIT_OPTIONAL_LOCKS: '0' } };
  const version = (await exec('git', ['--version'], options)).stdout.trim();
  const match = /^git version (\d+)\.(\d+)/.exec(version);
  if (!match || Number(match[1]) < 2 || (match[1] === '2' && Number(match[2]) < 36)) {
    throw new Error(`Git 2.36 or newer is required: ${version}`);
  }
  const directory = join(target, '.git');
  try {
    await lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (!autoInit) throw new Error(`No Git repository at ${target} and autoInit is disabled`);
    return { version, initializationRequired: true };
  }
  const format = await exec('git', [`--git-dir=${directory}`, 'rev-parse', '--show-object-format'], options);
  return { version, format: format.stdout.trim(), initializationRequired: false };
}

async function tools(spec: Spec) {
  const commands = { ...language(spec, spec.target.language).commands, ...spec.target.commands };
  const executables = new Set<string>();
  for (const [key, command] of Object.entries(commands)) {
    if (!command || key.endsWith('Runner')) continue;
    const name = /^([a-zA-Z0-9_+.-]+)(?:\s|$)/.exec(command.trim())?.[1];
    if (!name || executables.has(name)) continue;
    const found = resolveExecutable(name);
    if (!found) throw new Error(`Missing target ${key} tool: ${name}; install it or configure target.commands.${key}`);
    executables.add(name);
  }
  return [...executables];
}

async function backend(spec: Spec, sandbox: SandboxService, cwd: string, signal: AbortSignal) {
  const { runtime, cliCommand, tiers, byRole } = spec.agents;
  if (runtime === 'replay') return { runtime };
  const command = cliCommand ?? (runtime === 'copilot' ? 'copilot' : runtime === 'deepseek' ? 'dsh'
    : runtime === 'antigravity' ? 'agy' : 'claude');
  const resolved = resolveExecutable(command);
  const readableRoots = [dirname(resolve(resolved ?? command))];
  const request = async (args: string[]) => {
    const result = await sandbox.exec({ command: resolved ?? command, args, cwd, profile: 'offline-verify',
      writableRoots: [], readableRoots, timeoutMs: 10000, signal });
    signal.throwIfAborted();
    if (result.exitCode !== 0 || result.timedOut) {
      throw new Error(`Cannot probe ${runtime}; check ${command} ${args.join(' ')}`);
    }
    return `${result.stdout}\n${result.stderr}`.trim();
  };
  const deepseek = runtime === 'deepseek';
  const help = await request(deepseek ? ['--profile', spec.agents.deepseek.profile ?? 'headless', '--help'] : ['--help']);
  const flags = deepseek
    ? ['--json', '--permission-mode', '--approval-policy', '--add-dir']
    : runtime === 'antigravity'
      ? ['--print', '--output-format', '--add-dir', '--model', '--dangerously-skip-permissions', '--no-server']
      : ['--output-format', '--add-dir', '--model', ...(runtime === 'copilot'
        ? ['--allow-tool', '--available-tools', '--excluded-tools', '--no-ask-user']
        : ['--append-system-prompt', '--strict-mcp-config', '--tools'])];
  if (!deepseek && [...Object.values(tiers), ...Object.values(byRole)].some(route => route?.effort)) {
    flags.push(runtime === 'copilot' ? '--reasoning-effort' : '--effort');
  }
  const missing = flags.filter(flag => !help.includes(flag));
  if (missing.length) throw new Error(`Upgrade ${runtime}; missing CLI capabilities: ${missing.join(', ')}`);
  return { runtime, version: (await request(['--version'])).split('\n')[0] };
}

interface ConfinementReport {
  ok: boolean;
  confined: boolean;
  platform: NodeJS.Platform;
  mechanism: string;
  reason?: string;
}

export async function preflight(spec: Spec, skipIndex: boolean, signal: AbortSignal) {
  signal.throwIfAborted();
  checkCapabilities(spec);
  const { target, state } = await checkPaths(spec);
  const git = await gitHealth(target.path, spec.target.git.autoInit, signal);
  const source = await probeSource(spec, skipIndex);
  const commands = await tools(spec);
  await bindVerificationEnvironment(spec, signal);
  const scratch = join(state.existing, `.aamf-probe-${randomUUID()}`);
  await mkdir(scratch, { mode: 0o700 });
  try {
    const sandbox = new SandboxService({ scratchBaseDir: scratch });
    const { ok, confined, platform, mechanism, reason } = await sandbox.verifyConfinement();
    if (!confined || !ok) throw new Error('OS confinement is required');
    const confinement: ConfinementReport = { ok, confined, platform, mechanism, reason };
    const provider = await backend(spec, sandbox, scratch, signal);
    signal.throwIfAborted();
    const checks = ['paths', 'git', 'source', 'toolchain', 'confinement', 'backend'].map(name => ({ name, ok: true }));
    return { version: 1, ok: true, checks, node: process.version, git, commands, confinement, provider,
      files: source.files.length, indexers: source.indexers, indexerProbeSkipped: skipIndex, settings: explain(spec) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
