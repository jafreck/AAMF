import { join } from 'node:path';
import type { RunLedger } from '../../workspace/run-ledger.js';
import type {
  ActivitySpanRow, LedgerPage, ListAttemptsFilter, ListGateResultsFilter, ListInvocationsFilter, ListSpansFilter, RunMetaRow,
} from '../../workspace/ledger/types.js';
import { evaluateRunAssurance } from '../../verification/assurance.js';
import { readRunLedger, throwIfLedgerFailed } from '../ledger-availability.js';
import { STAGE_META } from '../projector/ledger-health.js';
import { taskStatus } from '../projector/stage-projection.js';
import { computeUnitBreakdown, loadDiagnosticEvidence } from './artifacts.js';
import { buildChronologicalTrace, mapLedgerAttempt, mapLedgerGate, mapLedgerInvocation } from './invocations.js';
import { readInvocationTranscript } from './transcript.js';
import type { EntityInspectionOptions, EntityInspectionPayload, InspectionEntityKind, MigrationLogFilter } from './types.js';

type Facts = Omit<EntityInspectionPayload, 'logs' | 'outputFormatted' | 'outputRaw' | 'outputTruncated' | 'evidenceState'>;
type Scope = {
  readonly invocations?: ListInvocationsFilter;
  readonly attempts?: ListAttemptsFilter;
  readonly gates?: ListGateResultsFilter;
  readonly spans?: ListSpansFilter;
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
      if (lifecycle) return { spans: { kind: lifecycle[1], unitId: lifecycle[2] } };
      return { invocations: { taskId: id }, attempts: { taskId: id }, gates: { scopeKind: 'task', scopeId: id },
        spans: { taskId: id }, logs: { taskId: id } };
    }
    case 'invocation':
      return { logs: { invocationId: id } };
    case 'safe-point':
      return {};
  }
}

function spanStatus(span?: ActivitySpanRow): string | undefined {
  return span?.status === 'running' ? 'unknown' : span?.status;
}

function describeEntity(ledger: RunLedger, meta: RunMetaRow, kind: InspectionEntityKind, id: string, scope: Scope): Partial<Facts> {
  const plan = kind === 'unit' || kind === 'task' ? ledger.getActivePlan() : undefined;
  switch (kind) {
    case 'task': {
      const task = ledger.getTask(id);
      const binding = plan?.tasks.find(task => task.id === id);
      const latest = ledger.listSpans({ ...scope.spans, generation: meta.generation, page: { limit: 1, offset: 0 },
        kind: task ? 'task' : scope.spans?.kind })[0];
      return {
        title: binding?.name ?? latest?.label ?? `Task ${id}`,
        status: task ? taskStatus(task, latest) : spanStatus(latest),
        plan: binding,
        summary: { unitId: task?.unitId ?? latest?.unitId, wipCompleted: task?.wipCompleted, lastAttemptId: task?.lastAttemptId },
      };
    }
    case 'unit': {
      const unit = ledger.getUnit(id);
      const binding = (plan?.units ?? ledger.getProposedUnits())?.find(unit => unit.id === id);
      const tasks = ledger.listTasks({ unitId: id }).map(task => ({
        taskId: task.taskId, name: plan?.tasks.find(binding => binding.id === task.taskId)?.name ?? task.taskId,
        status: taskStatus(task), wipCompleted: task.wipCompleted,
      }));
      return {
        title: binding?.name ?? `Unit ${id}`, status: unit?.status,
        plan: binding && { sourceFiles: binding.sourceFiles, ownedPaths: [binding.targetPath], symbolNames: [], acceptanceCriteria: [] },
        summary: { unitVersion: unit?.unitVersion, targetPath: unit?.targetPath },
        obligations: ledger.listObligations({ unitId: id }), tasks,
      };
    }
    case 'stage': {
      const stage = scope.spans?.stage ?? 0;
      const latest = ledger.listSpans({ stage, kind: 'stage', generation: meta.generation, page: { offset: 0, limit: 1 } })[0];
      if (stage !== 5) return { title: STAGE_META[stage]!.fullLabel, status: spanStatus(latest) };
      const final = ledger.listSafePointHistory().find(({ activeLine, point }) => activeLine && point.name === 'final')?.point;
      const verified = ledger.listSafePointHistory().find(({ activeLine, point }) => activeLine && point.name === 'verified')?.point;
      const finalTreeOid = (final ?? verified)?.treeOid ?? '';
      const sessionId = ledger.getOwnerSessionId();
      const assurance = evaluateRunAssurance({
        finalTreeOid,
        verificationProfileId: sessionId ? ledger.getSession(sessionId)?.configuration?.verificationProfileId : undefined,
        gateResults: finalTreeOid ? ledger.listEffectiveGateResults(meta.generation, finalTreeOid).map(gate => ({ ...gate, tier: 3 })) : [],
        obligations: ledger.listObligations(),
        unitCertificates: ledger.listUnits().flatMap(unit => unit.cert ? [unit.cert] : []),
        safePoints: ledger.listSafePointHistory().filter(entry => entry.activeLine).map(entry => entry.point),
      });
      return {
        title: STAGE_META[stage]!.fullLabel, status: spanStatus(latest),
        summary: { assuranceLevel: assurance.level, assuranceReasons: assurance.reasons, obligationClosed: assurance.closure.closed },
      };
    }
    case 'session': {
      const session = ledger.getSession(id);
      return {
        title: `Session ${id}`, session, status: session?.exitStatus === 'running' ? 'liveness unknown' : session?.exitStatus,
        summary: { durationMs: session?.endedAt ? Math.max(0, Date.parse(session.endedAt) - Date.parse(session.startedAt)) : undefined },
      };
    }
    case 'safe-point': {
      const point = ledger.getHistoricalSafePoint(id);
      return { title: point?.name ?? `Safe point ${id}`, safePoint: point };
    }
    case 'invocation': {
      const inv = ledger.getInvocation(id);
      return { title: inv ? `${inv.role} · Stage ${inv.stage}` : `Invocation ${id}`, status: inv?.status === 'pending' ? 'unknown' : inv?.status,
        subtitle: inv?.model, summary: { attemptId: inv?.attemptId, spanId: inv?.spanId, unitId: inv?.unitId, taskId: inv?.taskId } };
    }
  }
}

