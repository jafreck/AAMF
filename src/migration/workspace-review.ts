import type { Spec } from '../config.ts';
import {
  compareText,
  inScope,
  pathsOverlap,
  type CheckResult,
  type Plan,
  type Source,
  type Unit,
} from '../contracts.ts';
import {
  collectCrossUnitSeams,
  type CrossUnitSeam,
  type CrossUnitSeamRelation,
} from '../knowledge/plan-audit.ts';

export const MAX_WORKSPACE_UNITS = 200;
export const MAX_WORKSPACE_SEAMS = 150;
export const MAX_WORKSPACE_BREAKS = 100;
const MAX_WORKSPACE_SKIPPED_SAMPLES = 25;
const MAX_CHECK_OUTPUT_EXCERPT = 1_500;
const MAX_PASSING_TEST_EXCERPT = 500;
const MAX_WORKSPACE_ROOT_DIFF_FILES = 50;

const SEAM_RELATION_PRIORITY: Readonly<Record<CrossUnitSeamRelation, number>> = {
  unacknowledged: 0,
  'transitive-dep': 1,
  'direct-dep': 2,
  'dependency-break': 3,
};

export interface WorkspaceUnitContract {
  readonly id: string;
  readonly root: string;
  readonly packageName?: string;
  readonly contract: string;
  readonly dependsOn: readonly string[];
  readonly sourceCount: number;
  readonly sourceLines: number;
  readonly hasEntryPoint?: boolean;
}

export interface WorkspaceEnrichedBreak {
  readonly fromUnit: string;
  readonly toUnit: string;
  readonly fromRoot: string;
  readonly toRoot: string;
  readonly reason: string;
  readonly edgeCount: number;
  readonly topSymbols: readonly string[];
  readonly sampleEdges: CrossUnitSeam['sampleEdges'];
}

export interface WorkspaceBoundarySeamSummary {
  readonly fromUnit: string;
  readonly toUnit: string;
  readonly relation: CrossUnitSeamRelation;
  readonly edgeCount: number;
  readonly topSymbols: readonly string[];
}

export interface WorkspaceIntegrationBrief {
  readonly sourceContext: string;
  readonly inlineDetails: Record<string, unknown>;
  readonly selectedUnits: readonly WorkspaceUnitContract[];
  readonly selectedBreaks: readonly WorkspaceEnrichedBreak[];
  readonly selectedSeams: readonly WorkspaceBoundarySeamSummary[];
  readonly allUnits: readonly WorkspaceUnitContract[];
  readonly allBreaks: readonly WorkspaceEnrichedBreak[];
  readonly allSeams: readonly WorkspaceBoundarySeamSummary[];
}

export function excerptText(text: string, limit: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  const marker = '\n... [truncated] ...\n';
  const budget = Math.max(0, limit - marker.length);
  const headLen = Math.floor(budget / 3);
  const tailLen = budget - headLen;
  return `${trimmed.slice(0, headLen)}${marker}${trimmed.slice(trimmed.length - tailLen)}`;
}

export function summarizeWorkspaceChecks(
  spec: Pick<Spec, 'target'>,
  checks: readonly CheckResult[] | undefined,
) {
  const oracleConfigured = Boolean(spec.target.oracle);
  const oracleCheck = checks?.find(item => item.name === 'oracle');
  const oracleStatus = !oracleConfigured
    ? 'not-configured'
    : !oracleCheck
      ? 'not-run'
      : oracleCheck.skipped
        ? 'skipped'
        : oracleCheck.passed
          ? 'passed'
          : 'failed';
  const oracleCoverage = {
    configured: oracleConfigured,
    status: oracleStatus,
    ...(oracleCheck ? {
      exitCode: oracleCheck.exitCode,
      durationMs: oracleCheck.durationMs,
      ...(oracleCheck.output.trim() ? { outputExcerpt: excerptText(oracleCheck.output, MAX_CHECK_OUTPUT_EXCERPT) } : {}),
    } : {}),
  };
  const summarizedChecks = (checks ?? []).map(item => {
    const trimmed = item.output.trim();
    const outputExcerpt = !trimmed || item.name === 'oracle'
      ? undefined
      : !item.passed
        ? excerptText(trimmed, MAX_CHECK_OUTPUT_EXCERPT)
        : item.name === 'test'
          ? excerptText(trimmed, MAX_PASSING_TEST_EXCERPT)
          : undefined;
    return {
      name: item.name,
      passed: item.passed,
      severity: item.severity,
      ...(item.skipped ? { skipped: true } : {}),
      exitCode: item.exitCode,
      ...(outputExcerpt ? { outputExcerpt } : {}),
    };
  });
  return { oracleCoverage, checks: summarizedChecks };
}

