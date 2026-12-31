import { readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { probeAdvisoryLock } from '../advisory-lock.ts';
import { checkNameSchema, type CheckName } from '../contracts.ts';
import { atomicWriteFileSync } from '../fs.ts';
import { errorCode } from '../platform.ts';

const sessionLockPath = (runDbFile: string) => join(dirname(runDbFile), 'session.lock');
const liveStatusPath = (runDbFile: string) => join(dirname(runDbFile), 'live.json');

export type LivePhase = 'starting' | 'indexing' | 'planning' | 'scaffolding' | 'executing' | 'finalizing' | 'recovery' | 'finishing';

export interface LiveStatus {
  readonly phase: LivePhase;
  readonly detail?: string;
  readonly check?: CheckName;
  readonly runId: string;
  readonly session: string;
  readonly started: number;
  readonly updated: number;
  readonly pid: number;
}

export interface LiveObservation {
  readonly active: boolean | undefined;
  readonly status: LiveStatus | null;
}

export interface LiveSession {
  report(activity: { readonly phase: LivePhase; readonly detail?: string; readonly check?: CheckName }): void;
  close(): void;
}

const liveStatusSchema = z.strictObject({
  runId: z.string().min(1),
  session: z.string().min(1),
  phase: z.enum(['starting', 'indexing', 'planning', 'scaffolding', 'executing', 'finalizing', 'recovery', 'finishing']),
  detail: z.string().optional(),
  check: checkNameSchema.optional(),
  started: z.number(),
  updated: z.number(),
  pid: z.number(),
});

function probeSessionLock(runDbFile: string): boolean | undefined {
  return probeAdvisoryLock(sessionLockPath(runDbFile));
}

export function openLiveSession(
  runDbFile: string,
  identity: { readonly runId: string; readonly session: string; readonly started?: number; readonly pid?: number },
): LiveSession {
  const started = identity.started ?? Date.now();
  const pid = identity.pid ?? process.pid;
  const target = liveStatusPath(runDbFile);
  return {
    report(activity) {
      const payload: LiveStatus = {
        ...activity,
        runId: identity.runId,
        session: identity.session,
        started,
        updated: Date.now(),
        pid,
      };
      try {
        atomicWriteFileSync(target, JSON.stringify(payload));
      } catch (error) {
        process.emitWarning(`Failed to update live status: ${String(error)}`, { code: 'RAA_LIVE_STATUS' });
      }
    },
    close() {
      rmSync(target, { force: true });
    },
  };
}

export function readLiveObservation(
  runDbFile: string,
  expected: { readonly runId: string; readonly owner: string | null },
): LiveObservation {
  const active = probeSessionLock(runDbFile);
  if (active !== true || expected.owner === null) return { active, status: null };
  let raw: string;
  try {
    raw = readFileSync(liveStatusPath(runDbFile), 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { active, status: null };
    throw error;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return { active, status: null };
    throw error;
  }
  const parsed = liveStatusSchema.safeParse(decoded);
  if (!parsed.success) return { active, status: null };
  if (parsed.data.runId !== expected.runId || parsed.data.session !== expected.owner) {
    return { active, status: null };
  }
  return { active, status: parsed.data };
}
