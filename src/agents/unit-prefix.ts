import type { ArchitectureProposal } from '../analysis/index.js';
import type { PromptAssembler, UnitPrefixInput } from './index.js';
import type { BoundaryContract, CompilationUnitSpec, CycleBreak, FrozenPlan } from '../spec/index.js';

export interface WorkspacePrefixContext {
  readonly frozenPlan?: Pick<FrozenPlan, 'units' | 'cycleBreaks' | 'boundaryContracts'>;
  readonly proposal?: Pick<ArchitectureProposal, 'cycleBreaks'>;
  readonly charterMd?: string;
  readonly patternsMd?: string;
}

/**
 * Format relevant cross-unit `cycleBreaks` (matching `fromUnit`, `toUnit`, or
 * `units`) and boundary contracts for a compilation unit into a deterministic,
 * path-agnostic Layer 2 prefix section.
 */
export function formatUnitCrossUnitContracts(
  unit: CompilationUnitSpec,
  plan: Pick<FrozenPlan, 'cycleBreaks' | 'boundaryContracts'>,
  fallbackCycleBreaks?: readonly CycleBreak[],
): string | undefined {
  const allCycleBreaks =
    plan.cycleBreaks && plan.cycleBreaks.length > 0
      ? plan.cycleBreaks
      : (fallbackCycleBreaks ?? []);
  const relevantCycleBreaks = allCycleBreaks.filter(
    (cb) =>
      cb.fromUnit === unit.id
      || cb.toUnit === unit.id
      || Boolean(cb.units?.includes(unit.id)),
  );

  const depSet = new Set(unit.dependsOn);
  const relevantBoundaries: BoundaryContract[] = [];
  const seenBoundary = new Set<string>();
  for (const bc of plan.boundaryContracts ?? []) {
    if (bc.unitId !== unit.id && !depSet.has(bc.unitId)) continue;
    const key = `${bc.unitId}\0${bc.contract}`;
    if (seenBoundary.has(key)) continue;
    seenBoundary.add(key);
    relevantBoundaries.push(bc);
  }
  if (unit.externalContract) {
    const key = `${unit.id}\0${unit.externalContract}`;
    if (!seenBoundary.has(key)) {
      seenBoundary.add(key);
      relevantBoundaries.push({ unitId: unit.id, contract: unit.externalContract });
    }
  }

  if (relevantCycleBreaks.length === 0 && relevantBoundaries.length === 0) {
    return undefined;
  }

  const lines: string[] = [];
  if (relevantCycleBreaks.length > 0) {
    lines.push('### Explicit Cross-Unit Cycle Breaks');
    for (const cb of relevantCycleBreaks) {
      const extraUnits = cb.units && cb.units.length > 0 ? ` [units: ${cb.units.join(', ')}]` : '';
      lines.push(`- \`${cb.fromUnit}\` <-> \`${cb.toUnit}\`${extraUnits}: ${cb.contract}`);
    }
  }
  if (relevantBoundaries.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push('### Cross-Unit Boundary Contracts');
    for (const bc of relevantBoundaries) {
      const types = bc.sharedTypes && bc.sharedTypes.length > 0 ? ` (shared types: ${bc.sharedTypes.join(', ')})` : '';
      lines.push(`- \`${bc.unitId}\`: ${bc.contract}${types}`);
    }
  }
  return lines.join('\n');
}

/**
 * Register deterministic Layer 2 unit prefixes for every unit in `plan`,
 * propagating relevant cross-unit `cycleBreaks`, boundary contracts,
 * `charter.md`, and `patterns.md`.
 */
export function registerUnitPrefixesForPlan(
  promptAssembler: PromptAssembler,
  plan: Pick<FrozenPlan, 'units' | 'cycleBreaks' | 'boundaryContracts'>,
  options: {
    readonly charterMd?: string;
    readonly patternsMd?: string;
    readonly fallbackCycleBreaks?: readonly CycleBreak[];
    readonly upstreamTargetContextByUnit?: ReadonlyMap<string, string>;
  } = {},
): void {
  for (const unit of plan.units) {
    const crossUnitContracts = formatUnitCrossUnitContracts(
      unit,
      plan,
      options.fallbackCycleBreaks,
    );
    const upstreamTargetContext = options.upstreamTargetContextByUnit?.get(unit.id);
    promptAssembler.registerUnitPrefix(unit.id, {
      architecture: `Unit \`${unit.id}\` (${unit.name}) at \`${unit.targetPath}\`\nDepends on: ${unit.dependsOn.join(', ') || 'none'}`,
      ...(crossUnitContracts ? { crossUnitContracts } : {}),
      charterMd: options.charterMd,
      patternsMd: options.patternsMd,
      ...(upstreamTargetContext ? { upstreamTargetContext } : {}),
    });
  }
}

/**
 * Build a Layer 2 workspace prefix, optionally limited to a repair package's units.
 * Per-unit source files are supplied separately, where needed.
 */
export function buildStage4WorkspaceUnitPrefix(
  ctx: WorkspacePrefixContext,
  unitIds?: readonly string[],
): UnitPrefixInput | undefined {
  const plan = ctx.frozenPlan;
  const selectedIds = unitIds && new Set(unitIds);
  let architecture: string | undefined;
  let crossUnitContracts: string | undefined;

  if (plan && plan.units.length > 0) {
    const sortedUnits = plan.units.filter((unit) => !selectedIds || selectedIds.has(unit.id)).sort((a, b) => a.id.localeCompare(b.id));
    architecture = sortedUnits
      .map((u) => {
        const deps = u.dependsOn.length > 0 ? u.dependsOn.join(', ') : 'none';
        const boundaryTag = u.isPublicBoundary ? ' [public-boundary]' : '';
        return `- \`${u.id}\` (${u.name}) at \`${u.targetPath}\` — depends on: ${deps}${boundaryTag}`;
      })
      .join('\n');

    const cycleBreaks = (
      plan.cycleBreaks && plan.cycleBreaks.length > 0
        ? plan.cycleBreaks
        : (ctx.proposal?.cycleBreaks ?? [])
    )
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
      if (selectedIds && !selectedIds.has(bc.unitId)) continue;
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