export async function prepareWorkspaceIntegrationBrief(
  spec: Pick<Spec, 'source'>,
  source: Source,
  plan: Plan,
): Promise<WorkspaceIntegrationBrief> {
  const skippedFiles = new Set(plan.skippedSources.map(item => item.path));
  const { seams, referencedSkippedFiles } = await collectCrossUnitSeams({
    units: plan.units,
    dependencyBreaks: plan.dependencyBreaks,
    skippedFiles,
    skippedSymbols: plan.skippedSymbols,
    source,
    maxTopSymbols: 8,
    maxSampleEdges: 5,
  });
  const seamByKey = new Map(seams.map(seam => [`${seam.fromUnit}->${seam.toUnit}`, seam]));
  const unitById = new Map(plan.units.map(unit => [unit.id, unit]));
  const entryPointSet = new Set(spec.source.entryPoints);

  const entryPoints = [...spec.source.entryPoints].sort(compareText).map(file => ({
    source: file,
    units: plan.units
      .filter(unit => unit.sources.includes(file))
      .map(unit => ({ id: unit.id, root: unit.root }))
      .sort((a, b) => compareText(a.id, b.id)),
  }));

  const breakUnits = new Set<string>();
  const breakKeys = new Set<string>();
  const allBreaks: WorkspaceEnrichedBreak[] = plan.dependencyBreaks
    .map(item => {
      breakUnits.add(item.fromUnit);
      breakUnits.add(item.toUnit);
      const key = `${item.fromUnit}->${item.toUnit}`;
      breakKeys.add(key);
      const seam = seamByKey.get(key);
      return {
        fromUnit: item.fromUnit,
        toUnit: item.toUnit,
        fromRoot: unitById.get(item.fromUnit)?.root ?? '.',
        toRoot: unitById.get(item.toUnit)?.root ?? '.',
        reason: item.reason,
        edgeCount: seam?.edgeCount ?? 0,
        topSymbols: seam?.topSymbols ?? [],
        sampleEdges: seam?.sampleEdges ?? [],
      };
    })
    .sort((a, b) => b.edgeCount - a.edgeCount || compareText(a.fromUnit, b.fromUnit) || compareText(a.toUnit, b.toUnit));
  const selectedBreaks = allBreaks.slice(0, MAX_WORKSPACE_BREAKS);

  const nonBreakSeams: WorkspaceBoundarySeamSummary[] = seams
    .filter(seam => seam.relation !== 'dependency-break' && !breakKeys.has(`${seam.fromUnit}->${seam.toUnit}`))
    .sort((a, b) =>
      SEAM_RELATION_PRIORITY[a.relation] - SEAM_RELATION_PRIORITY[b.relation]
      || b.edgeCount - a.edgeCount
      || compareText(a.fromUnit, b.fromUnit)
      || compareText(a.toUnit, b.toUnit),
    )
    .map(seam => ({
      fromUnit: seam.fromUnit,
      toUnit: seam.toUnit,
      relation: seam.relation,
      edgeCount: seam.edgeCount,
      topSymbols: seam.topSymbols,
    }));
  const selectedSeams = nonBreakSeams.slice(0, MAX_WORKSPACE_SEAMS);

  const trafficByUnit = new Map<string, number>();
  for (const seam of seams) {
    trafficByUnit.set(seam.fromUnit, (trafficByUnit.get(seam.fromUnit) ?? 0) + seam.edgeCount);
    trafficByUnit.set(seam.toUnit, (trafficByUnit.get(seam.toUnit) ?? 0) + seam.edgeCount);
  }
  const hasEntry = (unit: Unit) => unit.sources.some(file => entryPointSet.has(file));
  const toContract = (unit: Unit): WorkspaceUnitContract => ({
    id: unit.id,
    root: unit.root,
    ...(unit.packageName ? { packageName: unit.packageName } : {}),
    contract: unit.contract,
    dependsOn: unit.dependsOn,
    sourceCount: unit.sources.length,
    sourceLines: unit.sourceLines,
    ...(hasEntry(unit) ? { hasEntryPoint: true } : {}),
  });
  const allUnits = [...plan.units].sort((a, b) => compareText(a.id, b.id)).map(toContract);
  const selectedUnits = plan.units.length <= MAX_WORKSPACE_UNITS
    ? allUnits
    : [...plan.units]
      .sort((a, b) => {
        const aPinned = Number(breakUnits.has(a.id) || hasEntry(a));
        const bPinned = Number(breakUnits.has(b.id) || hasEntry(b));
        if (bPinned !== aPinned) return bPinned - aPinned;
        const trafficDiff = (trafficByUnit.get(b.id) ?? 0) - (trafficByUnit.get(a.id) ?? 0);
        if (trafficDiff !== 0) return trafficDiff;
        if (b.sourceLines !== a.sourceLines) return b.sourceLines - a.sourceLines;
        return compareText(a.id, b.id);
      })
      .slice(0, MAX_WORKSPACE_UNITS)
      .sort((a, b) => compareText(a.id, b.id))
      .map(toContract);
  const omittedUnits = plan.units.length - selectedUnits.length;

  let totalLines = 0;
  for (const file of source.files) totalLines += source.lines.get(file) ?? 0;

  const sampleSkippedFiles = [...plan.skippedSources]
    .sort((a, b) =>
      (referencedSkippedFiles.get(b.path) ?? 0) - (referencedSkippedFiles.get(a.path) ?? 0)
      || compareText(a.path, b.path),
    )
    .slice(0, MAX_WORKSPACE_SKIPPED_SAMPLES)
    .map(item => {
      const inboundRefs = referencedSkippedFiles.get(item.path) ?? 0;
      return inboundRefs > 0 ? { ...item, inboundRefs } : item;
    });
  const sampleSkippedSymbols = [...plan.skippedSymbols]
    .sort((a, b) => compareText(a.path, b.path) || compareText(a.symbol, b.symbol))
    .slice(0, MAX_WORKSPACE_SKIPPED_SAMPLES);

  const sourceContext = JSON.stringify({
    totalFiles: source.files.length,
    totalLines,
    entryPoints,
    unitContracts: selectedUnits,
    dependencyBreaks: selectedBreaks,
    boundarySeams: selectedSeams,
    skippedSummary: {
      skippedFilesCount: plan.skippedSources.length,
      referencedSkippedFilesCount: referencedSkippedFiles.size,
      skippedSymbolsCount: plan.skippedSymbols.length,
      sampleSkippedFiles,
      sampleSkippedSymbols,
    },
  });

  const inlineDetails: Record<string, unknown> = {
    mode: 'workspace-integration',
    totalUnits: plan.units.length,
    ...(omittedUnits > 0 ? { omittedUnits } : {}),
    totalDependencyBreaks: plan.dependencyBreaks.length,
    totalBoundarySeams: nonBreakSeams.length,
  };

  return {
    sourceContext,
    inlineDetails,
    selectedUnits,
    selectedBreaks,
    selectedSeams,
    allUnits,
    allBreaks,
    allSeams: nonBreakSeams,
  };
}

