import type { GuidanceRecord, GuidanceScope, Stop } from '../../contracts.ts';
import type { CheckpointRecord } from '../../state/store.ts';
import type {
  ControlStateResponse,
  PreflightSummary,
  RetryPreview,
  TaskCodeFileResponse,
  TaskCodePayload,
} from '../model.ts';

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

export interface ControlClient {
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
  const post = async <T>(path: string, body: unknown = {}): Promise<T> => {
    const res = await fetch(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-raa-token': token,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await readErrorMessage(res));
    return await res.json() as T;
  };

  const get = async <T>(path: string): Promise<T> => {
    const res = await fetch(path);
    if (!res.ok) throw new Error(await readErrorMessage(res));
    return await res.json() as T;
  };

  return {
    preflight: skipIndex => post<PreflightSummary>('/api/preflight', skipIndex !== undefined ? { skipIndex } : {}),
    start: until => post<ControlStateResponse>('/api/run', until ? { until } : {}),
    resume: until => post<ControlStateResponse>('/api/resume', until ? { until } : {}),
    cancel: () => post<ControlStateResponse>('/api/cancel', {}),
    previewRetry: target => post<RetryPreview>('/api/retry/preview', { target }),
    retry: (target, options) => post<ControlStateResponse>('/api/retry', {
      target,
      ...(options.until ? { until: options.until } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.guidance?.length ? { guidance: options.guidance } : {}),
    }),
    replan: (unitId, options) => post<ControlStateResponse>('/api/replan', {
      unitId,
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.guidance?.length ? { guidance: options.guidance } : {}),
    }),
    addGuidance: input => post<GuidanceRecord>('/api/guidance', input),
    toggleGuidance: (id, active) => post<GuidanceRecord>(`/api/guidance/${id}/toggle`, { active }),
    exportRef: (source, ref, expected) => post<CheckpointRecord>('/api/export', {
      source,
      ref,
      ...(expected ? { expected } : {}),
    }),
    taskCode: taskId => get<TaskCodePayload>(`/api/task/${encodeURIComponent(taskId)}/code`),
    taskCodeFile: (taskId, side, filePath) => get<TaskCodeFileResponse>(
      `/api/task/${encodeURIComponent(taskId)}/file?side=${encodeURIComponent(side)}&path=${encodeURIComponent(filePath)}`,
    ),
  };
}
