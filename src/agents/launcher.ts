/**
 * AAMF Agent Launcher.
 *
 * Routes every physical attempt through Cadre's AgentLauncher and the
 * host-owned SandboxExecutor (`profile: 'online-agent'`), separating transport /
 * rate-limit retries (via Cadre's `RateLimitGate`) from caller-owned semantic
 * retries, computing estimated USD cost from metered tokens, and emitting
 * `InvocationRecord` accounting events.
 *
 * @module agents/launcher
 */

import { createHash, randomUUID } from 'node:crypto';
import { relative } from 'node:path';
import pLimit from 'p-limit';
import {
  AgentLauncher as CadreAgentLauncher,
  AgentLogStreamWriter,
  RateLimitGate,
  RetryExecutor,
  withCopilotUsageReceipt,
  type AgentBackend,
  type CopilotUsageReceipt,
  type LoggerLike,
} from '@cadre-dev/framework/runtime';
import {
  InvocationRecordSchema,
  type AgentRole,
  type InvocationRecord,
  type InvocationStatus,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
  type TaskDifficulty,
} from '../spec/contracts.js';
import type { MigrationSpec } from '../spec/schema.js';
import { createCostEstimatorFromSpec, type CostEstimator } from '../budget/cost-estimator.js';
import { abortableSleep } from '../util/process.js';
import { getRoleDefinition, type PipelineStage } from './roles.js';
import {
  parseRoleOutput,
  RESOLVER_PROFILES,
  type RoleOutputMap,
} from './role-schemas.js';
import { LAYER_SEPARATOR, type AssembledPrompt } from './prompt-assembler.js';
import { resolveAgentModel, type ResolvedModel, type RetryKind } from './model-router.js';
import {
  createBackendAdapter,
  dispatchJob,
  filterAuthorizedMcpServers,
  type AgentBackendAdapter,
  type BackendParsedOutput,
  type McpServerConfig,
} from './backends.js';

export { createCostEstimatorFromSpec };

export type InvocationEvent = InvocationRecord & {
  readonly dispatchedAt: string;
  readonly sessionId?: string;
  readonly spanId?: string;
  readonly attemptId?: string;
  readonly transcriptPath?: string;
};

export interface AgentLauncherOptions {
  readonly spec: MigrationSpec;
  readonly sandbox: SandboxExecutor;
  readonly logger?: LoggerLike;
  readonly rateLimitGate?: RateLimitGate;
  readonly costEstimator?: CostEstimator;
  readonly backend?: AgentBackendAdapter;
  readonly initialTokenUsage?: { totalTokens: number; incompleteInvocations: number };
  /** Synchronously persist the provisional receipt before each physical dispatch. */
  readonly onInvocationStart?: (record: InvocationEvent) => void;
  readonly onInvocation?: (record: InvocationEvent) => void | Promise<void>;
  /** Optional directory where live & historical per-invocation agent output logs are written. */
  readonly agentLogDir?: string;
  readonly stateDir?: string;
  /** Optional active run session identifier persisted into agent metadata files. */
  readonly sessionId?: string;
  /** Maximum transport/rate-limit retries per invocation (never consumes semantic attempts). */
  readonly maxTransportRetries?: number;
  /** Initial local exponential backoff delay (ms) when RateLimitGate does not pause. */
  readonly baseTransportBackoffMs?: number;
  /** Maximum local exponential backoff delay (ms). */
  readonly maxTransportBackoffMs?: number;
  /** Injectable sleep helper for deterministic tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injectable clock for deterministic tests. */
  readonly now?: () => number;
  /** Injectable ID generator for `InvocationRecord.id`. */
  readonly idGenerator?: () => string;
}

