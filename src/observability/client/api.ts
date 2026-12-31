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
  readonly config: () => Promise<ConfigDocument>;
  readonly preflight: (skipIndex?: boolean) => Promise<PreflightSummary>;
  readonly start: (until?: Stop) => Promise<ControlStateResponse>;
  readonly resume: (until?: Stop) => Promise<ControlStateResponse>;
  readonly cancel: () => Promise<ControlStateResponse>;
  readonly previewRetry: (target: string) => Promise<RetryPreview>;
  readonly retry: (
    target: string,
    options: { readonly until?: Stop; readonly model?: string; readonly guidance?: readonly string[] },
  ) => Promise<ControlStateResponse>;
  readonly replan: (
    unitId: string,
    options: { readonly reason?: string; readonly guidance?: readonly string[] },
  ) => Promise<ControlStateResponse>;
  readonly addGuidance: (input: {
    readonly scope: GuidanceScope;
    readonly targetId?: string | null;
    readonly body: string;
  }) => Promise<GuidanceRecord>;
  readonly toggleGuidance: (id: number, active: boolean) => Promise<GuidanceRecord>;
  readonly exportRef: (source: string, ref: string, expected?: string) => Promise<CheckpointRecord>;
  readonly taskCode: (taskId: string) => Promise<TaskCodePayload>;
  readonly taskCodeFile: (taskId: string, side: 'source' | 'target', filePath: string) => Promise<TaskCodeFileResponse>;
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
    return res.json();
  };

  const get = async <T>(path: string): Promise<T> => {
    const res = await fetch(path);
    if (!res.ok) throw new Error(await readErrorMessage(res));
    return res.json();
  };

  return {
    config: () => get('/api/config'),
    preflight: skipIndex => post('/api/preflight', skipIndex !== undefined ? { skipIndex } : {}),
    start: until => post('/api/run', until ? { until } : {}),
    resume: until => post('/api/resume', until ? { until } : {}),
    cancel: () => post('/api/cancel'),
    previewRetry: target => post('/api/retry/preview', { target }),
    retry: (target, options) => post('/api/retry', {
      target,
      ...(options.until ? { until: options.until } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.guidance?.length ? { guidance: options.guidance } : {}),
    }),
    replan: (unitId, options) => post('/api/replan', {
      unitId,
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.guidance?.length ? { guidance: options.guidance } : {}),
    }),
    addGuidance: input => post('/api/guidance', input),
    toggleGuidance: (id, active) => post(`/api/guidance/${id}/toggle`, { active }),
    exportRef: (source, ref, expected) => post('/api/export', {
      source,
      ref,
      ...(expected ? { expected } : {}),
    }),
    taskCode: taskId => get(`/api/task/${encodeURIComponent(taskId)}/code`),
    taskCodeFile: (taskId, side, filePath) => get(
      `/api/task/${encodeURIComponent(taskId)}/file?side=${encodeURIComponent(side)}&path=${encodeURIComponent(filePath)}`,
    ),
  };
}
