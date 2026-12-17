import { join } from 'node:path';
import { StaleReadCursorError } from '../workspace/ledger/read-cursor.js';
import type { ReadPage } from '../workspace/ledger/read-types.js';
import { readRunInvalidation } from './ledger-availability.js';
import { loadExportInspection } from './inspector/detail.js';
import type { EntityInspectionPayload, InspectionEntityKind } from './inspector/types.js';
import type { ProgressSnapshot, Stage4ProgressView } from './progress-types.js';
import { mergeHistoryPage, mergeInspectionPage, mergeTimelinePage } from './projector/merge-pages.js';
import { loadConvergenceExportOverview, loadConvergencePayload } from './projector/recorded-stages.js';
import { loadTimelineUnitSpans } from './projector/history-projection.js';
import { loadHistoryPayload, loadTimelinePayload, projectRunStateWithAvailability } from './run-state-projector.js';
import { renderMigrationVisualizerHtml } from './visualizer-html.js';

const MAX_EXPORT_BYTES = 50 * 1024 * 1024;
const EXPORT_PAGE_SIZE = 25;
const limitError = () => new Error('Visualization export exceeds 50 MiB. Use the live visualizer to inspect this run.');

export async function exportRecordedVisualization(snapshot: ProgressSnapshot, stateDir?: string): Promise<string> {
  if (Buffer.byteLength(JSON.stringify(snapshot)) > MAX_EXPORT_BYTES) throw limitError();
  let html: string;
  if (!stateDir || snapshot.revision === undefined) {
    html = await renderMigrationVisualizerHtml(snapshot);
  } else {
    const directory = stateDir;
    const changed = () => new Error('Run changed while exporting the visualization. Retry the export when the run is paused or complete.');
    const requireRevision = (value: { readonly runId?: string; readonly revision?: number } | undefined) => {
      if (value?.runId !== snapshot.runId || value?.revision !== snapshot.revision) throw changed();
    };
    const checkRevision = () => {
      const current = readRunInvalidation(join(stateDir, 'run.db'));
      if (current.state !== 'ready') throw changed();
      requireRevision(current);
    };
    checkRevision();
    const { snapshot: graph, ledger } = await projectRunStateWithAvailability(stateDir, { fallbackProjectName: snapshot.projectName });
    if (ledger.state === 'unreadable' || ledger.state === 'unsupported') throw ledger.error;
    requireRevision(graph);
    if (!graph) throw changed();
    let bytes = 0;
    const charge = (value: unknown) => {
      bytes += Buffer.byteLength(JSON.stringify(value));
      if (bytes > MAX_EXPORT_BYTES) throw limitError();
    };
    charge({ ...graph, stage4: undefined, stage5: undefined, sessions: undefined, safePoints: undefined });
    async function readPage<T extends { readonly runId?: string; readonly revision?: number }>(load: () => Promise<T>): Promise<T> {
      try {
        const page = await load();
        requireRevision(page);
        return page;
      } catch (error) {
        if (error instanceof StaleReadCursorError) throw changed();
        throw error;
      }
    }
    async function collect<T extends { readonly runId?: string; readonly revision?: number; readonly nextCursor?: string }>(
      load: (page: ReadPage) => Promise<T>,
      merge: (previous: T, next: T) => T,
      additions: (page: T) => unknown,
    ): Promise<T> {
      let result = await readPage(() => load({ limit: EXPORT_PAGE_SIZE }));
      charge(result);
      while (result.nextCursor !== undefined) {
        const page = await readPage(() => load({ limit: EXPORT_PAGE_SIZE, cursor: result.nextCursor }));
        charge(additions(page));
        result = merge(result, page);
      }
      return result;
    }
    async function exportRounds(stage: 4 | 5, history: Awaited<ReturnType<typeof loadHistoryPayload>>): Promise<Stage4ProgressView | undefined> {
      const { view: summary } = await readPage(() => loadConvergenceExportOverview(directory, stage, history.obligations.items));
      if (!summary) return undefined;
      charge(summary);
      let rounds: Stage4ProgressView['rounds'] = [];
      let cursor = summary.nextRoundCursor;
      while (cursor !== undefined) {
        const page = await readPage(() => loadConvergencePayload(directory, stage, { limit: EXPORT_PAGE_SIZE, cursor }, true));
        charge(page.rounds);
        rounds = [...page.rounds, ...rounds];
        cursor = page.nextRoundCursor;
      }
      return { ...summary, rounds, nextRoundCursor: undefined };
    }
    const timelineInitial = await collect(page => loadTimelinePayload(stateDir, {}, page, true), mergeTimelinePage,
      page => [page.units, page.sessions, page.pauseGaps]);
    const timelineUnits: (typeof timelineInitial.units)[number][] = [];
    for (const { nextSpanCursor, ...unit } of timelineInitial.units) {
      const spans = [...unit.spans];
      let cursor = nextSpanCursor;
      while (cursor !== undefined) {
        const page = await readPage(() => loadTimelineUnitSpans(directory, unit.unitId, { limit: EXPORT_PAGE_SIZE, cursor }));
        charge(page.spans);
        spans.push(...page.spans);
        cursor = page.nextCursor;
      }
      timelineUnits.push({ ...unit, spans });
    }
    const timeline = { ...timelineInitial, units: timelineUnits };
    const history = await collect(page => loadHistoryPayload(stateDir, {}, page), mergeHistoryPage,
      page => [page.invocations, page.failures, page.sessions, page.safePoints, page.recoveries, page.generations, page.obligations.items]);
    const complete: ProgressSnapshot = {
      ...graph,
      sessions: history.sessions,
      safePoints: history.safePoints,
      stage4: await exportRounds(4, history),
      stage5: await exportRounds(5, history),
    };
    bytes = Buffer.byteLength(JSON.stringify(complete)) + Buffer.byteLength(JSON.stringify({ timeline, history }));
    if (bytes > MAX_EXPORT_BYTES) throw limitError();
    const entities: [InspectionEntityKind, string][] = [
      ...[0, 1, 2, 3, 4, 5].map((stage): [InspectionEntityKind, string] => ['stage', String(stage)]),
      ...complete.units.map((unit): [InspectionEntityKind, string] => ['unit', unit.unitId]),
      ...complete.tasks.map((task): [InspectionEntityKind, string] => ['task', task.taskId]),
      ...history.sessions.map((session): [InspectionEntityKind, string] => ['session', session.sessionId]),
      ...history.invocations.map((inv): [InspectionEntityKind, string] => ['invocation', inv.id]),
      ...[...history.invocations, ...history.failures, ...history.obligations.items].flatMap((record): [InspectionEntityKind, string][] =>
        record.unitId === undefined ? [] : [['unit', record.unitId]]),
      ...[...history.invocations, ...history.failures].flatMap((record): [InspectionEntityKind, string][] =>
        record.taskId === undefined ? [] : [['task', record.taskId]]),
      ...history.safePoints.flatMap((point): [InspectionEntityKind, string][] => point.id ? [['safe-point', point.id]] : []),
      ...[...(complete.stage4?.rounds ?? []), ...(complete.stage5?.rounds ?? [])]
        .flatMap((round): [InspectionEntityKind, string][] => round.id ? [['round', round.id]] : []),
      ...Object.keys(complete.lifecycleTasks ?? {}).map((id): [InspectionEntityKind, string] => ['task', id]),
    ];
    const inspections: Record<string, EntityInspectionPayload> = {};
    for (const [kind, id] of entities) {
      const key = JSON.stringify([kind, id]);
      if (Object.hasOwn(inspections, key)) continue;
      const detail = await collect(page => loadExportInspection(stateDir, kind, id, page), mergeInspectionPage,
        page => [page.invocations, page.attempts, page.gates, page.spans, page.obligations, page.trace]);
      inspections[key] = detail;
    }
    checkRevision();
    html = await renderMigrationVisualizerHtml(complete, { offlineViews: { history, timeline, inspections } });
  }
  if (Buffer.byteLength(html) > MAX_EXPORT_BYTES) throw limitError();
  return html;
}
