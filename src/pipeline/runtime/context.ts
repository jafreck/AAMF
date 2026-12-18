import { FlowExecutionError, FlowRunner, type FlowDefinition, type FlowRunnerOptions } from '@cadre-dev/framework/flow';
import type {
  SourceIndexResult,
  SourceIndexService,
} from '../../analysis/index.js';
import type {
  AgentLauncher,
  AssignmentPins,
  LaunchAgentRequest,
  McpServerConfig,
  PromptAssembler,
} from '../../agents/index.js';
import type { LanguagePack } from '../../languages/types.js';
import type { Logger } from '../../logging/logger.js';
import type { AgentRole, FrozenPlan, MigrationSpec, SandboxExecutor } from '../../spec/index.js';
import type { ObligationStore, OracleRunner } from '../../verification/index.js';
import type { ActivePlanBinding, ExcludeMatcher, MergeQueue, RunLedger, SpanStatus, Stage2Checkpoint, WorkspaceGitRepo, WorkspaceWorktreePool } from '../../workspace/index.js';
import type { Stage0Output, Stage1Output, StopBoundary } from './contracts.js';
import type { VerificationService } from '../../verification/workspace/gates.js';
import type { MigrationPolicy } from '../../policy/index.js';
import type { GitTreeContext, SignalContext } from './capabilities.js';

export async function runCadreFlowUnwrapped<TContext extends SignalContext>(
  flow: FlowDefinition<TContext>,
  ctx: TContext,
  { cancelMessage, ...options }: FlowRunnerOptions<TContext> & { readonly cancelMessage: string },
) {
  try {
    const result = await new FlowRunner<TContext>().run(flow, ctx, { ...options, signal: ctx.signal });
    if (result.status === 'cancelled' || ctx.signal?.aborted) throw result.error ?? new Error(cancelMessage);
    return result;
  } catch (error) {
    if (error instanceof FlowExecutionError && error.cause instanceof Error) throw error.cause;
    throw error;
  }
}

export interface IntegrationInput { readonly commitOid: string; readonly treeOid: string }
export interface WorkspaceStageInput { readonly integration: IntegrationInput }

/** Follows explicitly supplied integration; later promotions advance it without rereading a different tip. */
export class IntegrationCursor {
  private current?: IntegrationInput;
  private readonly pinned: boolean;

  constructor(private readonly readTip: () => Promise<IntegrationInput>, initial?: IntegrationInput) {
    this.current = initial;
    this.pinned = initial !== undefined;
  }

  async read(): Promise<IntegrationInput> {
    if (this.pinned && this.current) return this.current;
    return this.readTip();
  }

  advance(commitOid: string, treeOid: string): void {
    this.current = { commitOid, treeOid };
  }

  async assertAuthoritative(): Promise<void> {
    if (!this.pinned || !this.current) return;
    const live = await this.readTip();
    if (live.commitOid !== this.current.commitOid || live.treeOid !== this.current.treeOid) {
      throw new Error(`Integration changed from supplied commit/tree ${this.current.commitOid}/${this.current.treeOid} to ${live.commitOid}/${live.treeOid}`);
    }
  }
}

export interface RunServices {
  readonly spec: MigrationSpec;
  readonly gitRepo: WorkspaceGitRepo;
  readonly ledger: RunLedger;
  readonly sandbox: SandboxExecutor;
  readonly worktreePool: WorkspaceWorktreePool;
  readonly mergeQueue: MergeQueue;
  readonly promptAssembler: PromptAssembler;
  readonly launcher: AgentLauncher;
  readonly languagePack: LanguagePack;
  readonly oracleRunner: OracleRunner;
  readonly obligationLedger: ObligationStore;
  readonly logger: Logger;
  readonly verification?: VerificationService;
  readonly migrationPolicy: MigrationPolicy;
  readonly sourceIndexService?: Pick<SourceIndexService, 'index'>;
  readonly excludeMatcher: ExcludeMatcher;
  readonly until?: StopBoundary;
  readonly dryRun?: boolean;
  readonly taskGuidanceOverrides?: Readonly<Record<string, string>>;
  readonly startSpan?: (
    input: Omit<Parameters<RunLedger['startSpan']>[0], 'sessionId' | 'generation'> & {
      readonly generation?: number;
    },
  ) => string;
  readonly endSpan?: (
    spanId: string,
    status: Exclude<SpanStatus, 'running'>,
    meta?: Record<string, unknown>,
  ) => void;
  readonly withSpan?: <T>(
    input: Omit<Parameters<RunLedger['startSpan']>[0], 'sessionId' | 'generation'> & {
      readonly generation?: number;
    },
    fn: (spanId: string, setResult: SpanResultSetter) => Promise<T>,
  ) => Promise<T>;
  readonly getActivity?: () => ActivityContext | undefined;
  readonly runInSpan?: <T>(spanId: string, generation: number, stage: number, fn: () => Promise<T>) => Promise<T>;
}

export interface PipelineStageState {
  sourceIndex?: SourceIndexResult;
  oracleBaselineDir?: string;
  planBinding?: ActivePlanBinding;
  readonly patternsMd?: string;
  readonly charterMd?: string;
  readonly frozenPlan?: FrozenPlan;
  readonly cacheKey?: string;
  stage0?: Stage0Output;
  stage1?: Stage1Output;
  stage2?: Stage2Checkpoint;
}

export interface RunIdentity {
  readonly finalization?: import('./capabilities.js').FinalizationScope;
  readonly runId: string;
  readonly stateDir: string;
  readonly signal?: AbortSignal;
  readonly sessionId?: string;
  getGeneration(): number;
  getRunPlanHash(): string;
  getMcpServers(): Readonly<Record<string, McpServerConfig>> | undefined;
}

