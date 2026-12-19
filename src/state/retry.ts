import { planDag } from '@cadre-dev/framework/flow';
import { id } from '../contracts.ts';
import { frozen } from './identity.ts';
import type { Statements } from './transaction.ts';

export function retrySelection(db: Statements, target: string) {
  const { plan } = frozen(db);
  const key = id.parse(target.replace(/^(task|unit):/, ''));
  const matches = plan.units.flatMap(unit => [
    ...(!target.startsWith('task:') && unit.id === key ? [{ unit, task: false }] : []),
    ...(!target.startsWith('unit:') && unit.tasks.some(t => t.id === key) ? [{ unit, task: true }] : []),
  ]);
  if (matches.length !== 1) throw new Error(`Unknown or ambiguous retry target: ${target}; use task:<id> or unit:<id>`);
  const { unit, task } = matches[0];
  const units = [unit.id, ...planDag({ nodes: plan.units }).nodes.get(unit.id)!.downstreamIds];
  const tasks = task ? new Set([key, ...planDag({ nodes: unit.tasks }).nodes.get(key)!.downstreamIds]) : undefined;
  return {
    retry: task ? `task:${key}` : `unit:${key}`, units,
    tasks: plan.units.filter(u => units.includes(u.id)).flatMap(u =>
      u.tasks.filter(t => u !== unit || !tasks || tasks.has(t.id)).map(t => t.id)),
  };
}
