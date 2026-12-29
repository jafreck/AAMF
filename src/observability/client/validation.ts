import type { GuidanceRecord, SourceOverview } from '../../contracts.ts';
import type { CheckpointRecord } from '../../state/store.ts';
import type {
  CodeFileContent,
  ConfigDocument,
  ControlBootstrap,
  ControlStateResponse,
  DashboardSnapshot,
  PreflightSummary,
  RetryPreview,
  TaskCodeFileResponse,
  TaskCodePayload,
} from '../model.ts';

export type { ControlBootstrap };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isDashboardSnapshot(value: unknown): value is DashboardSnapshot {
  return isRecord(value)
    && typeof value.availability === 'string'
    && (value.run === null || isRecord(value.run))
    && isRecord(value.live)
    && typeof value.live.active === 'boolean'
    && (value.live.check === null || typeof value.live.check === 'string')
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

export function isControlStateResponse(value: unknown): value is ControlStateResponse {
  return isRecord(value)
    && (value.config === null || isRecord(value.config))
    && isRecord(value.status)
    && typeof value.status.writable === 'boolean'
    && typeof value.status.managedActive === 'boolean';
}

export function isControlBootstrap(value: unknown): value is ControlBootstrap {
  return isControlStateResponse(value)
    && 'token' in value
    && typeof value.token === 'string';
}

export function isConfigDocument(value: unknown): value is ConfigDocument {
  return isRecord(value)
    && (value.path === null || typeof value.path === 'string')
    && isRecord(value.config)
    && !Array.isArray(value.config);
}

export function isPreflightSummary(value: unknown): value is PreflightSummary {
  return isRecord(value) && typeof value.ok === 'boolean';
}

export function isRetryPreview(value: unknown): value is RetryPreview {
  return isRecord(value)
    && (value.targetKind === 'unit' || value.targetKind === 'task')
    && typeof value.unitId === 'string'
    && (value.taskId === null || typeof value.taskId === 'string')
    && Array.isArray(value.invalidatedUnits)
    && Array.isArray(value.invalidatedTasks)
    && Array.isArray(value.preservedUnits)
    && Array.isArray(value.preservedTasks);
}

export function isGuidanceRecord(value: unknown): value is GuidanceRecord {
  return isRecord(value)
    && typeof value.id === 'number'
    && typeof value.scope === 'string'
    && typeof value.body === 'string'
    && typeof value.active === 'boolean';
}

export function isCheckpointRecord(value: unknown): value is CheckpointRecord {
  return isRecord(value)
    && typeof value.name === 'string'
    && typeof value.commit === 'string'
    && typeof value.tree === 'string';
}

function isCodeFileContent(value: unknown): value is CodeFileContent {
  return isRecord(value)
    && typeof value.path === 'string'
    && (value.content === null || typeof value.content === 'string')
    && typeof value.missing === 'boolean'
    && typeof value.binary === 'boolean'
    && typeof value.truncated === 'boolean';
}

export function isTaskCodePayload(value: unknown): value is TaskCodePayload {
  return isRecord(value)
    && typeof value.taskId === 'string'
    && typeof value.unitId === 'string'
    && typeof value.status === 'string'
    && Array.isArray(value.sources)
    && Array.isArray(value.targets);
}

export function isTaskCodeFileResponse(value: unknown): value is TaskCodeFileResponse {
  return isRecord(value)
    && isCodeFileContent(value.file)
    && (value.diff === null || typeof value.diff === 'string');
}
