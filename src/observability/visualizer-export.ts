import { join } from 'node:path';
import { readRunInvalidation } from './ledger-availability.js';
import { loadExportInspection } from './inspector/detail.js';
import type { EntityInspectionPayload, InspectionEntityKind } from './inspector/types.js';
import type { ProgressSnapshot } from './progress-types.js';
import { loadHistoryPayload, loadTimelinePayload } from './run-state-projector.js';
import { renderMigrationVisualizerHtml } from './visualizer-html.js';

const MAX_EXPORT_BYTES = 50 * 1024 * 1024;
const limitError = () => new Error('Visualization export exceeds 50 MiB. Use the live visualizer to inspect this run.');

export async function exportRecordedVisualization(snapshot: ProgressSnapshot, stateDir?: string): Promise<string> {
  if (Buffer.byteLength(JSON.stringify(snapshot)) > MAX_EXPORT_BYTES) throw limitError();
  let html: string;
  if (!stateDir || snapshot.revision === undefined) {
    html = await renderMigrationVisualizerHtml(snapshot);
  } else {
    const checkRevision = () => {
      const current = readRunInvalidation(join(stateDir, 'run.db'));
      if (current.state !== 'ready' || current.runId !== snapshot.runId || current.revision !== snapshot.revision) {
        throw new Error('Run changed while exporting the visualization. Retry the export when the run is paused or complete.');
      }
    };
    checkRevision();
    const [timeline, history] = await Promise.all([loadTimelinePayload(stateDir), loadHistoryPayload(stateDir)]);
    const entities: [InspectionEntityKind, string][] = [
      ...[0, 1, 2, 3, 4, 5].map((stage): [InspectionEntityKind, string] => ['stage', String(stage)]),
      ...snapshot.units.map((unit): [InspectionEntityKind, string] => ['unit', unit.unitId]),
      ...snapshot.tasks.map((task): [InspectionEntityKind, string] => ['task', task.taskId]),
      ...history.sessions.map((session): [InspectionEntityKind, string] => ['session', session.sessionId]),
      ...history.invocations.map((inv): [InspectionEntityKind, string] => ['invocation', inv.id]),
      ...history.safePoints.flatMap((point): [InspectionEntityKind, string][] => point.id ? [['safe-point', point.id]] : []),
      ...Object.keys(snapshot.lifecycleTasks ?? {}).map((id): [InspectionEntityKind, string] => ['task', id]),
    ];
    let bytes = Buffer.byteLength(JSON.stringify({ timeline, history }));
    const inspections: Record<string, EntityInspectionPayload> = {};
    for (const [kind, id] of entities) {
      const detail = await loadExportInspection(stateDir, kind, id);
      bytes += Buffer.byteLength(JSON.stringify(detail));
      if (bytes > MAX_EXPORT_BYTES) throw limitError();
      inspections[JSON.stringify([kind, id])] = { ...detail, evidenceState: 'not-included' };
    }
    checkRevision();
    html = await renderMigrationVisualizerHtml(snapshot, { offlineViews: { history, timeline, inspections } });
  }
  if (Buffer.byteLength(html) > MAX_EXPORT_BYTES) throw limitError();
  return html;
}