export interface LaunchAgentRequest<R extends AgentRole = AgentRole> {
  readonly role: R;
  readonly stage: PipelineStage;
  readonly generation: number;
  readonly scope?: string;
  readonly prompt: AssembledPrompt;
  readonly cwd: string;
  readonly subjectTree?: string;
  /** A writer may only be retried against its original, verified preimage. */
  readonly readWorkspaceTree?: () => Promise<string>;
  /** Explicit writable directories (ignored and forced empty for read-only roles). */
  readonly writableDirs?: readonly string[];
  /** Additional read-only directories accessible inside confinement. */
  readonly readOnlyDirs?: readonly string[];
  readonly taskId?: string;
  readonly unitId?: string;
  readonly sessionId?: string;
  readonly spanId?: string;
  readonly attemptId?: string;
  /** Synthetic lifecycle work may still have a backend work key, but no ledger task. */
  readonly ledgerTaskId?: null;
  readonly difficulty?: TaskDifficulty;
  /** Caller-owned 1-based semantic attempt number (never incremented by transport retries). */
  readonly attempt?: number;
  /** Job-local ordinal for model escalation, independent of the recorded stage round. */
  readonly modelAttempt?: number;
  /** Optional retry classification forwarded to `resolveAgentModel`. */
  readonly retryKind?: RetryKind;
  readonly retryCause?: 'schema' | 'semantic' | 'evidence';
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>;
  readonly timeoutMs?: number;
  readonly inactivityTimeoutMs?: number;
  readonly progressTimeoutMs?: number;
  readonly totalTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
}

export type LaunchFailureKind =
  | 'semantic'
  | 'schema'
  | 'transport'
  | 'safety-refusal'
  | 'malformed-request'
  | 'timeout'
  | 'cancelled'
  | 'cli';

export type LaunchAgentResult<R extends AgentRole = AgentRole> =
  | {
      readonly ok: true;
      readonly role: R;
      readonly output: RoleOutputMap[R];
      readonly rawText: string;
      readonly model: ResolvedModel;
      readonly invocation: InvocationRecord;
      readonly transportRetries: number;
    }
  | {
      readonly ok: false;
      readonly role: R;
      readonly error: string;
      readonly rawText: string;
      readonly model: ResolvedModel;
      readonly invocation: InvocationRecord;
      readonly transportRetries: number;
    } & (
      | { readonly errorKind: 'semantic'; readonly output: RoleOutputMap[R] }
      | { readonly errorKind: Exclude<LaunchFailureKind, 'semantic'>; readonly output?: undefined }
    );

export function usableAuditOutput(result: LaunchAgentResult<'auditor'> | undefined): RoleOutputMap['auditor'] | undefined {
  if (result?.ok) return result.output;
  if (result?.errorKind === 'semantic' && result.output.findings.some(f => f.severity === 'major' || f.severity === 'critical')) {
    return result.output;
  }
  return undefined;
}

