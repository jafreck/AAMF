import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import type { WideUnitModeThresholds } from '../analysis/index.js';
import { readJson } from '../util/fs.js';
import type { GraphLayoutTelemetry } from './graph-layout.js';
import type { ProgressSnapshot } from './progress-types.js';
import { buildPlanPreviewSnapshot, projectRunStateWithAvailability, type PlanPreviewFile, type PlanWideUnitOptions } from './run-state-projector.js';
import { throwIfLedgerFailed } from './ledger-availability.js';

export interface LoadSnapshotOptions {
  readonly maxConvergenceRounds?: number;
  readonly wideUnitThresholds?: WideUnitModeThresholds;
  readonly wideUnit?: WideUnitModeThresholds;
}

export { createWaitingSnapshot } from './projector/plan-preview.js';

export async function loadSnapshotFromPlanFile(
  planPath: string,
  projectName = 'migration',
  wideUnitThresholds?: PlanWideUnitOptions,
): Promise<ProgressSnapshot> {
  const resolvedPath = resolve(planPath);
  const raw = await readJson<PlanPreviewFile>(resolvedPath);
  return buildPlanPreviewSnapshot(raw, projectName, undefined, wideUnitThresholds);
}

/**
 * Load the latest authoritative `ProgressSnapshot` from an AAMF state directory
 * as the starting revision for an export (strictly read-only).
 */
export async function loadSnapshotFromStateDir(
  stateDir: string,
  fallbackProjectName = 'migration',
  options: LoadSnapshotOptions = {},
): Promise<ProgressSnapshot | undefined> {
  const result = await projectRunStateWithAvailability(stateDir, {
    ...options,
    fallbackProjectName,
  });
  throwIfLedgerFailed(result.ledger);
  return result.snapshot;
}

/**
 * Best-effort cross-platform browser launcher for `aamf visualize --open`.
 */
export function openVisualizerInBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  spawnFn: typeof spawn = spawn,
): boolean {
  try {
    const [cmd, args]: [string, string[]] =
      platform === 'darwin'
        ? ['open', [url]]
        : platform === 'win32'
          ? ['cmd', ['/c', 'start', '', url]]
          : ['xdg-open', [url]];
    const child = spawnFn(cmd, args, {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function buildTelemetryFromSnapshot(
  snapshot: ProgressSnapshot,
): GraphLayoutTelemetry | undefined {
  if (!snapshot.taskTelemetry && !snapshot.unitTelemetry) return undefined;
  return {
    ...(snapshot.taskTelemetry !== undefined ? { tasks: snapshot.taskTelemetry } : {}),
    ...(snapshot.unitTelemetry !== undefined ? { units: snapshot.unitTelemetry } : {}),
  };
}
export function writeSseFrame(client: { write(frame: string): boolean; destroy(): unknown }, frame: string): boolean {
  if (client.write(frame)) return true;
  client.destroy();
  return false;
}
