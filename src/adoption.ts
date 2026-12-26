import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { isBuildArtifact, isSharedPath, language } from './languages/index.ts';
import type { Services } from './migration/services.ts';
import {
  activePlan,
  hasCheckpoint,
  latestCheckpoint,
  type CheckpointRecord,
} from './state/checkpoints.ts';
import { completeStep, failStep, recordGateRuns, startStep } from './state/execution.ts';
import { recordAdoption } from './state/operator.ts';

export interface Adoption { adopt: string; message?: string }

function input(value: string) {
  if (value.includes('\n')) return { diff: value };
  return existsSync(value) ? { patch: resolve(value) } : { commit: value };
}

export async function adopt(s: Services, action: Adoption, signal: AbortSignal): Promise<CheckpointRecord> {
  const { writer, git, spec } = s;
  const { db, generation } = writer;
  const currentPlan = activePlan(db, generation);
  if (!currentPlan) throw new Error('Adoption requires an active plan');
  const { plan } = currentPlan;
  const base = latestCheckpoint(db, generation);
  if (!base) throw new Error('Adoption requires an existing checkpoint');
  if (plan.units.some(unit => !hasCheckpoint(db, `unit:${unit.id}`, generation))) {
    throw new Error('Adoption requires all Stage 3 units to be published; resume to the last unit first');
  }
  const pack = language(spec, spec.target.language);
  const reserved = new Set([
    ...plan.finalization.tests,
    ...plan.finalization.documentation,
    ...spec.source.assets.map(asset => asset.targetPath ?? asset.path),
  ]);
  const entries = await git.entries(base);
  const paths = new Set([
    ...plan.units.flatMap(u => u.tasks.flatMap(t => t.paths)),
    ...plan.units.flatMap(u => [...entries.keys()].filter(file =>
      (u.root === '.' || file === u.root || file.startsWith(`${u.root}/`))
      && pack.extensions.some(ext => file.endsWith(ext))
      && isSharedPath(pack, u.root, file))),
  ].filter(file => !reserved.has(file) && !isBuildArtifact(pack, file)));

  const candidate = await git.adopt(base, input(action.adopt), [...paths]);
  if (candidate.tree === base.tree) throw new Error('Operator change makes no edits to the current head');
  await git.pin(candidate);
  signal.throwIfAborted();

  const scope = await git.changed(base, candidate);
  if (!scope.length || scope.some(file => !paths.has(file))) {
    throw new Error('Change outside authorized adoption scope');
  }

  const adoptStep = startStep(writer, {
    stage: 4,
    kind: 'adopt',
    name: 'adopt',
    base,
  });

  try {
    await git.checkout(candidate, async cwd => {
      for (const kind of ['workspace', 'cold'] as const) {
        signal.throwIfAborted();
        const gates = await s.pool.run(0, () => s.verify({
          cwd,
          sourceRoot: s.source.root,
          baseline: s.baseline,
          stage: 4,
          signal,
          scope: kind,
          tree: candidate.tree,
          profile: writer.profile,
          units: plan.units,
        }), signal);
        signal.throwIfAborted();
        recordGateRuns(writer, adoptStep.id, kind, gates, null);
        const failed = gates.find(gate => !gate.passed);
        if (failed || !gates.length) {
          throw new Error(`Adoption failed ${kind}: ${failed ? `${failed.name}: ${failed.diagnostics}` : 'missing gates'}`);
        }
      }
    });
    completeStep(writer, adoptStep.id, { result: candidate, summary: action.message ?? 'Adopted operator change' });
    const adopted = recordAdoption(writer, {
      revision: candidate,
      boundary: 'adopted',
      message: action.message,
      stepId: adoptStep.id,
    });
    return adopted.checkpoint;
  } catch (error) {
    failStep(writer, adoptStep.id, String(error), { result: candidate });
    throw error;
  }
}
