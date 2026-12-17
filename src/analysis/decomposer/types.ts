/**
 * Shared schemas, contracts, constants, and graph utility primitives for
 * Stage 1 architecture validation and Stage 2 task freezing.
 *
 * @module analysis/decomposer/types
 */

import { posix } from 'node:path';
import { z } from 'zod';
import {
  computeNonOverlappingLines,
  type LineSpan,
  type SymbolRow,
} from '@jafreck/lore';
import {
  BoundaryContractSchema,
  CycleBreakSchema,
  type BoundaryContract,
  type CycleBreak,
  type FrozenPlan,
  type TaskSpec,
} from '../../spec/index.js';
import type { ParallelWidthReport } from '../migration-scheduling.js';
import { normalizeSourcePath, type LoreDatabase } from '../source-index.js';

export { BoundaryContractSchema, CycleBreakSchema, type BoundaryContract, type CycleBreak };

export const SubmoduleSplitSchema = z.object({
  targetPath: z.string().min(1),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  symbols: z.array(z.string().min(1)).optional(),
  name: z.string().min(1).optional(),
}).strict();
export type SubmoduleSplit = z.infer<typeof SubmoduleSplitSchema>;

export const ProposedUnitSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  targetPath: z.string().min(1),
  packageName: z.string().min(1).optional(),
  sourceFiles: z.array(z.string().min(1)),
  dependsOn: z.array(z.string().min(1)),
  externalContract: z.string().min(1).optional(),
  isPublicBoundary: z.boolean().optional(),
}).strict();
export type ProposedUnit = z.infer<typeof ProposedUnitSchema>;

export const ArchitectureProposalSchema = z.object({
  units: z.array(ProposedUnitSchema).min(1),
  fileMappings: z.record(z.string().min(1), z.string().min(1)).optional(),
  submoduleSplits: z.record(z.string().min(1), z.array(SubmoduleSplitSchema)).optional(),
  cycleBreaks: z.array(CycleBreakSchema).optional(),
  boundaryContracts: z.array(BoundaryContractSchema).optional(),
}).strict();
export type ArchitectureProposal = z.infer<typeof ArchitectureProposalSchema>;

export type ProposalViolationCode =
  | 'duplicate-unit-id'
  | 'unknown-dependency'
  | 'uncovered-source-file'
  | 'unknown-source-file'
  | 'duplicate-source-owner'
  | 'unit-dag-cycle'
  | 'cross-unit-call-scc'
  | 'missing-type-prerequisite'
  | 'invalid-target-ownership'
  | 'target-path-collision'
  | 'invalid-submodule-split';

