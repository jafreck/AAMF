import type { UnitCommandInput } from '../../verification/workspace/gates.js';
import { runPreparedUnitChecks } from '../../verification/workspace/prepare.js';
import type { ApiEvolutionContext } from '../runtime/capabilities.js';
import { runWithSpan } from '../runtime/context.js';

export function runApiEvolutionUnitChecks(ctx: ApiEvolutionContext, input: UnitCommandInput, wiredTreeOid?: string) {
  const generation = ctx.getGeneration();
  return runWithSpan(ctx, {
    stage: 3, kind: 'unit-gate-det', unitId: input.unit.id, generation, label: `API evolution gates: ${input.unit.id}`,
  }, () => runPreparedUnitChecks(ctx, generation, { stage: 3, kind: 'unit', id: input.unit.id }, input, wiredTreeOid));
}
