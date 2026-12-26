import { onTestFinished } from 'vitest';
import { recordCheckpoint, recordSource } from '../../src/state/checkpoints.ts';
import { completeStep, failStep, recordGateRuns, startStep } from '../../src/state/execution.ts';
import { claim, open } from '../../src/state/schema.ts';

export function fixture(file = ':memory:', config: unknown = {}) {
  const db = open(file);
  onTestFinished(() => db.close());
  const writer = claim(db, config);
  const base = { commit: 'init', tree: 'original' };
  recordSource(writer, { fingerprint: 'source', baseline: null });
  const initStep = startStep(writer, { stage: 0, kind: 'init', name: 'init', base });
  completeStep(writer, initStep.id, { result: base });
  const init = recordCheckpoint(writer, { name: 'init', stage: 0, revision: base, stepId: initStep.id });
  const rev = () => db.prepare('SELECT revision FROM runs').get()?.revision;
  function candidate(name: string, pass = true) {
    const revObj = { commit: name, tree: `${name}-tree` };
    const step = startStep(writer, { stage: 4, kind: 'verify', name, base });
    return {
      step,
      revision: revObj,
      check(passed = pass) {
        recordGateRuns(writer, step.id, 'workspace', [
          { name: 'test', passed, severity: 'hard', diagnostics: '', durationMs: 1 },
        ]);
        if (passed) completeStep(writer, step.id, { result: revObj });
        else failStep(writer, step.id, 'Gate failed', { result: revObj });
      },
    };
  }
  return { writer, db, rev, init, candidate };
}
