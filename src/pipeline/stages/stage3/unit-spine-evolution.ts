import { runWithSpan, type PipelineContext } from '../../runtime/context.js';
import { UnitRepairEngine } from '../../units/repair.js';
import { applyTemporaryUnitWiring } from '../../units/wiring.js';
import type { ApiChangeRequest } from '../../../agents/index.js';
import type { DeclarativeWiringOptions } from '../../../languages/wiring.js';
import type { CompilationUnitSpec, UnitWipWiringEntry } from '../../../spec/index.js';
import { CandidateWorkspace, type UnitLocalMergeQueue, type WorktreeLease } from '../../../workspace/index.js';
import { StepBDrainStopError } from './task.js';

const MAX_COALESCED_SPINE_EVOLUTIONS = 4;

export interface SpineEvolutionItem {
  readonly requestingTaskId: string;
  readonly request: ApiChangeRequest;
}

export interface SpineEvolutionResult {
  readonly merged: boolean;
  readonly treeOid?: string;
  readonly epoch?: number;
  readonly changelogDiff?: string;
  readonly error?: string;
}

export interface SpineEvolutionInput {
  readonly ctx: PipelineContext;
  readonly unit: CompilationUnitSpec;
  readonly items: readonly SpineEvolutionItem[];
  readonly withWorktreeLease: <T>(fn: (lease: WorktreeLease) => Promise<T>) => Promise<T>;
  readonly getLocalQueue: () => Promise<UnitLocalMergeQueue>;
  readonly getWiringEntries: () => readonly UnitWipWiringEntry[];
  readonly wiringOptions?: DeclarativeWiringOptions;
  readonly persistWipCheckpoint: (treeOid: string, subject: string) => Promise<string>;
}

async function evolveWideUnitSpineBatch(input: SpineEvolutionInput): Promise<SpineEvolutionResult> {
  return runWithSpan(
    input.ctx,
    {
      stage: 3,
      kind: 'api-evolution',
      unitId: input.unit.id,
      label: `Spine evolution: ${input.unit.id}`,
      meta: { targetUnit: input.unit.id, requests: input.items.length },
    },
    () => evolveWideUnitSpineBatchImpl(input),
  );
}

