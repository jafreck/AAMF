import { spawnSync } from 'node:child_process';
import { SetupError } from '../client/session.ts';
import { delay } from './assert.ts';

export interface ContainerRuntimeSpec {
  readonly id: string;
  readonly command: string;
  readonly prefixArgs: readonly string[];
  readonly probeArgs: readonly string[];
}

export interface SpawnRunnerResult {
  readonly error?: Error | undefined;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type SpawnRunner = (
  command: string,
  args: readonly string[],
  options: { encoding: 'utf8'; timeout: number },
) => SpawnRunnerResult;

export interface RunRuntimeOptions {
  timeout?: number;
  maxBuffer?: number;
}

interface ColimaProfile {
  name?: string;
  status?: string;
  runtime?: string;
}

const RUNTIME_CANDIDATES: readonly ContainerRuntimeSpec[] = [
  { id: 'docker', command: 'docker', prefixArgs: [], probeArgs: ['info'] },
  { id: 'podman', command: 'podman', prefixArgs: [], probeArgs: ['info'] },
  { id: 'nerdctl', command: 'nerdctl', prefixArgs: [], probeArgs: ['info'] },
  { id: 'colima', command: 'colima', prefixArgs: ['nerdctl', '--'], probeArgs: ['info'] },
];

export function runtimeSpecForId(id: string): ContainerRuntimeSpec {
  const spec = RUNTIME_CANDIDATES.find(candidate => candidate.id === id);
  if (!spec) {
    throw new SetupError(
      `Unsupported container runtime: ${id}. Expected one of: ${RUNTIME_CANDIDATES.map(c => c.id).join(', ')}`,
    );
  }
  return spec;
}

function parseColimaProfile(line: string): ColimaProfile | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return {
      name: 'name' in parsed && typeof parsed.name === 'string' ? parsed.name : undefined,
      status: 'status' in parsed && typeof parsed.status === 'string' ? parsed.status : undefined,
      runtime: 'runtime' in parsed && typeof parsed.runtime === 'string' ? parsed.runtime : undefined,
    };
  } catch {
    return null;
  }
}

export function discoverColimaRuntime(runner: SpawnRunner = spawnSync): ContainerRuntimeSpec {
  const explicitProfile = process.env.COLIMA_PROFILE;
  if (explicitProfile) {
    return {
      id: 'colima',
      command: 'colima',
      prefixArgs: ['--profile', explicitProfile, 'nerdctl', '--'],
      probeArgs: ['info'],
    };
  }
  const listed = runner('colima', ['list', '--json'], { encoding: 'utf8', timeout: 10000 });
  if (!listed.error && listed.status === 0 && listed.stdout) {
    const profiles = listed.stdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .map(parseColimaProfile)
      .filter((profile): profile is ColimaProfile => profile !== null);
    const runningContainerd = profiles.find(p => p.status === 'Running' && p.runtime === 'containerd');
    if (runningContainerd?.name) {
      return {
        id: 'colima',
        command: 'colima',
        prefixArgs: ['--profile', runningContainerd.name, 'nerdctl', '--'],
        probeArgs: ['info'],
      };
    }
    const runningDocker = profiles.find(p => p.status === 'Running' && p.runtime === 'docker');
    if (runningDocker?.name) {
      return {
        id: 'colima',
        command: 'colima',
        prefixArgs: ['--profile', runningDocker.name, 'ssh', '--', 'docker'],
        probeArgs: ['info'],
      };
    }
  }
  return runtimeSpecForId('colima');
}

export function detectContainerRuntime(
  preferred: string | undefined,
  runner: SpawnRunner = spawnSync,
  hintSuffix = 'or pass `--hdfs-uri hdfs://127.0.0.1:<port>` to target an existing HDFS NameNode.',
): ContainerRuntimeSpec {
  const rawCandidates = preferred ? [runtimeSpecForId(preferred)] : RUNTIME_CANDIDATES;
  const candidates = rawCandidates.map(candidate =>
    candidate.id === 'colima' ? discoverColimaRuntime(runner) : candidate,
  );
  const diagnostics: string[] = [];
  for (const candidate of candidates) {
    const res = runner(candidate.command, [...candidate.prefixArgs, ...candidate.probeArgs], {
      encoding: 'utf8',
      timeout: 15000,
    });
    if (!res.error && res.status === 0) return candidate;
    const detail = res.error ? res.error.message : (res.stderr || res.stdout || `exit ${res.status}`).trim();
    diagnostics.push(`${candidate.id}: ${detail}`);
  }
  throw new SetupError(
    [
      'No working OCI container runtime found for container qualification.',
      'Start a runtime without Docker Desktop (e.g. `colima start --runtime containerd` or `podman machine start`),',
      hintSuffix,
      `Checked: ${diagnostics.join(' | ')}`,
    ].join('\n'),
  );
}

export function runRuntime(runtime: ContainerRuntimeSpec, args: readonly string[], options: RunRuntimeOptions = {}) {
  return spawnSync(runtime.command, [...runtime.prefixArgs, ...args], {
    timeout: options.timeout ?? 60000,
    encoding: 'utf8',
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
  });
}

export function runRuntimeBuffer(runtime: ContainerRuntimeSpec, args: readonly string[], options: RunRuntimeOptions = {}) {
  return spawnSync(runtime.command, [...runtime.prefixArgs, ...args], {
    timeout: options.timeout ?? 60000,
    encoding: 'buffer',
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
  });
}

export function removeContainer(runtime: ContainerRuntimeSpec, containerName: string): void {
  try {
    runRuntime(runtime, ['rm', '-f', containerName], { timeout: 15000 });
  } catch {
    void 0;
  }
}

export function readContainerLogs(runtime: ContainerRuntimeSpec, containerName: string): string {
  const logs = runRuntime(runtime, ['logs', containerName], { timeout: 10000 });
  return `${logs.stdout}\n${logs.stderr}`.trim();
}

export function startDetachedContainer(
  runtime: ContainerRuntimeSpec,
  spec: { command: string; runArgs: readonly string[]; image: string },
  label: string,
  timeoutMs = 120000,
): void {
  const started = spawnSync(spec.command, spec.runArgs, { encoding: 'utf8', timeout: timeoutMs });
  if (started.error || started.status !== 0) {
    const detail = started.error ? started.error.message : (started.stderr || started.stdout).trim();
    throw new SetupError(`Failed to start ${label} container (${runtime.id}, image=${spec.image}): ${detail}`);
  }
}

export async function waitForContainerCondition<T>(options: {
  runtime: ContainerRuntimeSpec;
  containerName: string;
  label: string;
  timeoutMs: number;
  intervalMs: number;
  description: string;
  signal?: AbortSignal;
  probe: () => Promise<T | null> | T | null;
}): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  while (Date.now() < deadline) {
    options.signal?.throwIfAborted();
    const inspect = runRuntime(options.runtime, ['inspect', '-f', '{{.State.Running}}', options.containerName], {
      timeout: 10000,
    });
    if (inspect.status !== 0 || inspect.stdout.trim() !== 'true') {
      throw new SetupError(
        `${options.label} container ${options.containerName} exited during startup:\n${readContainerLogs(options.runtime, options.containerName)}`,
      );
    }
    const result = await options.probe();
    if (result !== null) return result;
    options.signal?.throwIfAborted();
    await delay(options.intervalMs);
  }
  throw new SetupError(
    `${options.label} container ${options.containerName} did not satisfy ${options.description} within ${options.timeoutMs}ms:\n${readContainerLogs(options.runtime, options.containerName)}`,
  );
}