export interface PipelineContext extends RunServices, RunIdentity, PipelineStageState {}

export type SpanContext = Pick<RunServices, 'withSpan'>;

export interface StageAgentContext extends GitTreeContext, Pick<RunIdentity, 'signal' | 'getMcpServers'>,
  Pick<RunServices, 'withSpan' | 'getActivity'> {
  readonly launcher: Pick<AgentLauncher, 'launch'>;
  readonly sourceIndex?: Pick<SourceIndexResult, 'snapshotRoot' | 'fingerprint'>;
  readonly stage0?: Pick<Stage0Output, 'fingerprint'>;
  readonly planBinding?: ActivePlanBinding;
  readonly frozenPlan?: FrozenPlan;
}

export function assignmentPins(ctx: StageAgentContext, role: AgentRole): AssignmentPins {
  const binding = role === 'architect' ? undefined : ctx.planBinding;
  const sourceFingerprint = ctx.sourceIndex?.fingerprint ?? ctx.stage0?.fingerprint ?? binding?.sourceFingerprint;
  const planHash = role === 'architect' ? undefined : ctx.frozenPlan?.planHash ?? binding?.plan.planHash;
  if ((ctx.stage0 && ctx.stage0.fingerprint !== sourceFingerprint)
    || (binding && (binding.sourceFingerprint !== sourceFingerprint || binding.plan.planHash !== planHash))) {
    throw new Error('Agent assignment does not match the pinned source and plan');
  }
  return Object.freeze({ sourceFingerprint, planId: binding?.planId, planHash });
}

type StageAgentRequest<R extends AgentRole> = Pick<LaunchAgentRequest<R>,
  'stage' | 'generation' | 'scope' | 'prompt' | 'taskId' | 'unitId' | 'difficulty' | 'attempt' | 'modelAttempt' | 'retryKind' | 'readOnlyDirs'
  | 'retryCause'
> & (R extends 'architect' ? { readonly subjectTree?: never } : { readonly subjectTree: string }) & {
  readonly workspace: R extends 'architect' | 'auditor'
    ? string
    : { readonly path: string; readonly cacheDir?: string; readonly writablePaths?: readonly string[]; readonly env: Readonly<Record<string, string | undefined>> };
};

export function launchStageAgent<R extends AgentRole>(
  ctx: StageAgentContext,
  { workspace, readOnlyDirs, ...request }: StageAgentRequest<R>,
) {
  const { role } = request.prompt;
  const cwd = typeof workspace === 'string' ? workspace : workspace.path;
  const sourceRoot = ctx.sourceIndex?.snapshotRoot;
  const launch = (spanId?: string) => ctx.launcher.launch<R>({
    ...request,
    pins: assignmentPins(ctx, role),
    spanId,
    attemptId: activity?.attemptTaskId === request.taskId ? activity?.attemptId : undefined,
    ...(activity?.lifecycle !== undefined ? { ledgerTaskId: null } : {}),
    cwd,
    ...(typeof workspace === 'string' ? { writableDirs: [] } : {
      writableDirs: [...(workspace.writablePaths ?? [cwd]), ...(workspace.cacheDir ? [workspace.cacheDir] : [])],
      readWorkspaceTree: () => ctx.gitRepo.writeTreeFromDir(cwd, ctx.excludeMatcher),
    }),
    extraEnv: {
      ...(typeof workspace !== 'string' ? workspace.env : {}),
      ...(sourceRoot ? { AAMF_SOURCE_PATH: sourceRoot } : {}),
    },
    readOnlyDirs: [...(sourceRoot ? [sourceRoot] : []), ...(readOnlyDirs ?? [])],
    mcpServers: ctx.getMcpServers(),
    signal: ctx.signal,
  }).then(result => {
    // These stages run domain repair loops. A failed transport isn't a new
    // candidate or a finding to feed into another round.
    if (!result.ok && role !== 'auditor' && role !== 'implementer'
      && result.errorKind !== 'schema' && result.errorKind !== 'semantic' && result.errorKind !== 'cancelled') {
      throw new Error(`Stage ${request.stage} ${role} failed (${result.errorKind}): ${result.error}`);
    }
    return result;
  });
  const activity = ctx.getActivity?.();
  if (activity?.stage === request.stage && activity.generation === request.generation
    && (activity.unitId === undefined || activity.unitId === request.unitId)
    && (activity.taskId === undefined || activity.taskId === request.taskId)) {
    return launch(activity.spanId);
  }
  return runWithSpan(ctx, {
    stage: request.stage,
    generation: request.generation,
    kind: 'agent-request',
    label: role,
    unitId: request.unitId,
    taskId: activity?.lifecycle === undefined ? request.taskId : undefined,
  }, spanId => launch(spanId || undefined));
}

/**
 * Execute `fn` inside a structured telemetry activity span when `ctx.withSpan`
 * is provided, falling back transparently to direct execution for minimal test
 * contexts.
 */
export async function runWithSpan<T>(
  ctx: SpanContext,
  input: Omit<Parameters<RunLedger['startSpan']>[0], 'sessionId' | 'generation'> & {
    readonly generation?: number;
  },
  fn: (spanId: string, setResult: SpanResultSetter) => Promise<T>,
): Promise<T> {
  if (ctx.withSpan) {
    return ctx.withSpan(input, fn);
  }
  return fn('', () => undefined);
}
import type { ActivityContext, SpanResultSetter } from './capabilities.js';