async function evolveWideUnitSpineBatchImpl(input: SpineEvolutionInput): Promise<SpineEvolutionResult> {
  const { ctx, unit, items, withWorktreeLease, getLocalQueue, getWiringEntries, wiringOptions, persistWipCheckpoint } = input;
  const taskList = items.map((it) => it.requestingTaskId).join(', ');
  const requestLines =
    items.length === 1
      ? [
          `Wide-Unit Step B leaf task \`${items[0]!.requestingTaskId}\` requested a \`${items[0]!.request.kind}\` local spine update inside \`${unit.targetPath}\`.`,
          `Reason: ${items[0]!.request.reason}`,
          `Proposed API:\n${items[0]!.request.proposedApi}`,
        ]
      : [
          `${items.length} concurrent Wide-Unit Step B leaf tasks (${taskList}) requested local spine updates inside \`${unit.targetPath}\`. Apply all requested shared spine updates together:`,
          ...items.flatMap((it, idx) => [
            `### Request ${idx + 1} (from \`${it.requestingTaskId}\`, kind=\`${it.request.kind}\`)`,
            `Reason: ${it.request.reason}`,
            `Proposed API:\n${it.request.proposedApi}`,
          ]),
        ];

  try {
    const localQueue = await getLocalQueue();
    const evolved = await localQueue.applyUnitEvolution({
      evolve: async ({ currentTreeOid }) =>
        withWorktreeLease(async (tempLease) => {
          await ctx.gitRepo.materializeTreeToDir(currentTreeOid, tempLease.path);
          const candidate = new CandidateWorkspace(ctx.gitRepo, tempLease.path, ctx.excludeMatcher, currentTreeOid);
          const wired = await candidate.snapshotVerificationView(() => applyTemporaryUnitWiring({
            ctx,
            worktreePath: tempLease.path,
            unitTargetPath: unit.targetPath,
            treeOid: currentTreeOid,
            wiringDeltas: getWiringEntries().map((e) => e.delta),
            options: wiringOptions,
          }));

          const evolvedPureTreeOid = await new UnitRepairEngine(ctx).bounded({
            unit,
            label: 'Intra-unit spine evolution',
            gatePrefix: 'spine-evo',
            worktreePath: tempLease.path,
            env: tempLease.env,
            cacheDir: tempLease.cacheDir,
            pureTreeOid: currentTreeOid,
            wiredTreeOid: wired.treeOid,
            requireDiff: true,
            extraSections: {
              'Intra-Unit Spine Evolution Request': [
                ...requestLines,
                `Apply ONLY the requested shared spine types, interfaces/traits, methods, fields, or package-internal visibility changes strictly inside \`${unit.targetPath}\` while keeping all already-merged leaf files compiling and passing tests.`,
                'The requesting leaf\'s own unmerged files are intentionally absent from this Step B checkout — do NOT block or fail because those leaf files do not exist yet, and do NOT attempt to import or wire unmerged leaf modules into the spine (final leaf-to-spine wiring happens in Step C after all leaves merge).',
                'Do NOT emit `apiChangeRequest`. Root barrel declarations are temporarily wired for build/test verification; edit spine/unit source files rather than temporary barrel wiring.',
              ].join('\n'),
            },
            initialReason: `requested by ${taskList}: ${items.map((it) => it.request.reason).join('; ')}`,
            initialCommandOutput: items
              .map((it) => `[${it.requestingTaskId}] Proposed API:\n${it.request.proposedApi}`)
              .join('\n\n'),
          });
          const wipCommit = await persistWipCheckpoint(
            evolvedPureTreeOid,
            `aamf: unit-wip ${unit.id} spine-evolution`,
          );
          const changelogDiff = await ctx.gitRepo.diffTreesPatch(currentTreeOid, evolvedPureTreeOid);
          return { treeOid: evolvedPureTreeOid, commitOid: wipCommit, changelogDiff };
        }),
    });
    ctx.logger.info(
      `Stage 3 evolved local spine for wide unit "${unit.id}" (epoch=${evolved.epoch}, requested by ${taskList})`,
    );
    return {
      merged: true,
      treeOid: evolved.treeOid,
      epoch: evolved.epoch,
      ...(evolved.changelogDiff ? { changelogDiff: evolved.changelogDiff } : {}),
    };
  } catch (err) {
    if (ctx.signal?.aborted || (err instanceof Error && err.message.includes('cancelled'))) {
      throw err;
    }
    return { merged: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function createSpineEvolutionCoalescer(
  base: Omit<SpineEvolutionInput, 'items'> & { readonly shouldStop?: () => boolean },
): (requestingTaskId: string, request: ApiChangeRequest) => Promise<SpineEvolutionResult> {
  interface QueuedRequest {
    readonly item: SpineEvolutionItem;
    readonly resolve: (res: SpineEvolutionResult) => void;
    readonly reject: (err: unknown) => void;
  }
  const queue: QueuedRequest[] = [];
  let draining = false;

  const rejectAll = (entries: readonly QueuedRequest[], err: Error): void => {
    for (const entry of entries) entry.reject(err);
  };

  const stopError = (): Error | undefined => {
    if (base.ctx.signal?.aborted) {
      return new Error(`Intra-unit spine evolution for "${base.unit.id}" cancelled: aborted`);
    }
    if (base.shouldStop?.()) {
      return new StepBDrainStopError();
    }
    return undefined;
  };

  const drain = async (): Promise<void> => {
    const resolveIndividually = async (batch: typeof queue): Promise<boolean> => {
      for (let i = 0; i < batch.length; i++) {
        const entry = batch[i]!;
        const fallbackStop = stopError();
        if (fallbackStop) {
          rejectAll(batch.slice(i), fallbackStop);
          rejectAll(queue.splice(0), fallbackStop);
          return false;
        }
        try {
          const singleRes = await evolveWideUnitSpineBatch({ ...base, items: [entry.item] });
          entry.resolve(singleRes);
        } catch (singleErr) {
          entry.reject(singleErr);
        }
      }
      return true;
    };

    draining = true;
    try {
      while (queue.length > 0) {
        const earlyStop = stopError();
        if (earlyStop) {
          rejectAll(queue.splice(0), earlyStop);
          return;
        }
        const batch = queue.splice(0, MAX_COALESCED_SPINE_EVOLUTIONS);
        try {
          const res = await evolveWideUnitSpineBatch({
            ...base,
            items: batch.map((b) => b.item),
          });
          if (res.merged || batch.length === 1) {
            for (const entry of batch) entry.resolve(res);
          } else if (!await resolveIndividually(batch)) {
            return;
          }
        } catch (err) {
          for (const entry of batch) entry.reject(err);
        }
      }
    } finally {
      draining = false;
    }
  };

  return (requestingTaskId: string, request: ApiChangeRequest): Promise<SpineEvolutionResult> =>
    new Promise<SpineEvolutionResult>((resolve, reject) => {
      const earlyStop = stopError();
      if (earlyStop) {
        reject(earlyStop);
        return;
      }
      queue.push({ item: { requestingTaskId, request }, resolve, reject });
      if (!draining) {
        void drain();
      }
    });
}