export interface ProposalViolation {
  readonly code: ProposalViolationCode;
  readonly severity: 'error' | 'warning';
  readonly message: string;
  readonly unitIds?: readonly string[];
  readonly sourceFiles?: readonly string[];
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface ProposalValidationResult {
  readonly valid: boolean;
  readonly violations: readonly ProposalViolation[];
  readonly repairPromptSummary: string;
}

export interface FreezePlanOptions {
  readonly maxLinesPerTask?: number;
  readonly minLinesPerTask?: number;
  readonly coalesceSmallTasks?: boolean;
  readonly maxFilesPerTask?: number;
  readonly db?: LoreDatabase;
  readonly createdAt?: string;
}

export interface FreezePlanResult {
  readonly plan: FrozenPlan;
  readonly widthReport: ParallelWidthReport;
}

export interface OversizedSccSeam {
  readonly fromFile: string;
  readonly toFile: string;
  readonly calleeName: string;
  readonly signature?: string;
}

export interface OversizedSccCluster {
  readonly index: number;
  readonly files: readonly string[];
  readonly estimatedLines: number;
}

export interface OversizedSccBrokenEdge {
  readonly fromClusterIndex: number;
  readonly toClusterIndex: number;
  readonly weight: number;
  readonly kind: 'back-edge' | 'weak-forward';
}

export interface OversizedSccKeptEdge {
  readonly fromClusterIndex: number;
  readonly toClusterIndex: number;
  readonly weight: number;
}

export interface OversizedSccCut {
  readonly unitId: string;
  readonly sccFiles: readonly string[];
  readonly totalLines: number;
  readonly clusters: readonly OversizedSccCluster[];
  readonly keptEdges: readonly OversizedSccKeptEdge[];
  readonly brokenEdges: readonly OversizedSccBrokenEdge[];
  readonly seams: readonly OversizedSccSeam[];
}

export interface OversizedSccCutResult {
  readonly cutsByUnit: ReadonlyMap<string, readonly OversizedSccCut[]>;
  readonly allCuts: readonly OversizedSccCut[];
}

export interface DraftChunk {
  readonly unitId: string;
  readonly name: string;
  readonly sourceFiles: readonly string[];
  readonly sourceRanges?: TaskSpec['sourceRanges'];
  readonly symbols: readonly SymbolRow[];
  readonly extraSymbolIds?: readonly number[];
  readonly ownedPaths: readonly string[];
  readonly estimatedLines: number;
  readonly explicitSplit?: boolean;
  readonly fromBrokenScc?: boolean;
  readonly sccCutKey?: string;
  readonly sccClusterIndex?: number;
}

export interface WorkingTask {
  id: string;
  readonly unitId: string;
  chunk: DraftChunk;
  symbolIds: Set<number>;
  deps: Set<string>;
  deferredCycleDeps: Set<string>;
}

export const DEFAULT_MAX_LINES = 1500;
export const DEFAULT_MIN_LINES = 30;
export const DEFAULT_MAX_FILES_PER_TASK = 8;
export const SCC_STRONG_EDGE_MIN_WEIGHT = 15;
export const SCC_STRONG_EDGE_MIN_SHARE = 0.20;
export const SCC_SMALL_CLUSTER_MERGE_FLOOR = 400;
export const WEAK_REF_KINDS = new Set(['macro', 'forward_declaration', 'forward_decl', 'comment', 'doc']);
export const WEAK_SYMBOL_KINDS = new Set(['macro', 'preprocessor']);
export const WEAK_METHODS = new Set(['unresolved', 'heuristic', 'fuzzy']);

export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const norm = (p: string): string => normalizeSourcePath(p);

export function pushMap<K, V>(map: Map<K, V[]>, key: K, val: V): void {
  const list = map.get(key);
  if (list) list.push(val);
  else map.set(key, [val]);
}

export const estimateLines = (symbols: readonly SymbolRow[]): number =>
  symbols.length === 0
    ? 0
    : computeNonOverlappingLines(
        symbols.map((s): LineSpan => ({
          fileId: s.file_id,
          startLine: s.start_line,
          endLine: Math.max(s.start_line, s.end_line),
        })),
      );

export const stemOf = (filePath: string): string => {
  const clean = posix
    .basename(filePath, posix.extname(filePath))
    .replace(/[^a-zA-Z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return clean || 'module';
};

export function transitiveReachability(
  ids: readonly string[],
  deps: ReadonlyMap<string, readonly string[]>,
): Map<string, Set<string>> {
  const cache = new Map<string, Set<string>>();
  const visit = (id: string, stack: Set<string>): Set<string> => {
    const hit = cache.get(id);
    if (hit) return hit;
    const out = new Set<string>();
    if (stack.has(id)) return out;
    stack.add(id);
    for (const d of deps.get(id) ?? []) {
      out.add(d);
      for (const t of visit(d, stack)) out.add(t);
    }
    stack.delete(id);
    cache.set(id, out);
    return out;
  };
  for (const id of ids) visit(id, new Set());
  return cache;
}

export function canReach(start: string, target: string, deps: ReadonlyMap<string, Set<string>>): boolean {
  if (start === target) return true;
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const d of deps.get(cur) ?? []) {
      if (d === target) return true;
      if (!seen.has(d)) stack.push(d);
    }
  }
  return false;
}
