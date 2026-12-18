import { join } from 'node:path';
import { inspectorCursorScope, type InspectionScope, type readInspector } from '../../workspace/ledger/read-queries.js';
import { readCursor } from '../../workspace/ledger/read-cursor.js';
import type { ReadPage } from '../../workspace/ledger/read-types.js';
import type { ActivitySpanRow } from '../../workspace/ledger/types.js';
import { parseScalarWithSchema, Stage5AssuranceReceiptSchema } from '../../workspace/ledger-schemas.js';
import { readDashboardLedger, throwIfLedgerFailed } from '../ledger-availability.js';
import { STAGE_META } from '../projector/ledger-health.js';
import { taskStatus } from '../projector/stage-projection.js';
import { computeUnitBreakdown, loadDiagnosticEvidence } from './artifacts.js';
import { buildChronologicalTrace, mapLedgerAttempt, mapLedgerGate, mapLedgerInvocation } from './invocations.js';
import { readInvocationTranscript } from './transcript.js';
import type { EntityInspectionOptions, EntityInspectionPayload, InspectionEntityKind, MigrationLogFilter } from './types.js';

type Facts = Omit<EntityInspectionPayload, 'logs' | 'outputFormatted' | 'outputRaw' | 'outputTruncated' | 'evidenceState'>;
type Scope = InspectionScope & {
  readonly logs?: MigrationLogFilter;
};

function entityScope(kind: InspectionEntityKind, id: string): Scope {
  switch (kind) {
    case 'stage': {
      const stage = Number(/^(?:stage)?([0-5])$/.exec(id)?.[1]);
      if (!Number.isInteger(stage)) throw new Error(`Unknown stage ${id}`);
      return { invocations: { stage }, attempts: stage === 3 ? {} : undefined, gates: { stage }, spans: { stage }, logs: { stage } };
    }
    case 'session':
      return { invocations: { sessionId: id }, attempts: { sessionId: id }, gates: { sessionId: id }, spans: { sessionId: id }, logs: { sessionId: id } };
    case 'unit':
      return { invocations: { unitId: id }, attempts: { unitId: id }, gates: { unitId: id }, spans: { unitId: id }, logs: { unitId: id } };
    case 'task': {
      const lifecycle = /^(spine|integrate):(.+)$/.exec(id);
      if (lifecycle) return { spans: { kind: lifecycle[1], unitId: lifecycle[2] },
        invocations: { lifecycle: { kind: lifecycle[1]!, unitId: lifecycle[2]! } },
        gates: { scopeKind: lifecycle[1], scopeId: lifecycle[2] } };
      return { invocations: { taskId: id }, attempts: { taskId: id }, gates: { scopeKind: 'task', scopeId: id },
        spans: { taskId: id }, logs: { taskId: id } };
    }
    case 'invocation':
      return { logs: { invocationId: id } };
    case 'round':
    case 'gate':
    case 'safe-point':
      return {};
  }
}

function spanStatus(span?: ActivitySpanRow): string | undefined {
  return span?.status === 'running' ? 'unknown' : span?.status;
}

function describeEntity(data: NonNullable<ReturnType<typeof readInspector>>, kind: InspectionEntityKind, id: string, scope: Scope): Partial<Facts> {
  const { plan, latest } = data;
  switch (kind) {
    case 'task': {
      const { task } = data;
      const binding = plan?.tasks.find(task => task.id === id);
      return {
        title: binding?.name ?? latest?.label ?? `Task ${id}`,
        status: task ? taskStatus(task, latest) : spanStatus(latest),
        plan: binding,
        summary: { unitId: task?.unitId ?? latest?.unitId, wipCompleted: task?.wipCompleted, lastAttemptId: task?.lastAttemptId },
      };
    }
    case 'unit': {
      const { unit } = data;
      const binding = (plan?.units ?? data.proposedUnits)?.find(unit => unit.id === id);
      const executions = new Map(data.taskExecutions.map(span => [span.taskId, span]));
      const tasks = data.tasks.map(task => ({
        taskId: task.taskId, name: plan?.tasks.find(binding => binding.id === task.taskId)?.name ?? task.taskId,
        status: taskStatus(task, executions.get(task.taskId)), wipCompleted: task.wipCompleted,
      }));
      return {
        title: binding?.name ?? `Unit ${id}`, status: unit?.status,
        plan: binding && { sourceFiles: binding.sourceFiles, ownedPaths: [binding.targetPath], symbolNames: [], acceptanceCriteria: [] },
        summary: { unitVersion: unit?.unitVersion, targetPath: unit?.targetPath },
        tasks,
      };
    }
    case 'stage': {
      const stage = scope.spans?.stage ?? 0;
      const assurance = latest?.status === 'ok' ? latest.meta?.['assurance'] : undefined;
      return {
        title: STAGE_META[stage]!.fullLabel, status: spanStatus(latest),
        assurance: stage !== 5 ? undefined : assurance === undefined ? null
          : parseScalarWithSchema(assurance, Stage5AssuranceReceiptSchema, `Stage 5 assurance (${latest?.spanId})`),
      };
    }
    case 'session': {
      const { session } = data;
      return {
        title: `Session ${id}`, session, status: session?.exitStatus === 'running' ? 'liveness unknown' : session?.exitStatus,
        summary: { durationMs: session?.durationMs },
      };
    }
    case 'safe-point': {
      const { point } = data;
      return { title: point?.name ?? `Safe point ${id}`, safePoint: point };
    }
    case 'round': {
      const { round } = data;
      const label = round?.meta?.['round'];
      return {
        title: round ? `Stage ${round.stage} · Round ${typeof label === 'number' ? label : id}` : `Round ${id}`,
        status: spanStatus(round),
        summary: round && { stage: round.stage, generation: round.generation, sessionId: round.sessionId },
      };
    }
    case 'gate': {
      const gate = data.gates[0];
      return {
        title: gate?.gateName ?? `Gate ${id}`,
        status: gate && (gate.deferred ? 'deferred' : gate.passed ? 'passed' : 'failed'),
        summary: gate && { stage: gate.stage, generation: gate.generation, verificationId: gate.verificationId, findingCount: gate.findingCount },
      };
    }
    case 'invocation': {
      const { invocation: inv } = data;
      return { title: inv ? `${inv.role} · Stage ${inv.stage}` : `Invocation ${id}`, status: inv?.status === 'pending' ? 'unknown' : inv?.status,
        subtitle: inv?.model, summary: { attemptId: inv?.attemptId, spanId: inv?.spanId, unitId: inv?.unitId, taskId: inv?.taskId } };
    }
  }
}

