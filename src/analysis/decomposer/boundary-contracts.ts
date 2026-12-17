/**
 * Canonical boundary-contract and cycle-break policy shared by proposal
 * validation, plan freezing, and boundary review.
 *
 * @module analysis/decomposer/boundary-contracts
 */

import type { BoundaryContract, CompilationUnitSpec, CycleBreak } from '../../spec/index.js';
import { cmp, type ArchitectureProposal } from './types.js';

const sortedUnique = (values: readonly string[]): string[] => [...new Set(values)].sort(cmp);

/** Merge cycle breaks sharing a directed pair and contract; participant units are unioned. */
export function normalizeCycleBreaks(cycleBreaks?: readonly CycleBreak[]): CycleBreak[] {
  const byKey = new Map<string, CycleBreak>();
  for (const cb of cycleBreaks ?? []) {
    const key = `${cb.fromUnit}\0${cb.toUnit}\0${cb.contract}`;
    const units = sortedUnique([...(byKey.get(key)?.units ?? []), ...(cb.units ?? [])]);
    byKey.set(key, { fromUnit: cb.fromUnit, toUnit: cb.toUnit, contract: cb.contract, ...(units.length > 0 ? { units } : {}) });
  }
  return [...byKey.values()].sort((a, b) => cmp(a.fromUnit, b.fromUnit) || cmp(a.toUnit, b.toUnit) || cmp(a.contract, b.contract));
}

/**
 * Merge explicit boundary contracts by unit and contract (shared types are unioned),
 * then add unit-level `externalContract`s from `units`.
 */
export function normalizeBoundaryContracts(
  proposal: Pick<ArchitectureProposal, 'boundaryContracts' | 'units'>,
  units: readonly Pick<CompilationUnitSpec, 'id' | 'externalContract'>[] = proposal.units,
): BoundaryContract[] {
  const byKey = new Map<string, BoundaryContract>();
  const add = (unitId: string, contract: string, types: readonly string[] = []): void => {
    const key = `${unitId}\0${contract}`;
    const sharedTypes = sortedUnique([...(byKey.get(key)?.sharedTypes ?? []), ...types]);
    byKey.set(key, { unitId, contract, ...(sharedTypes.length > 0 ? { sharedTypes } : {}) });
  };
  for (const bc of proposal.boundaryContracts ?? []) add(bc.unitId, bc.contract, bc.sharedTypes);
  for (const unit of units) if (unit.externalContract) add(unit.id, unit.externalContract);
  return [...byKey.values()].sort((a, b) => cmp(a.unitId, b.unitId) || cmp(a.contract, b.contract));
}

/** Unit IDs referenced by boundary contracts or cycle breaks that the proposal does not define. */
export function unknownBoundaryUnitIds(proposal: Pick<ArchitectureProposal, 'boundaryContracts' | 'cycleBreaks' | 'units'>): string[] {
  const known = new Set(proposal.units.map((unit) => unit.id));
  return sortedUnique([
    ...(proposal.boundaryContracts ?? []).map((bc) => bc.unitId),
    ...(proposal.cycleBreaks ?? []).flatMap((cb) => [cb.fromUnit, cb.toUnit, ...(cb.units ?? [])]),
  ]).filter((id) => !known.has(id));
}

export function assertKnownBoundaryUnits(proposal: Pick<ArchitectureProposal, 'boundaryContracts' | 'cycleBreaks' | 'units'>): void {
  const unknown = unknownBoundaryUnitIds(proposal);
  if (unknown.length > 0) throw new Error(`Boundary contract or cycle break references unknown unit: ${unknown.join(', ')}`);
}

/** Whether a unit pair is documented by a canonical boundary contract or cycle break. */
export function isDocumentedBoundaryPair(
  a: string,
  b: string,
  boundaryContracts: readonly BoundaryContract[],
  cycleBreaks: readonly CycleBreak[],
): boolean {
  if (boundaryContracts.some((bc) => bc.unitId === a || bc.unitId === b)) return true;
  return cycleBreaks.some(
    (cb) =>
      (cb.fromUnit === a && cb.toUnit === b)
      || (cb.fromUnit === b && cb.toUnit === a)
      || Boolean(cb.units?.includes(a) && cb.units?.includes(b)),
  );
}
