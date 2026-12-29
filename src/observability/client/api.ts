import type { GuidanceRecord, GuidanceScope, Stop } from '../../contracts.ts';
import type { CheckpointRecord } from '../../state/store.ts';
import type {
  ConfigDocument,
  ControlStateResponse,
  PreflightSummary,
  RetryPreview,
  TaskCodeFileResponse,
  TaskCodePayload,
} from '../model.ts';
import {
  isCheckpointRecord,
  isConfigDocument,
  isControlStateResponse,
  isGuidanceRecord,
  isPreflightSummary,
  isRetryPreview,
  isTaskCodeFileResponse,
  isTaskCodePayload,
} from './validation.ts';

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const parsed: unknown = await res.json();
    if (typeof parsed === 'object' && parsed !== null && 'error' in parsed && typeof parsed.error === 'string') {
      return parsed.error;
    }
  } catch {
    return `Request failed (HTTP ${res.status})`;
  }
  return `Request failed (HTTP ${res.status})`;
}

async function parseJson<T>(res: Response, guard: (value: unknown) => value is T, path: string): Promise<T> {
  const parsed: unknown = await res.json();
  if (!guard(parsed)) throw new Error(`Invalid response payload from ${path}`);
  return parsed;
}

export interface ControlClient {
  config(): Promise<ConfigDocument>;
  preflight(skipIndex?: boolean): Promise<PreflightSummary>;
  start(until?: Stop): Promise<ControlStateResponse>;
  resume(until?: Stop): Promise<ControlStateResponse>;
  cancel(): Promise<ControlStateResponse>;
  previewRetry(target: string): Promise<RetryPreview>;
  retry(
    target: string,
    options: { readonly until?: Stop; readonly model?: string; readonly guidance?: readonly string[] },
  ): Promise<ControlStateResponse>;
  replan(
    unitId: string,
    options: { readonly reason?: string; readonly guidance?: readonly string[] },
  ): Promise<ControlStateResponse>;
  addGuidance(input: {
    readonly scope: GuidanceScope;
    readonly targetId?: string | null;
    readonly body: string;
  }): Promise<GuidanceRecord>;
  toggleGuidance(id: number, active: boolean): Promise<GuidanceRecord>;
  exportRef(source: string, ref: string, expected?: string): Promise<CheckpointRecord>;
  taskCode(taskId: string): Promise<TaskCodePayload>;
  taskCodeFile(taskId: string, side: 'source' | 'target', filePath: string): Promise<TaskCodeFileResponse>;
}

export function createControlClient(token: string): ControlClient {
  const post = async <T>(
    path: string,
    body: unknown,
    guard: (value: unknown) => value is T,
  ): Promise<T> => {
    const res = await fetch(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-raa-token': token,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await readErrorMessage(res));
    return parseJson(res, guard, path);
  };

  const get = async <T>(path: string, guard: (value: unknown) => value is T): Promise<T> => {
    const res = await fetch(path);
    if (!res.ok) throw new Error(await readErrorMessage(res));
    return parseJson(res, guard, path);
  };

  return {
    config: () => get('/api/config', isConfigDocument),
    preflight: skipIndex => post('/api/preflight', skipIndex !== undefined ? { skipIndex } : {}, isPreflightSummary),
    start: until => post('/api/run', until ? { until } : {}, isControlStateResponse),
    resume: until => post('/api/resume', until ? { until } : {}, isControlStateResponse),
    cancel: () => post('/api/cancel', {}, isControlStateResponse),
    previewRetry: target => post('/api/retry/preview', { target }, isRetryPreview),
    retry: (target, options) => post('/api/retry', {
      target,
      ...(options.until ? { until: options.until } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.guidance?.length ? { guidance: options.guidance } : {}),
    }, isControlStateResponse),
    replan: (unitId, options) => post('/api/replan', {
      unitId,
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.guidance?.length ? { guidance: options.guidance } : {}),
    }, isControlStateResponse),
    addGuidance: input => post('/api/guidance', input, isGuidanceRecord),
    toggleGuidance: (id, active) => post(`/api/guidance/${id}/toggle`, { active }, isGuidanceRecord),
    exportRef: (source, ref, expected) => post('/api/export', {
      source,
      ref,
      ...(expected ? { expected } : {}),
    }, isCheckpointRecord),
    taskCode: taskId => get(`/api/task/${encodeURIComponent(taskId)}/code`, isTaskCodePayload),
    taskCodeFile: (taskId, side, filePath) => get(
      `/api/task/${encodeURIComponent(taskId)}/file?side=${encodeURIComponent(side)}&path=${encodeURIComponent(filePath)}`,
      isTaskCodeFileResponse,
    ),
  };
}
