import { planDag } from '@cadre-dev/framework/flow';
import { id } from '../contracts.ts';
import { accepted, frozen } from './identity.ts';
import type { Statements } from './transaction.ts';

function predecessor(db: Statements, acceptance: number): string | undefined {
  const row = db.prepare(`SELECT b.name name FROM decisions a JOIN decisions b ON b.id=a.base
    WHERE a.id=?`).get(acceptance);
  const name = row && String(row.name);
  return name?.startsWith('publish:') ? name.slice('publish:'.length) : undefined;
}

export function retrySelection(db: Statements, target: string) {
  const { plan } = frozen(db);
  const key = id.parse(target.replace(/^(task|unit):/, ''));
  const matches = plan.units.flatMap(unit => [
    ...(!target.startsWith('task:') && unit.id === key ? [{ unit, task: false }] : []),
    ...(!target.startsWith('unit:') && unit.tasks.some(t => t.id === key) ? [{ unit, task: true }] : []),
  ]);
  if (matches.length !== 1) throw new Error(`Unknown or ambiguous retry target: ${target}; use task:<id> or unit:<id>`);
  const { unit, task } = matches[0];
  const dag = planDag({ nodes: plan.units });
  const affected = new Set([unit.id, ...dag.nodes.get(unit.id)!.downstreamIds]);
  const published = plan.units.flatMap(candidate => {
    const publication = accepted(db, `publish:${candidate.id}`);
    return publication ? [{ unit: candidate.id, acceptance: publication.id }] : [];
  });
  for (let changed = true; changed;) {
    changed = false;
    for (const { unit: candidate, acceptance } of published) {
      if (affected.has(candidate)) continue;
      const versions = db.prepare('SELECT unit FROM unit_versions WHERE acceptance=?').all(acceptance);
      const companion = versions.some(row => affected.has(String(row.unit)));
      const base = predecessor(db, acceptance);
      if (!companion && !(base !== undefined && affected.has(base))) continue;
      for (const added of [candidate, ...dag.nodes.get(candidate)!.downstreamIds]) {
        if (affected.has(added)) continue;
        affected.add(added);
        changed = true;
      }
    }
  }
  const units = [unit.id, ...dag.nodes.get(unit.id)!.downstreamIds];
  for (const candidate of plan.units) {
    if (affected.has(candidate.id) && !units.includes(candidate.id)) units.push(candidate.id);
  }
  const tasks = task ? new Set([key, ...planDag({ nodes: unit.tasks }).nodes.get(key)!.downstreamIds]) : undefined;
  return {
    retry: task ? `task:${key}` : `unit:${key}`, units,
    tasks: plan.units.filter(u => affected.has(u.id)).flatMap(u =>
      u.tasks.filter(t => u !== unit || !tasks || tasks.has(t.id)).map(t => t.id)),
  };
}
