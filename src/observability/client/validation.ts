import type { SourceOverview } from '../../contracts.ts';
import type { DashboardSnapshot } from '../model.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isDashboardSnapshot(value: unknown): value is DashboardSnapshot {
  return isRecord(value)
    && typeof value.availability === 'string'
    && isRecord(value.live)
    && typeof value.live.active === 'boolean'
    && (value.live.check === undefined || value.live.check === null || typeof value.live.check === 'string')
    && isRecord(value.setup)
    && Array.isArray(value.setup.steps)
    && isRecord(value.finalization)
    && Array.isArray(value.finalization.steps)
    && Array.isArray(value.units)
    && Array.isArray(value.tasks)
    && Array.isArray(value.guidance)
    && Array.isArray(value.attempts)
    && Array.isArray(value.checkpoints)
    && Array.isArray(value.events)
    && isRecord(value.totals);
}

export function isSourceOverview(value: unknown): value is SourceOverview {
  return isRecord(value)
    && isRecord(value.files)
    && Array.isArray(value.entryPoints)
    && isRecord(value.declarations)
    && Array.isArray(value.modules)
    && Array.isArray(value.cycles)
    && Array.isArray(value.seams)
    && Array.isArray(value.unresolved);
}
