/**
 * Deterministic Record / Replay agent launcher backend.
 *
 * Wraps any {@link RuntimeAgentLauncher} to record every agent invocation's
 * result and exact filesystem diffs (target + artifacts) into a JSONL
 * transcript, and replays recorded transcripts into fresh directories with
 * zero LLM calls and zero network access.
 *
 * @module core/replay-backend
 */

import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import type { AgentInvocation, AgentName, AgentResult } from '../agents/types.js';
import type { RuntimeAgentLauncher } from './runtime.js';

export interface RecordedFileChange {
  path: string;
  action: 'write' | 'delete';
  content?: string;
}

export interface RecordedInvocationEntry {
  index: number;
  agent: AgentName;
  phase: number;
  workItemId: string;
  result: AgentResult;
  targetChanges: RecordedFileChange[];
  artifactChanges: RecordedFileChange[];
}

export interface ReplayBackendOptions {
  transcriptPath: string;
  targetRoot: string;
  artifactsRoot: string;
}

const TARGET_EXCLUDED_DIRS = new Set(['.git', 'node_modules', 'dist', 'target', '.aamf']);
const ARTIFACT_EXCLUDED_DIRS = new Set(['contexts', 'logs', 'state', 'metrics', 'reports']);

function isExcludedArtifactFile(name: string): boolean {
  return name.endsWith('.db') || name.endsWith('.db-wal') || name.endsWith('.db-shm');
}

function toPosix(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

async function snapshotDirectory(
  rootDir: string,
  excludedDirs: ReadonlySet<string>,
  excludeDbFiles: boolean,
): Promise<Map<string, string>> {
  const files = new Map<string, string>();

  async function walk(currentDir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }

    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (excludedDirs.has(entry.name)) continue;
        await walk(fullPath);
      } else if (entry.isFile()) {
        if (excludeDbFiles && isExcludedArtifactFile(entry.name)) continue;
        const relPath = toPosix(relative(rootDir, fullPath));
        files.set(relPath, await readFile(fullPath, 'utf-8'));
      }
    }
  }

  await walk(rootDir);
  return files;
}

function computeFileChanges(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): RecordedFileChange[] {
  const changes: RecordedFileChange[] = [];

  for (const [path, content] of after.entries()) {
    const prev = before.get(path);
    if (prev === undefined || prev !== content) {
      changes.push({ path, action: 'write', content });
    }
  }

  for (const path of before.keys()) {
    if (!after.has(path)) {
      changes.push({ path, action: 'delete' });
    }
  }

  changes.sort((a, b) => a.path.localeCompare(b.path));
  return changes;
}

async function applyFileChanges(rootDir: string, changes: readonly RecordedFileChange[]): Promise<string[]> {
  const writtenPaths: string[] = [];
  for (const change of changes) {
    const absPath = join(rootDir, change.path);
    if (change.action === 'write') {
      await mkdir(dirname(absPath), { recursive: true });
      await writeFile(absPath, change.content ?? '', 'utf-8');
      writtenPaths.push(absPath);
    } else {
      await rm(absPath, { force: true });
    }
  }
  return writtenPaths;
}

function formatInvocationKey(agent: AgentName, phase: number, workItemId: string): string {
  return `(${agent}, phase=${phase}, workItemId="${workItemId}")`;
}

/**
 * Wraps an inner {@link RuntimeAgentLauncher}, recording each invocation's
 * result and exact filesystem changes to a JSONL transcript.
 */
