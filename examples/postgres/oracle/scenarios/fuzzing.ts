import { MismatchError } from '../errors.ts';
import { runDifferentialFuzzer } from '../fuzzer.ts';
import type { Scenario } from '../types.ts';
import { withPairedServers } from './helpers.ts';

export const FUZZING_SCENARIOS: readonly Scenario[] = Object.freeze<Scenario[]>([
  {
    id: 'fuzz-differential-tlp-norec',
    category: 'differential-fuzzing',
    unit: 'fuzzer',
    description: 'Deterministic seeded C-vs-Rust differential fuzzer (TLP, NoREC, 6 plan-equivalence toggles, subqueries, LATERAL, GROUPING SETS, DML)',
    async run(ctx) {
      return withPairedServers(ctx, 'fuzzer', async (refServer, candServer) => {
        const refClient = await refServer.openClient();
        const candClient = await candServer.openClient();
        try {
          const outcome = await runDifferentialFuzzer(refClient, candClient, {
            seed: ctx.seed,
            queryCount: ctx.isRelease ? 160 : 80,
          });
          if (!outcome.ok) {
            throw new MismatchError(outcome.failure ?? 'Differential fuzzer mismatch', {
              caseId: 'fuzz-differential-tlp-norec',
              phaseId: `seed-${ctx.seed}`,
            });
          }
          return {
            detail: `TLP+NoREC+plan-equiv differential fuzzer (${outcome.executed} queries, seed ${outcome.seed}) matched`,
            digest: outcome.digest,
          };
        } finally {
          refClient.close();
          candClient.close();
        }
      });
    },
  },
]);