export async function loadEntityInspection(
  stateDir: string, kind: InspectionEntityKind, id: string, options: EntityInspectionOptions = {},
): Promise<EntityInspectionPayload> {
  return loadInspection(stateDir, kind, id, options, { limit: options.limit ?? 50, cursor: options.cursor });
}

export async function loadExportInspection(
  stateDir: string, kind: InspectionEntityKind, id: string, page: ReadPage,
): Promise<EntityInspectionPayload> {
  return loadInspection(stateDir, kind, id, { includeEvidence: false }, page, true);
}

async function loadInspection(
  stateDir: string, kind: InspectionEntityKind, id: string, options: EntityInspectionOptions, page: ReadPage, complete = false,
): Promise<EntityInspectionPayload> {
  const scope = entityScope(kind, id);
  const { availability, data } = readDashboardLedger(join(stateDir, 'run.db'), reader => {
    const raw = reader.inspector(kind, id, scope, options.includePriorGenerations !== false, options.invocationId, page, complete, options.includeEvidence !== false);
    if (!raw) return {
      facts: {
        kind, id, title: `${kind} ${id}`, runId: reader.marker.runId, revision: reader.marker.revision,
        invocations: [], attempts: [], gates: [], spans: [], trace: [],
      } satisfies Facts,
      locator: undefined,
    };
    const invocations = raw.invocations.map(mapLedgerInvocation);
    const attempts = raw.attempts.map(mapLedgerAttempt);
    const { spans, selected } = raw;
    const gates = raw.gates.map(mapLedgerGate);
    const facts: Facts = {
      kind, id, title: `${kind} ${id}`, runId: reader.marker.runId, revision: reader.marker.revision, currentGeneration: raw.meta.generation,
      ...describeEntity(raw, kind, id, scope),
      invocations, attempts, gates, spans, selectedInvocationId: selected,
      obligations: kind === 'unit' ? raw.obligations : undefined,
      breakdown: kind === 'unit' ? computeUnitBreakdown(raw.unitBreakdown) : undefined,
      nextCursor: raw.nextCursor,
      trace: buildChronologicalTrace({ invocations, attempts, gates, spans }),
    };
    return { facts, locator: raw.locator };
  });
  throwIfLedgerFailed(availability);
  if (!data) readCursor(page, undefined, inspectorCursorScope(kind, id, options.includePriorGenerations !== false));
  const include = options.includeEvidence !== false;
  const [tail, diagnostics] = await Promise.all([
    include ? readInvocationTranscript(stateDir, data?.locator) : { state: 'not-included' } as const,
    include && scope.logs ? loadDiagnosticEvidence(stateDir, 80, scope.logs) : { logs: [] },
  ]);
  return {
    ...(data?.facts ?? { kind, id, title: `${kind} ${id}`, invocations: [], attempts: [], gates: [], spans: [], trace: [] }),
    ...diagnostics, evidenceState: tail.state, outputRaw: tail.state === 'available' ? tail.raw : '',
    outputFormatted: tail.state === 'available' ? tail.formatted : '', outputTruncated: tail.state === 'available' && tail.truncated,
  };
}
