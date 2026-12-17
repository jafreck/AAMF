import { lstat, mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type {
  AgentBackendAdapter, BackendCommandRequest, BackendParsedOutput,
} from '../../src/agents/index.js';
import type { RoleOutputMap } from '../../src/agents/role-schemas.js';
import type { AgentRole, SandboxExecRequest, SandboxExecResult, SandboxExecutor } from '../../src/spec/index.js';

const agentCommand = 'aamf-scripted-agent';
const defaultUsage = { inputTokens: 10, cachedTokens: 2, outputTokens: 5 };
const visibleEnvironment = new Set(['AAMF_ORACLE_DIR', 'AAMF_SOURCE_PATH', 'AAMF_TARGET_PATH', 'AAMF_UNIT_ID', 'AAMF_UNIT_PACKAGE', 'AAMF_UNIT_PATH']);

function traceEnvironment(env: Readonly<Record<string, string | undefined>> | undefined) {
  return env && Object.fromEntries(Object.entries(env).map(([name, value]) => [
    name, visibleEnvironment.has(name) || value === undefined ? value : '[redacted]',
  ]));
}

export class ScenarioTrace {
  private readonly entries: { readonly kind: string; readonly detail: unknown }[] = [];

  record(kind: string, detail: unknown): void {
    this.entries.push({ kind, detail: structuredClone(detail) });
  }

  get events() {
    return structuredClone(this.entries);
  }
}

export function barrier() {
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    reached: arrived.promise,
    release: () => released.resolve(),
    async pause(signal?: AbortSignal): Promise<void> {
      arrived.resolve();
      signal?.throwIfAborted();
      const aborted = Promise.withResolvers<never>();
      const onAbort = () => aborted.reject(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        await Promise.race([released.promise, aborted.promise]);
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    },
  };
}

export class ScenarioClock {
  private time = Date.UTC(2026, 0, 1);
  private readonly pending = new Set<{ until: number; wake: () => void }>();
  private nextSleep = Promise.withResolvers<void>();
  readonly now = () => this.time;
  readonly sleep = async (ms: number, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (ms <= 0) return;
    const wait = Promise.withResolvers<void>();
    const entry = { until: this.time + ms, wake: () => wait.resolve() };
    const abort = () => wait.reject(signal?.reason);
    this.pending.add(entry);
    this.nextSleep.resolve();
    this.nextSleep = Promise.withResolvers<void>();
    signal?.addEventListener('abort', abort, { once: true });
    try { await wait.promise; } finally {
      this.pending.delete(entry);
      signal?.removeEventListener('abort', abort);
    }
  };

  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError('Clock must move forward by a finite duration');
    this.time += ms;
    for (const wait of this.pending) {
      if (wait.until <= this.time) wait.wake();
    }
  }

  get waiting(): number { return this.pending.size; }
  whenSleeping(): Promise<void> { return this.waiting ? Promise.resolve() : this.nextSleep.promise; }
}

export type AgentSelector = Partial<Pick<BackendCommandRequest, 'taskId' | 'unitId' | 'attempt'>>
  & Partial<NonNullable<BackendCommandRequest['dispatch']>>;

export type WorkspaceEdit =
  | { readonly path: string; readonly content: string }
  | { readonly path: string; readonly remove: true };

export interface AgentCall {
  readonly request: BackendCommandRequest;
  readonly exec: SandboxExecRequest;
  readonly token: string;
  edit(edit: WorkspaceEdit): Promise<void>;
}

type ReplyOptions = {
  readonly edits?: readonly WorkspaceEdit[];
  readonly usage?: BackendParsedOutput['usage'];
  readonly usageStatus?: BackendParsedOutput['usageStatus'];
  readonly failureKind?: BackendParsedOutput['failureKind'];
  readonly retryAfterMs?: number;
  readonly result?: Partial<Pick<SandboxExecResult, 'exitCode' | 'stderr' | 'durationMs' | 'timedOut' | 'timeoutAxis' | 'cancelled'>>;
  readonly chunks?: readonly string[];
};

