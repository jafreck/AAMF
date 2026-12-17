import { join } from 'node:path';
import { readRunInvalidation } from './ledger-availability.js';
import { loadEntityInspection } from './inspector/detail.js';
import { buildChronologicalTrace } from './inspector/invocations.js';
import { loadConvergenceExportOverview, loadConvergencePayload, loadTimelineUnitSpans } from './projector/history-projection.js';
import type { HistoryPayload, TimelinePayload } from './projector/types.js';
import type { EntityInspectionPayload, InspectionEntityKind } from './inspector/types.js';
import type { ProgressSnapshot, Stage4RoundView } from './progress-types.js';
import { loadHistoryPayload, loadTimelinePayload } from './run-state-projector.js';
import { renderMigrationVisualizerHtml } from './visualizer-html.js';

const MAX_EXPORT_BYTES = 50 * 1024 * 1024;
const EXPORT_PAGE_SIZE = 100;
const limitError = () => new Error('Visualization export exceeds 50 MiB. Use the live visualizer to inspect this run.');
const changedError = () => new Error('Run changed while exporting the visualization. Retry the export when the run is paused or complete.');
type RecordedPage = { readonly runId?: string; readonly revision?: number; readonly nextOffset?: number };

export async function exportRecordedVisualization(snapshot: ProgressSnapshot, stateDir?: string): Promise<string> {
  let bytes = 0;
  const reserve = (value: unknown) => {
    bytes += Buffer.byteLength(JSON.stringify(value));
    if (bytes > MAX_EXPORT_BYTES) throw limitError();
  };
  let html: string;
  if (!stateDir || snapshot.revision === undefined) {
    reserve(snapshot);
    html = await renderMigrationVisualizerHtml(snapshot);
  } else {
    reserve({ ...snapshot, stage4: undefined, stage5: undefined, sessions: undefined, safePoints: undefined });
    const checkRevision = (page?: RecordedPage) => {
      if (!page || page.runId !== snapshot.runId || page.revision !== snapshot.revision) throw changedError();
    };
    const lastRevision = () => {
      const current = readRunInvalidation(join(stateDir, 'run.db'));
      checkRevision(current.state === 'ready' ? current : undefined);
    };
    async function* pages<T extends RecordedPage>(load: (offset: number) => Promise<T>): AsyncGenerator<T> {
      let offset: number | undefined = 0;
      while (offset !== undefined) {
        const page = await load(offset);
        checkRevision(page);
        yield page;
        offset = page.nextOffset;
      }
    }

    lastRevision();
    let timeline!: TimelinePayload;
    const units: TimelinePayload['units'][number][] = [];
    const sessions: TimelinePayload['sessions'][number][] = [];
    const pauses: TimelinePayload['pauseGaps'][number][] = [];
    for await (const page of pages(offset => loadTimelinePayload(stateDir, {}, { offset, limit: EXPORT_PAGE_SIZE }))) {
      if (!timeline) {
        timeline = { ...page, units, sessions, pauseGaps: pauses, nextOffset: undefined };
        reserve(timeline);
      }
      reserve(page.sessions);
      reserve(page.pauseGaps);
      sessions.push(...page.sessions);
      pauses.push(...page.pauseGaps);
      for (const row of page.units) {
        const { nextSpanOffset, ...unit } = row;
        reserve(unit);
        const spans = [...unit.spans];
        let next = nextSpanOffset;
        while (next !== undefined) {
          const section = await loadTimelineUnitSpans(stateDir, unit.unitId, { offset: next, limit: EXPORT_PAGE_SIZE });
          checkRevision(section);
          reserve(section.spans);
          spans.push(...section.spans);
          next = section.nextOffset;
        }
        units.push({ ...unit, spans });
      }
    }

    let history!: HistoryPayload;
    const obligations: HistoryPayload['obligations']['items'][number][] = [];
    const historyRows = { sessions: [] as HistoryPayload['sessions'][number][], safePoints: [] as HistoryPayload['safePoints'][number][],
      invocations: [] as HistoryPayload['invocations'][number][], failures: [] as HistoryPayload['failures'][number][],
      generations: [] as NonNullable<HistoryPayload['generations']>[number][], recoveries: [] as NonNullable<HistoryPayload['recoveries']>[number][] };
    for await (const page of pages(offset => loadHistoryPayload(stateDir, {}, { offset, limit: EXPORT_PAGE_SIZE }))) {
      if (!history) {
        history = { ...page, ...historyRows, obligations: { counts: page.obligations.counts, items: obligations }, nextOffset: undefined };
        reserve(history);
      }
      for (const items of [page.sessions, page.safePoints, page.invocations, page.failures, page.generations ?? [], page.recoveries ?? []]) reserve(items);
      reserve(page.obligations.items);
      obligations.push(...page.obligations.items);
      historyRows.sessions.push(...[...page.sessions].reverse());
      historyRows.safePoints.push(...[...page.safePoints].reverse());
      historyRows.invocations.push(...page.invocations);
      historyRows.failures.push(...page.failures);
      historyRows.generations.push(...[...(page.generations ?? [])].reverse());
      historyRows.recoveries.push(...[...(page.recoveries ?? [])].reverse());
    }
    historyRows.sessions.reverse();
    historyRows.safePoints.reverse();
    historyRows.generations.reverse();
    historyRows.recoveries.reverse();
    const convergence = async (stage: 4 | 5) => {
      const { view, ...marker } = await loadConvergenceExportOverview(stateDir, stage, history.obligations.items);
      checkRevision(marker);
      if (!view) return undefined;
      const rounds: Stage4RoundView[] = [];
      const result = { ...view, rounds, nextRoundOffset: undefined };
      reserve(result);
      let offset = view.nextRoundOffset;
      while (offset !== undefined) {
        const page = await loadConvergencePayload(stateDir, stage, { offset, limit: EXPORT_PAGE_SIZE });
        checkRevision(page);
        reserve(page.rounds);
        rounds.push(...[...page.rounds].reverse());
        offset = page.nextRoundOffset;
      }
      rounds.reverse();
      return result;
    };
    const stage4 = await convergence(4);
    const stage5 = await convergence(5);
    const entities: [InspectionEntityKind, string][] = [
      ...[0, 1, 2, 3, 4, 5].map((stage): [InspectionEntityKind, string] => ['stage', String(stage)]),
      ...snapshot.units.map((unit): [InspectionEntityKind, string] => ['unit', unit.unitId]),
      ...snapshot.tasks.map((task): [InspectionEntityKind, string] => ['task', task.taskId]),
      ...history.sessions.map((session): [InspectionEntityKind, string] => ['session', session.sessionId]),
      ...history.invocations.map((inv): [InspectionEntityKind, string] => ['invocation', inv.id]),
      ...history.safePoints.flatMap((point): [InspectionEntityKind, string][] => point.id ? [['safe-point', point.id]] : []),
      ...Object.keys(snapshot.lifecycleTasks ?? {}).map((id): [InspectionEntityKind, string] => ['task', id]),
    ];
    const inspections: Record<string, EntityInspectionPayload> = {};
    for (const [kind, id] of entities) {
      const unitObligations: NonNullable<EntityInspectionPayload['obligations']>[number][] = [];
      const merged = { invocations: [] as EntityInspectionPayload['invocations'][number][],
        attempts: [] as EntityInspectionPayload['attempts'][number][], gates: [] as EntityInspectionPayload['gates'][number][],
        spans: [] as NonNullable<EntityInspectionPayload['spans']>[number][] };
      let first!: EntityInspectionPayload;
      for await (const detail of pages(offset => loadEntityInspection(stateDir, kind, id, { includeEvidence: false, offset, limit: EXPORT_PAGE_SIZE }))) {
        if (!first) {
          first = { ...detail, ...merged, obligations: kind === 'unit' ? unitObligations : undefined, trace: [], nextOffset: undefined };
          reserve(first);
        }
        for (const items of [detail.invocations, detail.attempts, detail.gates, detail.spans, detail.obligations ?? []]) reserve(items);
        merged.invocations.push(...detail.invocations);
        merged.attempts.push(...detail.attempts);
        merged.gates.push(...detail.gates);
        merged.spans.push(...detail.spans);
        if (detail.obligations) unitObligations.push(...detail.obligations);
      }
      const trace = buildChronologicalTrace(merged);
      reserve(trace);
      inspections[JSON.stringify([kind, id])] = { ...first, trace };
    }
    lastRevision();
    reserve(history.sessions);
    reserve(history.safePoints);
    html = await renderMigrationVisualizerHtml({
      ...snapshot, stage4, stage5, sessions: history.sessions, safePoints: history.safePoints,
    }, { offlineViews: { history, timeline, inspections } });
  }
  if (Buffer.byteLength(html) > MAX_EXPORT_BYTES) throw limitError();
  return html;
}