function dedupeStrings(values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    if (val && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

function segment(text: string) {
  return { sha256: createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text) };
}

type Dispatch = NonNullable<InvocationRecord['dispatch']>;
type Measurement = NonNullable<InvocationRecord['measurement']>;

export class AgentLauncher {
  private readonly spec: MigrationSpec;
  private readonly sandbox: SandboxExecutor;
  private readonly logger: LoggerLike;
  private readonly rateLimitGate: RateLimitGate;
  private readonly costEstimator: CostEstimator;
  private readonly backend: AgentBackendAdapter;
  private readonly onInvocation: AgentLauncherOptions['onInvocation'];
  private readonly onInvocationStart: AgentLauncherOptions['onInvocationStart'];
  private readonly stateDir: AgentLauncherOptions['stateDir'];
  private tokensSpent: number;
  private incompleteInvocations: number;
  private readonly agentLogDir?: string;
  private readonly sessionId?: string;
  private readonly maxTransportRetries: number;
  private readonly baseTransportBackoffMs: number;
  private readonly maxTransportBackoffMs: number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly idGenerator: () => string;
  private readonly concurrencyLimit: ReturnType<typeof pLimit>;

  constructor(options: AgentLauncherOptions) {
    this.spec = options.spec;
    this.sandbox = options.sandbox;
    this.logger = options.logger ?? console;
    this.sleepFn = options.sleep ?? abortableSleep;
    this.nowFn = options.now ?? (() => Date.now());
    this.rateLimitGate = options.rateLimitGate
      ?? new RateLimitGate({ now: this.nowFn, sleep: this.sleepFn });
    this.costEstimator = options.costEstimator ?? createCostEstimatorFromSpec(options.spec);
    this.backend = options.backend
      ?? createBackendAdapter(options.spec.agents.runtime, {
        replayDir: options.spec.agents.replayDir,
      });
    this.onInvocation = options.onInvocation;
    this.onInvocationStart = options.onInvocationStart;
    this.stateDir = options.stateDir;
    this.tokensSpent = options.initialTokenUsage?.totalTokens ?? 0;
    this.incompleteInvocations = options.initialTokenUsage?.incompleteInvocations ?? 0;
    this.agentLogDir = options.agentLogDir;
    this.sessionId = options.sessionId;
    this.maxTransportRetries = options.maxTransportRetries ?? 4;
    this.baseTransportBackoffMs = options.baseTransportBackoffMs ?? 1_000;
    this.maxTransportBackoffMs = options.maxTransportBackoffMs ?? 30_000;
    this.idGenerator = options.idGenerator ?? (() => randomUUID());
    this.concurrencyLimit = pLimit(Math.max(1, options.spec.agents.concurrency));
  }

  private checkTokenBudget(): void {
    const limit = this.spec.agents.tokenBudget;
    if (limit === undefined) return;
    if (this.incompleteInvocations > 0) {
      throw new Error(`Cannot enforce agents.tokenBudget: ${this.incompleteInvocations} invocation(s) have incomplete token usage. Reconcile the receipts or explicitly remove the budget to continue.`);
    }
    if (this.tokensSpent >= limit) {
      throw new Error(`Token budget exhausted (${this.tokensSpent} / ${limit} tokens); raise agents.tokenBudget to continue.`);
    }
  }

  private makeRecord<R extends AgentRole>(
    req: LaunchAgentRequest<R>,
    model: ResolvedModel,
    id: string,
    transportRetries: number,
    durationMs: number,
    status: InvocationStatus,
    parsed?: BackendParsedOutput,
    error?: string,
    dispatch?: Dispatch,
    failureKind?: Measurement['failureKind'],
  ): InvocationRecord {
    const usage = parsed?.usage;
    const actualModel = parsed?.model ?? 'unknown';
    const priceModel = actualModel === 'unknown' ? model.model : actualModel;
    const breakdown = parsed?.usageByModel;
    const usageByModel = breakdown && Object.keys(breakdown).length
      ? Object.fromEntries(Object.entries(breakdown).map(([name, u]) => [
        name, {
          input: u.input, output: u.output, cachedInput: u.cachedInput, cacheWriteInput: u.cacheWriteInput,
          costUsd: this.costEstimator.estimate(name, u.input, u.output, u.cachedInput, u.cacheWriteInput).total,
        },
      ] as const))
      : undefined;
    const models = Object.keys(usageByModel ?? {});
    const costUsd = usageByModel
      ? Object.values(usageByModel).reduce((sum, u) => sum + u.costUsd, 0)
      : this.costEstimator.estimate(priceModel, usage?.inputTokens ?? 0, usage?.outputTokens ?? 0, usage?.cachedTokens, usage?.cacheWriteTokens).total;
    const counters = parsed?.counters ?? {
      input: parsed?.usageStatus === 'complete', output: parsed?.usageStatus === 'complete', read: false, write: false,
    };
    const writeCost = (name: string, tokens = 0) => this.costEstimator.estimate(name, tokens, 0, 0, tokens).total;
    const cacheWriteCostUsd = !counters.write ? undefined : usageByModel
      ? Object.entries(usageByModel).reduce((sum, [name, u]) => sum + writeCost(name, u.cacheWriteInput), 0)
      : writeCost(priceModel, usage?.cacheWriteTokens);
    return InvocationRecordSchema.parse({
      id,
      generation: req.generation,
      stage: req.stage,
      role: req.role,
      ...(req.taskId !== undefined && req.ledgerTaskId !== null ? { taskId: req.taskId } : {}),
      ...(req.unitId !== undefined ? { unitId: req.unitId } : {}),
      model: models.length > 1 ? 'mixed' : models[0] ?? actualModel,
      requestedModel: model.model,
      attempt: req.attempt ?? 1,
      inputTokens: usage?.inputTokens ?? 0,
      cachedTokens: usage?.cachedTokens ?? 0,
      cacheWriteTokens: usage?.cacheWriteTokens ?? (counters.write ? 0 : undefined),
      outputTokens: usage?.outputTokens ?? 0,
      usageStatus: parsed?.usageStatus ?? (usage ? 'partial' : 'unavailable'),
      usageByModel,
      dispatch,
      measurement: parsed || failureKind ? { cliVersion: parsed?.cliVersion, failureKind, counters, cacheWriteCostUsd } : undefined,
      costUsd,
      durationMs,
      transportRetries,
      status,
      ...(error !== undefined ? { error } : {}),
      createdAt: new Date(this.nowFn()).toISOString(),
    });
  }

  private async settle(record: InvocationEvent): Promise<void> {
    // Account before yielding so another ready worker sees the settled spend.
    this.tokensSpent += record.inputTokens + record.outputTokens;
    if (record.usageStatus !== 'complete') this.incompleteInvocations++;
    try {
      await this.onInvocation?.(record);
    } catch (error) {
      this.incompleteInvocations++;
      throw error;
    }
  }

  private async emitCancelledResult<R extends AgentRole>(
    req: LaunchAgentRequest<R>,
    model: ResolvedModel,
    transportRetries = 0,
  ): Promise<LaunchAgentResult<R>> {
    const error = 'Agent invocation cancelled';
    const invocation: InvocationRecord = {
      ...this.makeRecord(req, model, this.idGenerator(), transportRetries, 0, 'cancelled', undefined, error),
      usageStatus: 'complete', // No subprocess was dispatched.
    };
    return {
      ok: false,
      role: req.role,
      errorKind: 'cancelled',
      error,
      rawText: '',
      model,
      invocation,
      transportRetries,
    };
  }

  /**
   * Execute a single role invocation inside `sandbox.exec` (`online-agent`),
   * bounded by the global `agents.concurrency` semaphore and handling transient
   * transport/rate-limit retries transparently without mutating the caller's
   * semantic `attempt` count.
   */
  async launch<R extends AgentRole>(
    req: LaunchAgentRequest<R>,
  ): Promise<LaunchAgentResult<R>> {
    if (req.prompt.role !== req.role) throw new Error(`Cannot dispatch ${req.prompt.role} prompt as ${req.role}`);
    const profile = req.prompt.resolverProfile;
    if (req.role === 'resolver' ? !profile || !Object.hasOwn(RESOLVER_PROFILES, profile) : profile !== undefined) {
      throw new Error('Exactly resolver invocations require a valid resolver job profile');
    }
    const repairOutputOnly = req.prompt.repairOutputOnly;
    if (repairOutputOnly && req.role !== 'implementer') throw new Error('Trailer recovery is only for implementers');
    const roleDef = getRoleDefinition(req.role);
    if (!roleDef.stages.includes(req.stage)) {
      throw new Error(`Role "${req.role}" cannot run in stage ${req.stage}`);
    }
    const semanticAttempt = req.attempt ?? 1;
    const model = resolveAgentModel(this.spec, req.role, {
      difficulty: req.difficulty,
      attempt: req.modelAttempt ?? semanticAttempt,
      resolverProfile: profile,
      repairOutputOnly,
      ...(req.retryKind !== undefined ? { retryKind: req.retryKind } : {}),
    });

    if (req.signal?.aborted) {
      return this.emitCancelledResult(req, model);
    }

    const queuedAt = this.nowFn();
    return this.concurrencyLimit(async () => {
      if (req.signal?.aborted) {
        return this.emitCancelledResult(req, model);
      }
      return this.executeLaunch(req, repairOutputOnly ? getRoleDefinition('auditor') : roleDef, model,
        Math.max(0, this.nowFn() - queuedAt));
    });
  }

  private async executeLaunch<R extends AgentRole>(
    req: LaunchAgentRequest<R>,
    roleDef: ReturnType<typeof getRoleDefinition>,
    model: ResolvedModel,
    queueWaitMs: number,
  ): Promise<LaunchAgentResult<R>> {
    const semanticAttempt = req.attempt ?? 1;
    const { systemPrefix, unitPrefix, combinedPrompt } = req.prompt;
    const prefix = [systemPrefix, unitPrefix].filter(Boolean).join(LAYER_SEPARATOR);
    const capabilities = req.prompt.repairOutputOnly ? ['read', 'search'] as const : roleDef.capabilities;
    const tools = filterAuthorizedMcpServers(capabilities, req.mcpServers);
    const facts = {
      backend: this.backend.name, job: dispatchJob(req.role, req.prompt), scope: req.scope,
      subjectTree: req.subjectTree, modelTier: model.tier, modelAttempt: req.modelAttempt ?? semanticAttempt,
      effort: model.effort, context: model.context ?? undefined, retryKind: req.retryKind,
      toolPolicySha256: segment(JSON.stringify({
        capabilities,
        mcp: Object.entries(tools ?? {}).map(([name, server]) => [name, server.tools]),
      })).sha256,
      system: segment(systemPrefix), unit: segment(unitPrefix), prefix: segment(prefix), rendered: segment(combinedPrompt),
    };
    const writableRoots: readonly string[] = roleDef.readOnly
      ? []
      : dedupeStrings(req.writableDirs ?? [req.cwd]);
    const readableRoots: readonly string[] = roleDef.readOnly
      ? dedupeStrings([req.cwd, ...(req.readOnlyDirs ?? []), this.spec.agents.replayDir])
      : dedupeStrings([...(req.readOnlyDirs ?? []), this.spec.agents.replayDir]);

    const effectiveTotalTimeoutMs =
      req.totalTimeoutMs ?? req.timeoutMs ?? this.spec.agents.timeoutMs;
    const dispatchOptions = {
      writableRoots,
      readableRoots,
      signal: req.signal,
      inactivityTimeoutMs: req.inactivityTimeoutMs ?? this.spec.agents.inactivityTimeoutMs,
      progressTimeoutMs: req.progressTimeoutMs ?? this.spec.agents.progressTimeoutMs,
    };

    let transportRetries = 0;
    let backoffMs = 0;
    let gateStart: number | undefined;
    let dispatch: Dispatch;
    let previous: LaunchAgentResult<R> | undefined;
    const changedWorkspace = new Error('Writer workspace no longer matches its preimage');
    const transient = new Error('Transient agent transport failure');
    let durationMs = 0;
    let usage: BackendParsedOutput | undefined;

    const sessionId = req.sessionId ?? this.sessionId;
    let invocationId: string;
    let startedAt: string;
    let logWriter: AgentLogStreamWriter | undefined;
    let dispatched = false;
    const emitRecord = async (status: InvocationStatus, error?: string, failureKind?: Measurement['failureKind']): Promise<InvocationRecord> => {
      dispatched = false;
      try {
        const record = this.makeRecord(req, model, invocationId, transportRetries, durationMs, status, usage, error, dispatch, failureKind);
        await this.settle({ ...record, dispatchedAt: startedAt, sessionId, spanId: req.spanId, attemptId: req.attemptId });
        return record;
      } finally {
        await logWriter?.flush();
      }
    };

    // Scope the backend to this request: concurrent launches must never share
    // a lease environment, a receipt or the metadata of an in-flight attempt.
    const backend: AgentBackend = {
      name: this.backend.name,
      init: async () => {},
      invoke: async (invocation, cwd, options) => {
        const sandbox = options?.sandbox;
        if (!sandbox || !options.writableRoots) throw new Error('Agent dispatch requires a host sandbox and explicit write policy');
        const roots = options.writableRoots;
        const gateWaitMs = gateStart === undefined ? 0 : Math.max(0, this.nowFn() - gateStart);
        if (previous && roots.length && await req.readWorkspaceTree?.() !== req.subjectTree) throw changedWorkspace;
        dispatch = {
          ...facts, queueWaitMs: previous ? 0 : queueWaitMs, gateWaitMs, backoffMs,
          previousInvocationId: previous?.invocation.id,
          retryCause: previous ? (previous.invocation.measurement?.failureKind === 'rate-limit' ? 'rate-limit' : 'transport') : req.retryCause,
        };
        const cmdSpec = this.backend.buildCommand({
          role: req.role,
          capabilities,
          prompt: req.prompt,
          model,
          cliCommand: this.spec.agents.cliCommand,
          mcpServers: tools,
          cwd,
          taskId: req.taskId,
          unitId: req.unitId,
          attempt: semanticAttempt,
          dispatch: { stage: req.stage, generation: req.generation, sessionId, scope: req.scope, transportRetries },
          replayDir: this.spec.agents.replayDir,
          extraEnv: req.extraEnv,
        });
        const execute = async (receipt?: CopilotUsageReceipt) => {
          options.signal?.throwIfAborted();
          this.checkTokenBudget();
          invocationId = this.idGenerator();
          durationMs = 0;
          usage = undefined;
          const provisional = this.makeRecord(req, model, invocationId, transportRetries, 0,
            'failed', undefined, 'Process interrupted before usage was settled', dispatch);
          startedAt = provisional.createdAt;
          const writer = this.agentLogDir ? new AgentLogStreamWriter({
            logDir: this.agentLogDir, invocationId,
            meta: {
              generation: req.generation, stage: `stage${req.stage}`, role: req.role, taskId: req.taskId, unitId: req.unitId,
              model: model.model, attempt: semanticAttempt, startedAt,
            },
          }) : undefined;
          logWriter = writer;
          const request: SandboxExecRequest = {
            command: cmdSpec.command,
            args: receipt ? [...cmdSpec.args, '--usage-output-file', receipt.path] : cmdSpec.args,
            cwd,
            profile: roleDef.sandboxProfile,
            env: cmdSpec.env,
            writableRoots: receipt ? [...roots, receipt.writableRoot] : roots,
            readableRoots: options.readableRoots,
            stdin: cmdSpec.stdin,
            timeoutMs: invocation.timeout,
            inactivityTimeoutMs: options.inactivityTimeoutMs,
            ...(cmdSpec.isProgressChunk && options.progressTimeoutMs ? {
              progressTimeoutMs: options.progressTimeoutMs, isProgressChunk: cmdSpec.isProgressChunk,
            } : {}),
            totalTimeoutMs: invocation.timeout,
            onOutputChunk: writer ? (chunk, stream) => writer.append(chunk, stream) : undefined,
            signal: options.signal,
          };
          this.onInvocationStart?.({
            ...provisional, dispatchedAt: startedAt, sessionId, spanId: req.spanId, attemptId: req.attemptId,
            ...(writer && this.stateDir ? { transcriptPath: relative(this.stateDir, writer.logPath) } : {}),
          });
          dispatched = true;
          let result: SandboxExecResult;
          try {
            result = await sandbox.exec(request);
          } catch (error) {
            durationMs = Math.max(0, this.nowFn() - Date.parse(startedAt));
            const text = await receipt?.read();
            if (text) usage = this.backend.parseOutput('', '', 1, text);
            throw error;
          }
          durationMs = Math.max(0, result.durationMs);
          if (logWriter && logWriter.getChunkCount() === 0) {
            if (result.stdout) logWriter.append(result.stdout, 'stdout');
            if (result.stderr) logWriter.append(result.stderr, 'stderr');
          }
          const parsed = this.backend.parseOutput(result.stdout, result.stderr, result.exitCode, await receipt?.read());
          usage = parsed;
          const completed = !result.timedOut && !result.cancelled && !options.signal?.aborted;
          return {
            agent: invocation.agent,
            success: completed && parsed.success,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            timeoutAxis: result.timeoutAxis,
            cancelled: result.cancelled,
            duration: durationMs,
            stdout: parsed.textContent,
            stderr: result.stderr,
            outputPath: invocation.outputPath,
            outputExists: false,
            tokenUsage: parsed.usageStatus === 'unavailable' ? null : {
              input: parsed.usage.inputTokens,
              output: parsed.usage.outputTokens,
              cachedInput: parsed.usage.cachedTokens,
              cacheWriteInput: parsed.usage.cacheWriteTokens,
              model: parsed.model ?? model.model,
              status: parsed.usageStatus,
              byModel: parsed.usageByModel,
            },
            error: parsed.error,
            failureKind: completed && (parsed.failureKind === 'rate-limit' || parsed.failureKind === 'transport')
              ? parsed.failureKind : undefined,
            retryAfterMs: parsed.retryAfterMs,
          };
        };
        return this.backend.name === 'copilot' ? withCopilotUsageReceipt(execute) : execute();
      },
    };
    const cadre = new CadreAgentLauncher(
      { agent: { backend: backend.name }, environment: { extraPath: [] } },
      this.logger,
      { backend, sandbox: this.sandbox, rateLimitGate: this.rateLimitGate, now: this.nowFn, sleep: this.sleepFn },
    );
    const attempt = async (): Promise<LaunchAgentResult<R>> => {
      gateStart = this.rateLimitGate.isPaused() ? this.nowFn() : undefined;
      const execResult = await cadre.launchAgent({
        agent: req.role,
        phase: req.stage,
        workItemId: req.taskId ?? req.unitId ?? `stage${req.stage}`,
        sessionId,
        modelOverride: model.model,
        prompt: combinedPrompt,
        contextPath: '',
        outputPath: '',
        timeout: effectiveTotalTimeoutMs,
      }, req.cwd, dispatchOptions);
      if (!usage) throw new Error('Agent backend returned without a parsed result');
      const finalRawText = execResult.stdout;
      const fail = async (kind: Exclude<LaunchFailureKind, 'semantic'> | 'rate-limit', error: string): Promise<LaunchAgentResult<R>> => {
        const invocation = await emitRecord(kind === 'cancelled' ? 'cancelled' : 'failed', error, kind);
        return { ok: false, role: req.role, errorKind: kind === 'rate-limit' ? 'transport' : kind,
          error, rawText: finalRawText, model, invocation, transportRetries };
      };
      if (execResult.cancelled || req.signal?.aborted) return fail('cancelled', 'Agent invocation cancelled');
      if (execResult.timedOut) {
        const axis = execResult.timeoutAxis ? ` (${execResult.timeoutAxis} axis)` : '';
        return fail('timeout', `Agent invocation timed out${axis} after ${execResult.duration || effectiveTotalTimeoutMs}ms`);
      }
      if (!execResult.success) {
        const failure = await fail(usage.failureKind ?? 'cli', usage.error ?? `Backend exited with code ${execResult.exitCode}`);
        if (!execResult.failureKind || (writableRoots.length && (!req.subjectTree || !req.readWorkspaceTree))) return failure;
        previous = failure;
        throw transient;
      }

      const roleParsed = parseRoleOutput(req.role, finalRawText, req.prompt.resolverProfile, req.prompt.repairOutputOnly, req.prompt.auditProfile);
      if (!roleParsed.ok) return fail('schema', roleParsed.error);

      if (req.taskId
        && 'taskId' in roleParsed.data && roleParsed.data.taskId !== req.taskId) {
        const error = `Agent output taskId "${roleParsed.data.taskId}" does not match requested task "${req.taskId}"`;
        return fail('schema', error);
      }

      if (roleParsed.data.status === 'failed') {
        const error = roleParsed.data.summary;
        const invocation = await emitRecord('failed', error, 'semantic');
        return {
          ok: false,
          role: req.role,
          errorKind: 'semantic',
          error,
          output: roleParsed.data,
          rawText: finalRawText,
          model,
          invocation,
          transportRetries,
        };
      }

      const invocation = await emitRecord('ok');
      return {
        ok: true,
        role: req.role,
        output: roleParsed.data,
        rawText: finalRawText,
        model,
        invocation,
        transportRetries,
      };
    };

    try {
      const result = await new RetryExecutor(this.logger).execute({
        fn: attempt, description: `${req.role} dispatch`, signal: req.signal,
        maxAttempts: 1, maxInfraRetries: this.maxTransportRetries,
        // Preserve original sandbox, ledger and budget exceptions instead of stringifying them.
        isInfraFailure: err => {
          if (err !== transient) throw err;
          return true;
        },
        onInfraRetry: retry => { transportRetries = retry; },
        // CadreAgentLauncher already awaits and updates the shared gate for every dispatch.
        computeInfraDelay: retry => this.rateLimitGate.isPaused() ? 0
          : Math.min(this.baseTransportBackoffMs * 2 ** (retry - 1), this.maxTransportBackoffMs),
        sleep: async (ms, signal) => {
          const before = this.nowFn();
          if (ms > 0) await this.sleepFn(ms, signal);
          backoffMs = Math.max(0, this.nowFn() - before);
        },
      });
      if (result.result) return result.result;
      if (req.signal?.aborted) return this.emitCancelledResult(req, model, transportRetries);
      if (previous && previous.transportRetries === this.maxTransportRetries) return previous;
      throw new Error(result.error ?? 'Agent retry interrupted');
    } catch (err) {
      if (err === changedWorkspace && previous) return previous;
      if (!dispatched && req.signal?.aborted) return this.emitCancelledResult(req, model, transportRetries);
      if (dispatched) await emitRecord(req.signal?.aborted ? 'cancelled' : 'failed',
        err instanceof Error ? err.message : String(err), req.signal?.aborted ? 'cancelled' : 'cli');
      throw err;
    }
  }
}