type ScriptedReply<R extends AgentRole> = ReplyOptions & (
  | { readonly output: RoleOutputMap[R]; readonly raw?: never }
  | { readonly raw: string; readonly output?: never }
);

interface AgentRule {
  readonly role: AgentRole;
  readonly selector: AgentSelector;
  readonly reply: (call: AgentCall) => Promise<ScriptedReply<AgentRole>>;
  remaining: number;
}

interface CommandRule {
  readonly name: string;
  readonly match: (request: SandboxExecRequest) => boolean;
  readonly run: (request: SandboxExecRequest) => SandboxExecResult | Promise<SandboxExecResult>;
  remaining?: number;
}

export function processResult(stdout: string, exitCode = 0, stderr = ''): SandboxExecResult {
  return { stdout, exitCode, stderr, durationMs: 1, timedOut: false };
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

async function findSymlink(root: string, target: string): Promise<string | undefined> {
  let path = target;
  while (path !== root) {
    try {
      if ((await lstat(path)).isSymbolicLink()) return path;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    path = dirname(path);
  }
}

export class ScriptedMigrationIO {
  private readonly agents: AgentRule[] = [];
  private readonly commands: CommandRule[] = [];
  private readonly dispatches = new Map<string, BackendCommandRequest>();
  private readonly outputs = new Map<string, BackendParsedOutput>();
  private readonly violations: Error[] = [];
  private sequence = 0;
  private readonly calls: BackendCommandRequest[] = [];
  get agentCalls(): readonly BackendCommandRequest[] { return structuredClone(this.calls); }

  constructor(readonly trace: ScenarioTrace = new ScenarioTrace()) {}

  agent<R extends AgentRole>(
    role: R,
    selector: AgentSelector,
    respond: (call: AgentCall) => ScriptedReply<R> | Promise<ScriptedReply<R>>,
    count = 1,
  ): void {
    if (!Number.isInteger(count) || count < 1) throw new RangeError('Agent rule count must be a positive integer');
    this.agents.push({ role, selector, remaining: count, reply: async call => respond(call) });
  }

  command(
    name: string, match: CommandRule['match'], run: CommandRule['run'], count?: number,
  ): void {
    if (count !== undefined && (!Number.isInteger(count) || count < 1)) throw new RangeError('Command rule count must be a positive integer');
    this.commands.push({ name, match, run, remaining: count });
  }

  readonly backend: AgentBackendAdapter = {
    name: 'claude-code',
    buildCommand: request => {
      const token = `dispatch-${++this.sequence}`;
      this.dispatches.set(token, structuredClone(request));
      return { command: agentCommand, args: [token], env: request.extraEnv ?? {}, stdin: request.prompt.combinedPrompt };
    },
    parseOutput: (token) => {
      const result = this.outputs.get(token);
      if (!result) return this.violation(`Missing scripted agent response for ${token}`);
      this.outputs.delete(token);
      return result;
    },
  };

  readonly sandbox: SandboxExecutor = {
    confined: true,
    exec: async request => {
      const { signal: _signal, onOutputChunk: _onOutputChunk, ...details } = request;
      this.trace.record('process.request', { ...details, env: traceEnvironment(details.env) });
      try {
        const result = request.command === agentCommand ? await this.runAgent(request) : await this.runCommand(request);
        this.trace.record('process.result', { command: request.command, args: request.args, ...result });
        return result;
      } catch (error) {
        this.trace.record('process.error', { command: request.command, args: request.args, error: String(error) });
        throw error;
      }
    },
  };

  assertComplete(): void {
    const unused = [
      ...this.agents.filter(rule => rule.remaining !== 0).map(rule => `${rule.role} ${JSON.stringify(rule.selector)} (${rule.remaining})`),
      ...this.commands.filter(rule => rule.remaining !== undefined && rule.remaining !== 0).map(rule => `${rule.name} (${rule.remaining})`),
    ];
    const errors = [...this.violations, ...unused.map(rule => new Error(`Unconsumed response: ${rule}`))];
    if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('\n'));
  }

  private violation(message: string): never {
    const error = new Error(message);
    this.violations.push(error);
    throw error;
  }

  private async runCommand(request: SandboxExecRequest): Promise<SandboxExecResult> {
    if (request.profile !== 'offline-verify') return this.violation(`Unexpected execution profile: ${request.profile}`);
    const matches = this.commands.filter(rule => rule.remaining !== 0 && rule.match(request));
    const [rule] = matches;
    if (!rule || matches.length !== 1) return this.violation(`${matches.length} command responses for ${request.command} in ${request.cwd}`);
    if (rule.remaining !== undefined) rule.remaining--;
    return rule.run(request);
  }

  private async runAgent(exec: SandboxExecRequest): Promise<SandboxExecResult> {
    const token = exec.args?.[0] ?? '';
    const request = this.dispatches.get(token);
    if (!request || exec.profile !== 'online-agent') return this.violation(`Unexpected agent dispatch: ${token}`);
    this.dispatches.delete(token);
    const recorded = { ...request, extraEnv: traceEnvironment(request.extraEnv) };
    this.calls.push(recorded);
    this.trace.record('agent.request', { token, request: recorded });
    const key = { taskId: request.taskId, unitId: request.unitId, attempt: request.attempt, ...request.dispatch };
    const matches = this.agents.filter(rule => rule.remaining > 0 && rule.role === request.role
      && Object.entries(rule.selector).every(([field, value]) => Object.entries(key).some(([k, v]) => k === field && v === value)));
    const [rule] = matches;
    if (!rule || matches.length !== 1) return this.violation(`${matches.length} responses for ${request.role} ${JSON.stringify(key)}`);
    rule.remaining--;
    const edit = async (item: WorkspaceEdit) => this.applyEdit(token, exec, item);
    const reply = await rule.reply({ request, exec, token, edit });
    for (const item of reply.edits ?? []) await edit(item);
    const text = reply.raw ?? `\`\`\`aamf-json\n${JSON.stringify(reply.output)}\n\`\`\``;
    const result = { ...processResult(token), ...reply.result };
    for (const chunk of reply.chunks ?? [text]) exec.onOutputChunk?.(chunk, 'stdout');
    if (result.stderr) exec.onOutputChunk?.(result.stderr, 'stderr');
    this.trace.record('agent.response', { token, text, reply });
    this.outputs.set(token, {
      success: result.exitCode === 0 && reply.failureKind === undefined,
      textContent: text,
      usage: reply.usage ?? defaultUsage,
      usageStatus: reply.usageStatus ?? 'complete',
      failureKind: reply.failureKind,
      retryAfterMs: reply.retryAfterMs,
      error: result.stderr || undefined,
    });
    return result;
  }

  private async applyEdit(token: string, exec: SandboxExecRequest, item: WorkspaceEdit): Promise<void> {
    exec.signal?.throwIfAborted();
    const root = resolve(exec.cwd);
    const target = resolve(root, item.path);
    if (target === root || isAbsolute(item.path) || !isWithin(root, target)
      || relative(root, target).toLowerCase().split(sep).includes('.git')
      || !exec.writableRoots?.some(writable => isWithin(resolve(writable), target))) {
      return this.violation(`Scripted agent ${token} was not granted write access to ${target}`);
    }
    const symlink = await findSymlink(root, target);
    if (symlink) return this.violation(`Scripted edit crosses a symlink: ${symlink}`);
    if ('remove' in item) await unlink(target);
    else {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, item.content);
    }
    this.trace.record('agent.edit', { token, cwd: root, item });
  }
}