function selectRows(ledger: RunLedger, meta: RunMetaRow, kind: InspectionEntityKind, id: string, scope: Scope, options: EntityInspectionOptions, page?: LedgerPage) {
  const generation = options.includePriorGenerations === false ? meta.generation : undefined;
  const invocation = kind === 'invocation' ? ledger.getInvocation(id) : undefined;
  const point = kind === 'safe-point' ? ledger.getHistoricalSafePoint(id) : undefined;
  const spans = invocation?.spanId ? ledger.listSpans({ spanId: invocation.spanId })
    : scope.spans ? ledger.listSpans({ ...scope.spans, generation, page }) : [];
  const invocations = invocation ? [invocation] : scope.invocations ? ledger.listInvocations({ ...scope.invocations, generation, page })
    : kind === 'task' ? spans.flatMap(span => ledger.listInvocations({ spanId: span.spanId, page })) : [];
  const attempts = scope.attempts ? ledger.listAttempts({ ...scope.attempts, generation, page }) : [];
  const gates = point ? ledger.listGateResults({ treeOid: point.treeOid, generation: point.generation, page })
    : scope.gates ? ledger.listGateResults({ ...scope.gates, generation, page }) : [];
  return { invocations, attempts, gates, spans };
}

export async function loadEntityInspection(
  stateDir: string, kind: InspectionEntityKind, id: string, options: EntityInspectionOptions = {},
): Promise<EntityInspectionPayload> {
  return loadInspection(stateDir, kind, id, options, false);
}

export async function loadExportInspection(stateDir: string, kind: InspectionEntityKind, id: string): Promise<EntityInspectionPayload> {
  return loadInspection(stateDir, kind, id, { includeEvidence: false }, true);
}

async function loadInspection(
  stateDir: string, kind: InspectionEntityKind, id: string, options: EntityInspectionOptions, all: boolean,
): Promise<EntityInspectionPayload> {
  const scope = entityScope(kind, id);
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  const offset = Math.max(0, options.offset ?? 0);
  const page = all ? undefined : { limit: limit + 1, offset };
  const { availability, data } = readRunLedger(join(stateDir, 'run.db'), (ledger, meta) => {
    const raw = selectRows(ledger, meta, kind, id, scope, options, page);
    const trim = <T>(list: readonly T[]) => all ? list : list.slice(0, limit);
    const invocations = trim(raw.invocations).map(mapLedgerInvocation);
    const attempts = trim(raw.attempts).map(mapLedgerAttempt);
    const spans = trim(raw.spans);
    const gates = trim(raw.gates).map(mapLedgerGate);
    const selected = options.invocationId ?? (kind === 'invocation' ? id : invocations[0]?.id);
    const locator = selected === undefined ? undefined : raw.invocations.find(row => row.id === selected)?.transcriptPath;
    const facts: Facts = {
      kind, id, title: `${kind} ${id}`, runId: meta.runId, revision: ledger.getRevision()?.revision, currentGeneration: meta.generation,
      ...describeEntity(ledger, meta, kind, id, scope),
      invocations, attempts, gates, spans, selectedInvocationId: selected,
      breakdown: kind === 'unit' ? computeUnitBreakdown(invocations, gates, spans) : undefined,
      nextOffset: !all && Object.values(raw).some(list => list.length > limit) ? offset + limit : undefined,
      trace: buildChronologicalTrace({ invocations, attempts, gates, spans }),
    };
    return { facts, locator };
  });
  throwIfLedgerFailed(availability);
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
