import type { Stage4ProgressView } from '../progress.js';

type RoundInput = Pick<Stage4ProgressView, 'currentRound' | 'maxRounds' | 'currentSessionRound' | 'rounds'>;

export function formatStage4StepperRoundLabel(s4: RoundInput): string {
  const currentRound = s4.currentRound || 0;
  if (currentRound <= 0) return 'init';
  const maxRounds = s4.maxRounds;
  const sessionRound = s4.currentSessionRound;
  const sessions = new Set<string | number>();
  for (const r of s4.rounds ?? []) {
    if (r.scopeId && r.scopeId !== 'verified' && r.scopeId !== 'oracle') continue;
    if (r.sessionId) sessions.add(r.sessionId);
    else if (r.sessionIndex !== undefined) sessions.add(r.sessionIndex);
  }
  if (maxRounds === undefined) return sessionRound !== undefined && currentRound > sessionRound
    ? `R${currentRound} · S${sessionRound}` : `R${currentRound}`;
  if (sessionRound !== undefined && currentRound > sessionRound) return `R${currentRound} · S${sessionRound}/${maxRounds}`;
  if (sessions.size > 1 || currentRound > maxRounds) {
    return sessionRound !== undefined && sessionRound <= maxRounds
      ? `R${currentRound} · S${sessionRound}/${maxRounds}` : `R${currentRound}`;
  }
  return `R${currentRound}/${maxRounds}`;
}

export function formatStage4RoundPillLabel(s4: RoundInput): string {
  const currentRound = s4.currentRound || 0;
  const maxRounds = s4.maxRounds;
  const sessionRound = s4.currentSessionRound;
  const sessions = new Set<string | number>();
  for (const r of s4.rounds ?? []) {
    if (r.scopeId && r.scopeId !== 'verified' && r.scopeId !== 'oracle') continue;
    if (r.sessionId) sessions.add(r.sessionId);
    else if (r.sessionIndex !== undefined) sessions.add(r.sessionIndex);
  }
  if (maxRounds === undefined) {
    if (currentRound <= 0) return 'Starting…';
    return sessionRound !== undefined && currentRound > sessionRound
      ? `Round ${currentRound} · session ${sessionRound}` : `Round ${currentRound}`;
  }
  if (sessionRound !== undefined && currentRound > sessionRound) return `Round ${currentRound} · session ${sessionRound}/${maxRounds}`;
  if (sessions.size > 1 || currentRound > maxRounds) {
    return sessionRound !== undefined && sessionRound <= maxRounds
      ? `Round ${currentRound} · session ${sessionRound}/${maxRounds}` : `Round ${currentRound} (budget ${maxRounds}/session)`;
  }
  return `Round ${currentRound} / ${maxRounds}`;
}

/** Serialize only standalone, dependency-free functions for the offline browser script. */
export function serializeConvergenceFunctions(functions: readonly ((...args: never[]) => unknown)[]): string {
  return functions.map((fn) => fn.toString().split('\n').map((line) => `    ${line}`).join('\n')).join('\n');
}
