import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { isBuildArtifact, isSharedPath, language } from './languages/index.ts';
import type { Services } from './migration/operations.ts';
import { accept } from './state/accept.ts';
import { accepted, frozen, required } from './state/identity.ts';
import { pendingAdoption, rejectAdoption, requestAdoption } from './state/operator.ts';
import { verifyEnd, verifyStart } from './state/verification.ts';
import { begin, fail, recordCandidate } from './state/work.ts';

export interface Adoption { adopt: string; message?: string }

function input(value: string) {
  if (value.includes('\n')) return { diff: value };
  return existsSync(value) ? { patch: resolve(value) } : { commit: value };
}

export async function adopt(s: Services, action: Adoption | undefined, signal: AbortSignal) {
  const { writer, git, spec } = s;
  const { db } = writer;
  const { plan, id } = frozen(db);
  const base = required(db);
  if (plan.units.some(unit => !accepted(db, `publish:${unit.id}`))) {
    throw new Error('Adoption requires all Stage 3 units to be published; resume to the last unit first');
  }
  const pack = language(spec, spec.target.language);
  const reserved = new Set([...plan.finalization.tests, ...plan.finalization.documentation,
    ...spec.source.assets.map(asset => asset.targetPath ?? asset.path)]);
  const entries = await git.entries(base);
  const paths = new Set([
    ...plan.units.flatMap(u => u.tasks.flatMap(t => t.paths)),
    ...plan.units.flatMap(u => [...entries.keys()].filter(file =>
      (u.root === '.' || file === u.root || file.startsWith(`${u.root}/`))
      && pack.extensions.some(ext => file.endsWith(ext))
      && isSharedPath(pack, u.root, file))),
  ].filter(path => !reserved.has(path) && !isBuildArtifact(pack, path)));
  let intent = pendingAdoption(db);
  if (!intent) {
    if (!action) throw new Error('Missing adoption input');
    const candidate = await git.adopt(base, input(action.adopt), [...paths]);
    if (candidate.tree === base.tree) throw new Error('Operator change makes no edits to the current head');
    await git.pin(candidate);
    signal.throwIfAborted();
    intent = requestAdoption(writer, base, candidate, action.message ?? 'Operator change');
  }
  if (intent.base !== base.id || intent.generation !== writer.generation) throw new Error('Stale adoption intent');
  try {
    const scope = await git.changed(base, intent);
    if (!scope.length || scope.some(file => !paths.has(file))) throw new Error('Change outside authorized adoption scope');
    const job = begin(writer, { stage: 4, name: intent.name, stream: 'head', base, policy: 'workspace',
      plan: id, scope, dependencies: plan.units.map(unit => `unit:${unit.id}`) });
    recordCandidate(writer, job, intent, intent);
    await git.checkout(intent, async cwd => {
      for (const kind of ['workspace', 'cold'] as const) {
        signal.throwIfAborted();
        const check = verifyStart(writer, job, kind, intent, intent);
        const gates = await s.pool.run(0, () => s.verify({
          cwd, sourceRoot: s.source.root, baseline: s.baseline, stage: 4, signal, scope: kind,
          tree: intent.tree, profile: writer.profile, units: plan.units,
        }), signal);
        signal.throwIfAborted();
        verifyEnd(writer, check, gates);
        const failed = gates.find(gate => !gate.passed);
        if (failed || !gates.length) {
          const error = `Adoption failed ${kind}: ${failed ? `${failed.name}: ${failed.diagnostics}` : 'missing gates'}`;
          fail(writer, job, error);
          throw new Error(error);
        }
      }
    });
    return accept(writer, job, { disposition: 'publish', boundary: 'adopted' });
  } catch (error) {
    signal.throwIfAborted();
    rejectAdoption(writer, intent.id, String(error));
    throw error;
  }
}
