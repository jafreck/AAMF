import { repairPolicy } from './repair.js';
import { retryPolicy } from './retry.js';
import { unitPolicy } from './unit.js';

export * from './repair.js';
export * from './retry.js';
export * from './unit.js';

export interface MigrationPolicy {
  readonly repair: typeof repairPolicy;
  readonly retry: typeof retryPolicy;
  readonly unit: typeof unitPolicy;
}

export const migrationPolicy: MigrationPolicy = { repair: repairPolicy, retry: retryPolicy, unit: unitPolicy };

export function getMigrationPolicy(ctx: { readonly migrationPolicy?: MigrationPolicy }): MigrationPolicy {
  return ctx.migrationPolicy ?? migrationPolicy;
}