export class RecordingAgentLauncher implements RuntimeAgentLauncher {
  private nextIndex = 0;
  private serializeTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly inner: RuntimeAgentLauncher,
    private readonly options: ReplayBackendOptions,
  ) {}

  async init(): Promise<void> {
    await this.inner.init();
    this.nextIndex = 0;
    await mkdir(dirname(this.options.transcriptPath), { recursive: true });
    await writeFile(this.options.transcriptPath, '', 'utf-8');
  }

  getResolvedPath(): string | undefined {
    return this.inner.getResolvedPath();
  }

  async launchAgent(invocation: AgentInvocation, signal?: AbortSignal): Promise<AgentResult> {
    // Serialize snapshot → launch → diff → append so parallel invocations never cross-contaminate diffs.
    let release!: () => void;
    const prev = this.serializeTail;
    this.serializeTail = new Promise<void>(resolve => {
      release = resolve;
    });
    await prev;

    try {
      const effectiveTargetRoot = invocation.extensions?.workingDirectory ?? this.options.targetRoot;
      const targetBefore = await snapshotDirectory(effectiveTargetRoot, TARGET_EXCLUDED_DIRS, false);
      const artifactsBefore = await snapshotDirectory(this.options.artifactsRoot, ARTIFACT_EXCLUDED_DIRS, true);

      const result = await this.inner.launchAgent(invocation, signal);

      const targetAfter = await snapshotDirectory(effectiveTargetRoot, TARGET_EXCLUDED_DIRS, false);
      const artifactsAfter = await snapshotDirectory(this.options.artifactsRoot, ARTIFACT_EXCLUDED_DIRS, true);

      const entry: RecordedInvocationEntry = {
        index: this.nextIndex++,
        agent: invocation.agent,
        phase: invocation.phase,
        workItemId: invocation.workItemId,
        result,
        targetChanges: computeFileChanges(targetBefore, targetAfter),
        artifactChanges: computeFileChanges(artifactsBefore, artifactsAfter),
      };

      await appendFile(this.options.transcriptPath, `${JSON.stringify(entry)}\n`, 'utf-8');
      return result;
    } finally {
      release();
    }
  }
}

/**
 * Replays a JSONL transcript produced by {@link RecordingAgentLauncher} into
 * target and artifacts directories without invoking any underlying agent.
 */
export class ReplayingAgentLauncher implements RuntimeAgentLauncher {
  private entries: RecordedInvocationEntry[] = [];
  private consumed: boolean[] = [];
  private _replayedCount = 0;

  constructor(private readonly options: ReplayBackendOptions) {}

  get replayedCount(): number {
    return this._replayedCount;
  }

  async init(): Promise<void> {
    const raw = await readFile(this.options.transcriptPath, 'utf-8');
    const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);
    this.entries = lines.map((line, i) => {
      try {
        return JSON.parse(line) as RecordedInvocationEntry;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Invalid JSONL transcript at line ${i + 1}: ${message}`);
      }
    });
    this.consumed = this.entries.map(() => false);
    this._replayedCount = 0;
  }

  getResolvedPath(): string | undefined {
    return undefined;
  }

  async launchAgent(invocation: AgentInvocation): Promise<AgentResult> {
    const matchIndex = this.entries.findIndex(
      (entry, i) =>
        !this.consumed[i] &&
        entry.agent === invocation.agent &&
        entry.phase === invocation.phase &&
        entry.workItemId === invocation.workItemId,
    );

    if (matchIndex === -1) {
      const nextUnconsumedIndex = this.consumed.findIndex(used => !used);
      const actualKey = formatInvocationKey(invocation.agent, invocation.phase, invocation.workItemId);
      if (nextUnconsumedIndex === -1) {
        throw new Error(`Replay transcript exhausted: unexpected invocation ${actualKey}`);
      }
      const expected = this.entries[nextUnconsumedIndex]!;
      const expectedKey = formatInvocationKey(expected.agent, expected.phase, expected.workItemId);
      throw new Error(
        `Replay transcript mismatch at index ${expected.index}: expected ${expectedKey}, got ${actualKey}`,
      );
    }

    this.consumed[matchIndex] = true;
    this._replayedCount++;
    const entry = this.entries[matchIndex]!;

    const effectiveTargetRoot = invocation.extensions?.workingDirectory ?? this.options.targetRoot;
    const writtenTarget = await applyFileChanges(effectiveTargetRoot, entry.targetChanges);
    const writtenArtifacts = await applyFileChanges(this.options.artifactsRoot, entry.artifactChanges);
    const writtenAll = [...writtenTarget, ...writtenArtifacts];

    return {
      ...entry.result,
      invocationId: invocation.invocationId ?? entry.result.invocationId,
      outputPath: invocation.outputPath,
      extensions: {
        ...entry.result.extensions,
        ...(writtenAll.length > 0 ? { outputFiles: writtenAll } : {}),
      },
    };
  }

  assertAllConsumed(): void {
    const remaining = this.entries.filter((_, i) => !this.consumed[i]);
    if (remaining.length > 0) {
      const summary = remaining
        .map(entry => `#${entry.index} ${formatInvocationKey(entry.agent, entry.phase, entry.workItemId)}`)
        .join(', ');
      throw new Error(`Replay transcript has ${remaining.length} unconsumed entr${remaining.length === 1 ? 'y' : 'ies'}: ${summary}`);
    }
  }
}