export function buildWorkspaceFixContext(
  brief: WorkspaceIntegrationBrief,
  fixScope: readonly string[],
): { readonly sourceContext?: string; readonly details?: Record<string, unknown> } {
  const touchedIds = new Set<string>();
  const coversAll = fixScope.includes('.');
  for (const unit of brief.allUnits) {
    if (coversAll || fixScope.some(target => pathsOverlap(unit.root, target))) {
      touchedIds.add(unit.id);
    }
  }
  if (!touchedIds.size) {
    return {
      sourceContext: JSON.stringify({
        unitContracts: brief.selectedUnits,
        dependencyBreaks: brief.selectedBreaks,
        boundarySeams: brief.selectedSeams,
      }),
      ...(brief.selectedBreaks.length ? { details: { dependencyBreaks: brief.selectedBreaks } } : {}),
    };
  }
  const relevantIds = new Set<string>(touchedIds);
  for (const unit of brief.allUnits) {
    if (touchedIds.has(unit.id)) {
      for (const dep of unit.dependsOn) relevantIds.add(dep);
    } else if (unit.dependsOn.some(dep => touchedIds.has(dep))) {
      relevantIds.add(unit.id);
    }
  }
  for (const item of brief.allBreaks) {
    if (touchedIds.has(item.fromUnit) || touchedIds.has(item.toUnit)) {
      relevantIds.add(item.fromUnit);
      relevantIds.add(item.toUnit);
    }
  }
  const unitContracts = brief.allUnits
    .filter(unit => relevantIds.has(unit.id))
    .slice(0, MAX_WORKSPACE_UNITS);
  const dependencyBreaks = brief.allBreaks
    .filter(item => relevantIds.has(item.fromUnit) && relevantIds.has(item.toUnit))
    .slice(0, MAX_WORKSPACE_BREAKS);
  const boundarySeams = brief.allSeams
    .filter(seam => touchedIds.has(seam.fromUnit) || touchedIds.has(seam.toUnit))
    .slice(0, MAX_WORKSPACE_SEAMS);
  return {
    sourceContext: JSON.stringify({ unitContracts, dependencyBreaks, boundarySeams }),
    ...(dependencyBreaks.length ? { details: { dependencyBreaks } } : {}),
  };
}

