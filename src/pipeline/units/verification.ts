import { verificationService, workspaceTreeGuard, type UnitCommandInput } from '../../verification/workspace/gates.js';
import { runRecordedGateExecution } from '../../verification/workspace/ledger.js';
import { withVerificationTree } from '../../verification/gate-runner.js';
import type { ApiEvolutionContext } from '../runtime/capabilities.js';
import { runWithSpan } from '../runtime/context.js';

export function runApiEvolutionUnitChecks(ctx: ApiEvolutionContext, input: UnitCommandInput, wiredTreeOid?: string) {
  const generation = ctx.getGeneration();
  return verificationService(ctx).unit({
    ...input,
    assertTreeUnchanged: workspaceTreeGuard(ctx, { path: input.worktreePath }, wiredTreeOid ?? input.treeOid),
    record: run => runWithSpan(ctx, {
      stage: 3, kind: 'unit-gate-det', unitId: input.unit.id, generation, label: `API evolution gates: ${input.unit.id}`,
    }, () => runRecordedGateExecution(ctx, generation, {
      stage: 3, kind: 'unit', id: input.unit.id, treeOid: input.treeOid, verificationTreeOid: wiredTreeOid,
    },
      run, outcome => outcome.results.map(result => withVerificationTree(result, wiredTreeOid)))),
  });
}
