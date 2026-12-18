import type { UnitPrefixInput } from './prompt-assembler.js';
import type { BoundaryContract, FrozenPlan } from '../spec/index.js';

export interface WorkspacePrefixContext {
  readonly frozenPlan?: Pick<FrozenPlan, 'units' | 'cycleBreaks' | 'boundaryContracts'>;
  readonly charterMd?: string;
  readonly patternsMd?: string;
}

/**
 * Project a frozen assignment and its direct boundary contracts, never a worktree.
 * Per-unit source files are supplied separately, where needed.
 */
export function buildUnitPrefix(
  ctx: WorkspacePrefixContext,
  unitIds?: readonly string[],
): UnitPrefixInput | undefined {
  const plan = ctx.frozenPlan;
  const selectedIds = unitIds && new Set(unitIds);
  let architecture: string | undefined;
  let crossUnitContracts: string | undefined;

  if (plan && plan.units.length > 0) {
    const sortedUnits = plan.units.filter((unit) => !selectedIds || selectedIds.has(unit.id)).sort((a, b) => a.id.localeCompare(b.id));
    const boundaryIds = new Set(sortedUnits.flatMap(unit => [unit.id, ...unit.dependsOn]));
    architecture = sortedUnits
      .map((u) => {
        const deps = u.dependsOn.length > 0 ? u.dependsOn.join(', ') : 'none';
        const boundaryTag = u.isPublicBoundary ? ' [public-boundary]' : '';
        return `- \`${u.id}\` (${u.name}) at \`${u.targetPath}\` — depends on: ${deps}${boundaryTag}`;
      })
      .join('\n');

    const cycleBreaks = (plan.cycleBreaks ?? [])
      .filter((cb) => !selectedIds || [cb.fromUnit, cb.toUnit, ...(cb.units ?? [])].some((id) => selectedIds.has(id)))
      .sort(
        (a, b) =>
          a.fromUnit.localeCompare(b.fromUnit)
          || a.toUnit.localeCompare(b.toUnit)
          || a.contract.localeCompare(b.contract),
      );

    const boundaries: BoundaryContract[] = [];
    const seenBoundary = new Set<string>();
    for (const bc of plan.boundaryContracts ?? []) {
      if (selectedIds && !boundaryIds.has(bc.unitId)) continue;
      const key = `${bc.unitId}\0${bc.contract}`;
      if (seenBoundary.has(key)) continue;
      seenBoundary.add(key);
      boundaries.push(bc);
    }
    for (const u of sortedUnits) {
      if (!u.externalContract) continue;
      const key = `${u.id}\0${u.externalContract}`;
      if (seenBoundary.has(key)) continue;
      seenBoundary.add(key);
      boundaries.push({ unitId: u.id, contract: u.externalContract });
    }
    boundaries.sort(
      (a, b) => a.unitId.localeCompare(b.unitId) || a.contract.localeCompare(b.contract),
    );

    const contractLines: string[] = [];
    if (cycleBreaks.length > 0) {
      contractLines.push('### Explicit Cross-Unit Cycle Breaks');
      for (const cb of cycleBreaks) {
        const extraUnits = cb.units && cb.units.length > 0 ? ` [units: ${cb.units.join(', ')}]` : '';
        contractLines.push(`- \`${cb.fromUnit}\` <-> \`${cb.toUnit}\`${extraUnits}: ${cb.contract}`);
      }
    }
    if (boundaries.length > 0) {
      if (contractLines.length > 0) contractLines.push('');
      contractLines.push('### Cross-Unit Boundary Contracts');
      for (const bc of boundaries) {
        const types =
          bc.sharedTypes && bc.sharedTypes.length > 0
            ? ` (shared types: ${bc.sharedTypes.join(', ')})`
            : '';
        contractLines.push(`- \`${bc.unitId}\`: ${bc.contract}${types}`);
      }
    }
    if (contractLines.length > 0) {
      crossUnitContracts = contractLines.join('\n');
    }
  }

  const charterMd = ctx.charterMd?.trim() ? ctx.charterMd : undefined;
  const patternsMd = ctx.patternsMd?.trim() ? ctx.patternsMd : undefined;
  if (!architecture && !crossUnitContracts && !charterMd && !patternsMd) {
    return undefined;
  }

  return {
    ...(architecture ? { architecture } : {}),
    ...(crossUnitContracts ? { crossUnitContracts } : {}),
    ...(charterMd ? { charterMd } : {}),
    ...(patternsMd ? { patternsMd } : {}),
  };
}