export function compactWorkspaceRepairDetails(plan: Plan): Record<string, unknown> | undefined {
  if (!plan.dependencyBreaks.length && plan.units.length <= 1) return undefined;
  const breakUnitIds = new Set(plan.dependencyBreaks.flatMap(item => [item.fromUnit, item.toUnit]));
  const unitRoots = [...plan.units]
    .sort((a, b) =>
      Number(breakUnitIds.has(b.id)) - Number(breakUnitIds.has(a.id))
      || compareText(a.id, b.id),
    )
    .slice(0, MAX_WORKSPACE_UNITS)
    .sort((a, b) => compareText(a.id, b.id))
    .map(unit => ({ id: unit.id, root: unit.root, dependsOn: unit.dependsOn }));
  return {
    unitRoots,
    ...(plan.dependencyBreaks.length
      ? { dependencyBreaks: plan.dependencyBreaks.slice(0, MAX_WORKSPACE_BREAKS) }
      : {}),
  };
}

function pathDepth(file: string): number {
  let depth = 0;
  for (let i = 0; i < file.length; i++) {
    if (file[i] === '/') depth += 1;
  }
  return depth;
}

export function formatWorkspaceDiffSummary(
  changedFiles: readonly string[],
  plan: Plan,
  inlineDiffThreshold: number,
  maxUnitsShown: number,
): string | null {
  const rootedUnits = plan.units
    .filter(unit => unit.root !== '.')
    .sort((a, b) => b.root.length - a.root.length || compareText(a.root, b.root));
  if (!rootedUnits.length) return null;
  const byUnit = new Map<string, number>();
  const rootFiles: string[] = [];
  for (const file of changedFiles) {
    const owner = rootedUnits.find(unit => inScope([unit.root], file));
    if (owner) byUnit.set(owner.id, (byUnit.get(owner.id) ?? 0) + 1);
    else rootFiles.push(file);
  }
  const breakUnitIds = new Set(plan.dependencyBreaks.flatMap(item => [item.fromUnit, item.toUnit]));
  const unitSummary = [...byUnit.entries()]
    .sort((a, b) =>
      Number(breakUnitIds.has(b[0])) - Number(breakUnitIds.has(a[0]))
      || b[1] - a[1]
      || compareText(a[0], b[0]),
    )
    .slice(0, maxUnitsShown)
    .map(([unitId, count]) => `${unitId}: ${count} file(s)`);
  const unitHeader = byUnit.size > maxUnitsShown
    ? `Changed files by unit (${byUnit.size} units; showing top ${maxUnitsShown})`
    : 'Changed files by unit';
  rootFiles.sort((a, b) => pathDepth(a) - pathDepth(b) || compareText(a, b));
  return [
    `Diff omitted (${changedFiles.length} changed files exceed inline diff threshold ${inlineDiffThreshold}; inspect boundary files directly in target checkout).`,
    ...(unitSummary.length ? [`${unitHeader}: ${unitSummary.join(', ')}`] : []),
    ...(rootFiles.length
      ? [`Workspace-root/shared changed files (${rootFiles.length} total):\n${rootFiles.slice(0, MAX_WORKSPACE_ROOT_DIFF_FILES).join('\n')}`]
      : []),
  ].join('\n');
}
