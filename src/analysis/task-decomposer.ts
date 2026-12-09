/**
 * Two-Phase Deterministic Task Decomposer.
 *
 * - Stage 1 Proposal Validator (`validateArchitectureProposal`): checks 100%
 *   single file ownership, call SCC integrity, unit DAG acyclicity, external
 *   type prerequisites, and gap-free non-overlapping submodule splits against
 *   the complete SCIP graph.
 * - Stage 2 Post-Skeleton Task Freezer (`freezeExecutablePlan`): projects tasks
 *   onto real target paths using Lore `clusterSymbols` and
 *   `computeNonOverlappingLines`, enforces disjoint `ownedPaths[]` or explicit
 *   `sequentialAfter` edges, registers skeleton placeholder obligations, and
 *   computes risk metadata, parallel width, and canonical SHA-256 `planHash`.
 *
 * @module analysis/task-decomposer
 */

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import {
  clusterSymbols,
  computeNonOverlappingLines,
  findStronglyConnectedComponents,
  type LineSpan,
  type SymbolRow,
} from '@jafreck/lore';
import { resolveLanguageMetadata } from '../languages/metadata.js';
import {
  FrozenPlanSchema,
  type CompilationUnitSpec,
  type FrozenPlan,
  type MigrationSpec,
  type ObligationRecord,
  type TaskDifficulty,
  type TaskSpec,
} from '../spec/index.js';
import {
  computeEffectiveParallelWidth,
  topologicalOrderOrThrow,
  type ParallelWidthReport,
} from './dag-scheduler.js';
import {
  normalizeSourcePath,
  type LoreDatabase,
  type SourceGraphSnapshot,
} from './source-index.js';

// ─── Schemas & Contracts ─────────────────────────────────────────────────────

export const SubmoduleSplitSchema = z.object({
  targetPath: z.string().min(1),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  symbols: z.array(z.string().min(1)).optional(),
  name: z.string().min(1).optional(),
}).strict();
export type SubmoduleSplit = z.infer<typeof SubmoduleSplitSchema>;

export const CycleBreakSchema = z.object({
  fromUnit: z.string().min(1),
  toUnit: z.string().min(1),
  contract: z.string().min(1),
}).strict();
export type CycleBreak = z.infer<typeof CycleBreakSchema>;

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

export interface SkeletonPlaceholder {
  readonly id?: string;
  readonly unitId: string;
  readonly filePath: string;
  readonly symbolName: string;
  readonly line?: number;
  readonly description?: string;
}

export interface SkeletonInventory {
  readonly unitFiles?: Readonly<Record<string, readonly string[]>>;
  readonly placeholders: readonly SkeletonPlaceholder[];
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
  readonly placeholderObligations: readonly ObligationRecord[];
  readonly widthReport: ParallelWidthReport;
}

const DEFAULT_MAX_LINES = 1500;
const DEFAULT_MIN_LINES = 30;
const DEFAULT_MAX_FILES_PER_TASK = 8;
const WEAK_REF_KINDS = new Set(['macro', 'forward_declaration', 'forward_decl', 'comment', 'doc']);
const WEAK_SYMBOL_KINDS = new Set(['macro', 'preprocessor']);
const WEAK_METHODS = new Set(['unresolved', 'heuristic', 'fuzzy']);
const CONCURRENCY_UNSAFE_RE =
  /(?:^|[^a-z0-9]|_)(?:mutex|rwlock|spinlock|condvar|atomic|pthread|thread|semaphore|futex|channel|mpsc|async|await|spawn|unsafe|extern|asm|volatile|transmute|raw_ptr|mmap|ioctl|syscall|sigaction|lock_guard)(?:$|[^a-z0-9]|_)/i;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const norm = (p: string): string => normalizeSourcePath(p);

function pushMap<K, V>(map: Map<K, V[]>, key: K, val: V): void {
  const list = map.get(key);
  if (list) list.push(val);
  else map.set(key, [val]);
}

function transitiveReachability(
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

function hasBoundaryContract(
  a: string,
  b: string,
  unitById: ReadonlyMap<string, ProposedUnit>,
  cycleBreaks: readonly CycleBreak[],
): boolean {
  if (unitById.get(a)?.externalContract || unitById.get(b)?.externalContract) return true;
  return cycleBreaks.some(
    (cb) => (cb.fromUnit === a && cb.toUnit === b) || (cb.fromUnit === b && cb.toUnit === a),
  );
}

function formatRepairSummary(violations: readonly ProposalViolation[]): string {
  const errors = violations.filter((v) => v.severity === 'error');
  if (errors.length === 0) return '';
  const grouped = new Map<ProposalViolationCode, ProposalViolation[]>();
  for (const v of errors) pushMap(grouped, v.code, v);
  const lines = [`Architecture proposal failed validation with ${errors.length} error(s):`, ''];
  for (const code of [...grouped.keys()].sort(cmp)) {
    const list = grouped.get(code)!;
    lines.push(`### ${code} (${list.length})`, ...list.map((i) => `- ${i.message}`), '');
  }
  return lines.join('\n').trim();
}

// ─── Stage 1: Proposal Validator ─────────────────────────────────────────────

/** Deterministically validate an `architect` proposal against the complete SCIP graph. */
export function validateArchitectureProposal(
  proposal: ArchitectureProposal,
  graph: SourceGraphSnapshot,
  _spec: MigrationSpec,
): ProposalValidationResult {
  const violations: ProposalViolation[] = [];
  const unitById = new Map<string, ProposedUnit>();
  const cycleBreaks = proposal.cycleBreaks ?? [];
  const fail = (
    code: ProposalViolationCode,
    message: string,
    extra?: Pick<ProposalViolation, 'unitIds' | 'sourceFiles' | 'details'>,
  ) => violations.push({ code, severity: 'error', message, ...extra });

  // 1. Unit ID uniqueness & dependency integrity / acyclicity
  for (const unit of proposal.units) {
    if (unitById.has(unit.id)) fail('duplicate-unit-id', `Duplicate unit ID "${unit.id}".`, { unitIds: [unit.id] });
    else unitById.set(unit.id, unit);
  }

  const unitDeps = new Map<string, string[]>();
  for (const unit of unitById.values()) {
    const valid: string[] = [];
    for (const dep of unit.dependsOn) {
      if (dep === unit.id) fail('unit-dag-cycle', `Unit "${unit.id}" depends on itself.`, { unitIds: [unit.id] });
      else if (!unitById.has(dep)) fail('unknown-dependency', `Unit "${unit.id}" depends on unknown unit "${dep}".`, { unitIds: [unit.id, dep] });
      else valid.push(dep);
    }
    unitDeps.set(unit.id, [...new Set(valid)].sort(cmp));
  }

  const unitIds = [...unitById.keys()].sort(cmp);
  for (const cycle of findStronglyConnectedComponents(unitIds, unitDeps, { includeSelfLoops: false })) {
    const sorted = [...cycle].sort(cmp);
    fail('unit-dag-cycle', `Compilation unit DAG contains a cycle: ${sorted.join(' -> ')}.`, { unitIds: sorted });
  }

  // 2. 100% single implementation ownership of every in-scope source file
  const ownersByFile = new Map<string, string[]>();
  for (const unit of unitById.values()) {
    for (const file of new Set(unit.sourceFiles.map(norm))) {
      if (graph.files.length > 0 && !graph.fileByPath.has(file)) {
        fail('unknown-source-file', `Unit "${unit.id}" claims non-indexed file "${file}".`, { unitIds: [unit.id], sourceFiles: [file] });
      }
      pushMap(ownersByFile, file, unit.id);
    }
  }
  for (const file of graph.files) {
    const owners = ownersByFile.get(file.path) ?? [];
    if (owners.length === 0) {
      fail('uncovered-source-file', `In-scope source file "${file.path}" has no owning unit.`, { sourceFiles: [file.path] });
    } else if (owners.length > 1) {
      const sorted = [...owners].sort(cmp);
      fail('duplicate-source-owner', `Source file "${file.path}" is claimed by multiple units: ${sorted.join(', ')}.`, { unitIds: sorted, sourceFiles: [file.path] });
    }
  }
  const ownerOf = new Map<string, string>(
    [...ownersByFile.entries()].filter(([, o]) => o.length === 1).map(([f, o]) => [f, o[0]!]),
  );

  // 3. Strong call SCC integrity across unit boundaries
  for (const scc of graph.fileSccs) {
    const units = [...new Set(scc.map((f) => ownerOf.get(f)).filter((u): u is string => u !== undefined))].sort(cmp);
    if (units.length <= 1) continue;
    let covered = true;
    for (let i = 0; i < units.length && covered; i++) {
      for (let j = i + 1; j < units.length; j++) {
        if (!hasBoundaryContract(units[i]!, units[j]!, unitById, cycleBreaks)) { covered = false; break; }
      }
    }
    if (!covered) {
      fail('cross-unit-call-scc', `Call SCC [${scc.join(', ')}] spans units (${units.join(', ')}) without an explicit boundary contract or cycle break.`, { unitIds: units, sourceFiles: scc });
    }
  }

  // 4. External type & symbol-relationship prerequisites (weak macro/heuristic edges excluded)
  const reachable = transitiveReachability(unitIds, unitDeps);
  const seenTypePairs = new Set<string>();
  const checkTypeEdge = (
    srcFile: string | null, dstFile: string | null, refKind: string,
    dstKind: string | null, method: string, name: string,
  ) => {
    if (!srcFile || !dstFile || srcFile === dstFile) return;
    if (WEAK_REF_KINDS.has(refKind.toLowerCase()) || (dstKind && WEAK_SYMBOL_KINDS.has(dstKind.toLowerCase())) || WEAK_METHODS.has(method.toLowerCase())) return;
    const srcUnit = ownerOf.get(srcFile);
    const dstUnit = ownerOf.get(dstFile);
    if (!srcUnit || !dstUnit || srcUnit === dstUnit) return;
    if (reachable.get(srcUnit)?.has(dstUnit) || hasBoundaryContract(srcUnit, dstUnit, unitById, cycleBreaks)) return;
    const pairKey = `${srcUnit}->${dstUnit}`;
    if (seenTypePairs.has(pairKey)) return;
    seenTypePairs.add(pairKey);
    fail('missing-type-prerequisite', `Unit "${srcUnit}" (${srcFile}) references external type "${name}" in unit "${dstUnit}" (${dstFile}) without depending on "${dstUnit}".`, {
      unitIds: [srcUnit, dstUnit], sourceFiles: [srcFile, dstFile], details: { refKind, typeName: name },
    });
  };
  for (const r of graph.typeRefs) {
    if (r.type_id !== null) checkTypeEdge(r.symbol_file_path, r.type_file_path, r.ref_kind, r.type_kind, r.resolution_method, r.type_name);
  }
  for (const r of graph.relationships) {
    if (r.target_symbol_id !== null) checkTypeEdge(r.source_file_path, r.target_file_path, r.relationship_type, r.target_kind, r.resolution_method, r.target_symbol_name);
  }

  // 5. Giant-function / large-file split coverage (gap-free & non-overlapping)
  for (const [rawFile, rawSplits] of Object.entries(proposal.submoduleSplits ?? {})) {
    const file = norm(rawFile);
    if (graph.files.length > 0 && !graph.fileByPath.has(file)) {
      fail('invalid-submodule-split', `Submodule split declared for unknown file "${file}".`, { sourceFiles: [file] });
      continue;
    }
    if (rawSplits.length === 0) {
      fail('invalid-submodule-split', `Submodule split list for "${file}" is empty.`, { sourceFiles: [file] });
      continue;
    }
    const splits = [...rawSplits].sort((a, b) => (a.startLine - b.startLine) || (a.endLine - b.endLine));
    const seenPaths = new Set<string>();
    for (let i = 0; i < splits.length; i++) {
      const s = splits[i]!;
      const tp = norm(s.targetPath);
      if (s.endLine < s.startLine) fail('invalid-submodule-split', `Split "${tp}" for "${file}" has inverted lines ${s.startLine}..${s.endLine}.`, { sourceFiles: [file] });
      if (seenPaths.has(tp)) fail('invalid-submodule-split', `Splits for "${file}" duplicate target path "${tp}".`, { sourceFiles: [file] });
      seenPaths.add(tp);
      if (i > 0) {
        const prev = splits[i - 1]!;
        if (s.startLine <= prev.endLine) fail('invalid-submodule-split', `Splits for "${file}" overlap (${prev.startLine}..${prev.endLine} and ${s.startLine}..${s.endLine}).`, { sourceFiles: [file] });
        else if (s.startLine > prev.endLine + 1) fail('invalid-submodule-split', `Splits for "${file}" leave an uncovered gap at lines ${prev.endLine + 1}..${s.startLine - 1}.`, { sourceFiles: [file] });
      }
    }
    const syms = graph.symbolsByFile.get(file) ?? [];
    if (syms.length > 0) {
      const minLine = Math.min(...syms.map((s) => s.start_line));
      const maxLine = Math.max(...syms.map((s) => s.end_line));
      if (splits[0]!.startLine > minLine) fail('invalid-submodule-split', `Splits for "${file}" start at line ${splits[0]!.startLine}, missing symbols at line ${minLine}.`, { sourceFiles: [file] });
      if (splits[splits.length - 1]!.endLine < maxLine) fail('invalid-submodule-split', `Splits for "${file}" end at line ${splits[splits.length - 1]!.endLine}, missing symbols ending at line ${maxLine}.`, { sourceFiles: [file] });
    }
  }

  return {
    valid: violations.every((v) => v.severity !== 'error'),
    violations,
    repairPromptSummary: formatRepairSummary(violations),
  };
}

// ─── Stage 2: Post-Skeleton Task Freezer ─────────────────────────────────────

interface DraftChunk {
  readonly unitId: string;
  readonly name: string;
  readonly sourceFiles: readonly string[];
  readonly symbols: readonly SymbolRow[];
  readonly ownedPaths: readonly string[];
  readonly estimatedLines: number;
  readonly explicitSplit?: boolean;
}

const estimateLines = (symbols: readonly SymbolRow[]): number =>
  symbols.length === 0
    ? 0
    : computeNonOverlappingLines(symbols.map((s): LineSpan => ({ fileId: s.file_id, startLine: s.start_line, endLine: Math.max(s.start_line, s.end_line) })));

const stemOf = (filePath: string): string => {
  const clean = posix.basename(filePath, posix.extname(filePath)).replace(/[^a-zA-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
  return clean || 'module';
};

function defaultTargetPath(
  unit: ProposedUnit, sourceFile: string, ext: string, usesSrc: boolean,
  fileMappings: Readonly<Record<string, string>>, skeletonFiles: readonly string[],
): string {
  if (fileMappings[sourceFile]) return norm(fileMappings[sourceFile]!);
  const stem = stemOf(sourceFile);
  const matched = skeletonFiles.find((f) => stemOf(f) === stem);
  if (matched) return norm(matched);
  const base = norm(unit.targetPath).replace(/\/+$/, '');
  return norm(`${usesSrc ? `${base}/src` : base}/${stem}${ext}`);
}

function splitLargeFile(
  unit: ProposedUnit, sourceFile: string, syms: readonly SymbolRow[],
  maxLines: number, ext: string, usesSrc: boolean,
): DraftChunk[] {
  const top = syms.filter((s) => s.parent_symbol_id == null);
  const ordered = [...(top.length > 0 ? top : syms)].sort((a, b) => (a.start_line - b.start_line) || (a.end_line - b.end_line) || cmp(a.name, b.name));
  const groups: SymbolRow[][] = [];
  let cur: SymbolRow[] = [];
  for (const s of ordered) {
    if (cur.length > 0 && estimateLines([...cur, s]) > maxLines) { groups.push(cur); cur = [s]; }
    else cur.push(s);
  }
  if (cur.length > 0) groups.push(cur);

  const base = norm(unit.targetPath).replace(/\/+$/, '');
  const stem = stemOf(sourceFile);
  return groups.map((group, idx) => ({
    unitId: unit.id,
    name: `${unit.name}: ${stem} part ${idx + 1}`,
    sourceFiles: [sourceFile],
    symbols: group,
    ownedPaths: [norm(`${usesSrc ? `${base}/src` : base}/${stem}/part_${String(idx + 1).padStart(2, '0')}${ext}`)],
    estimatedLines: Math.max(1, estimateLines(group)),
  }));
}

function clusterRemainingFiles(
  unit: ProposedUnit, files: readonly string[], graph: SourceGraphSnapshot,
  maxLines: number, minLines: number, ext: string, usesSrc: boolean,
  fileMappings: Readonly<Record<string, string>>, skeletonFiles: readonly string[], db?: LoreDatabase,
): DraftChunk[] {
  if (files.length === 0) return [];
  const fileSet = new Set(files);
  const assigned = new Set<string>();
  const groups: string[][] = [];

  if (db) {
    for (const cluster of clusterSymbols(db, { maxLinesPerCluster: maxLines, minClusterLines: minLines, branch: graph.branch || undefined })) {
      const cf = [...new Set(cluster.fileIds.map((id) => graph.pathByFileId.get(id)).filter((p): p is string => p !== undefined && fileSet.has(p) && !assigned.has(p)))].sort(cmp);
      if (cf.length === 0) continue;
      for (const f of cf) assigned.add(f);
      groups.push(cf);
    }
  }

  const left = files.filter((f) => !assigned.has(f)).sort(cmp);
  if (left.length > 0) {
    const leftSet = new Set(left);
    const adj = new Map<string, string[]>(left.map((f) => [f, (graph.fileCallAdjacency.get(f) ?? []).filter((n) => leftSet.has(n))]));
    const inScc = new Set<string>();
    const atoms: string[][] = [];
    for (const scc of findStronglyConnectedComponents(left, adj, { includeSelfLoops: false })) {
      const sorted = [...scc].sort(cmp);
      for (const f of sorted) inScc.add(f);
      atoms.push(sorted);
    }
    for (const f of left) if (!inScc.has(f)) atoms.push([f]);
    atoms.sort((a, b) => cmp(a[0] ?? '', b[0] ?? ''));

    const linesOf = (fs: readonly string[]) => estimateLines(fs.flatMap((f) => graph.symbolsByFile.get(f) ?? []));
    const packed: string[][] = [];
    for (const atom of atoms) {
      const last = packed[packed.length - 1];
      const linked = last !== undefined && atom.some((f) => last.some((lf) => (graph.fileCallAdjacency.get(f)?.includes(lf) ?? false) || (graph.fileCallAdjacency.get(lf)?.includes(f) ?? false)));
      if (last && linked && linesOf(atom) < minLines && linesOf([...last, ...atom]) <= maxLines) {
        last.push(...atom);
        last.sort(cmp);
      } else {
        packed.push([...atom]);
      }
    }
    groups.push(...packed);
  }

  return groups.map((fs) => {
    const sorted = [...fs].sort(cmp);
    const symbols = sorted.flatMap((f) => graph.symbolsByFile.get(f) ?? []);
    const ownedPaths = [...new Set(sorted.map((f) => defaultTargetPath(unit, f, ext, usesSrc, fileMappings, skeletonFiles)))].sort(cmp);
    const label = sorted.length === 1 ? stemOf(sorted[0]!) : `${stemOf(sorted[0]!)} (+${sorted.length - 1})`;
    return { unitId: unit.id, name: `${unit.name}: ${label}`, sourceFiles: sorted, symbols, ownedPaths, estimatedLines: estimateLines(symbols) };
  });
}

function canReach(start: string, target: string, deps: ReadonlyMap<string, Set<string>>): boolean {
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

function classifyDifficulty(
  lines: number, fanOut: number, publicApi: boolean, concUnsafe: boolean, facadeOrShared: boolean,
): TaskDifficulty {
  if (lines >= 250 || concUnsafe || fanOut >= 10 || (publicApi && lines >= 120)) return 'high';
  if (lines >= 100 || fanOut >= 4 || publicApi || facadeOrShared) return 'medium';
  return 'low';
}

interface WorkingTask {
  id: string;
  readonly unitId: string;
  chunk: DraftChunk;
  symbolIds: Set<number>;
  deps: Set<string>;
  sequentialAfter: Set<string>;
}

/**
 * Merging `a` and `b` in a DAG preserves acyclicity iff there is no indirect
 * path `a -> x ->* b` (with `x !== b`) and no indirect path `b -> y ->* a`
 * (with `y !== a`).
 */
function canMergeAcyclically(
  aId: string,
  bId: string,
  depsView: ReadonlyMap<string, Set<string>>,
): boolean {
  for (const dep of depsView.get(aId) ?? []) {
    if (dep !== bId && canReach(dep, bId, depsView)) return false;
  }
  for (const dep of depsView.get(bId) ?? []) {
    if (dep !== aId && canReach(dep, aId, depsView)) return false;
  }
  return true;
}

function combinedUniqueCount(a: readonly string[], b: readonly string[]): number {
  const s = new Set<string>(a);
  for (const x of b) s.add(x);
  return s.size;
}

function mergeWorkingTasks(
  keep: WorkingTask,
  absorb: WorkingTask,
  working: WorkingTask[],
  depsView: Map<string, Set<string>>,
  unitName: string,
): void {
  const mergedFiles = [...new Set([...keep.chunk.sourceFiles, ...absorb.chunk.sourceFiles])].sort(cmp);
  const symById = new Map<number, SymbolRow>();
  for (const s of keep.chunk.symbols) symById.set(s.id, s);
  for (const s of absorb.chunk.symbols) symById.set(s.id, s);
  const mergedSymbols = [...symById.values()].sort(
    (a, b) => (a.file_id - b.file_id) || (a.start_line - b.start_line) || (a.id - b.id),
  );
  const mergedOwned = [...new Set([...keep.chunk.ownedPaths, ...absorb.chunk.ownedPaths])].sort(cmp);
  const mergedLines = mergedSymbols.length > 0
    ? estimateLines(mergedSymbols)
    : keep.chunk.estimatedLines + absorb.chunk.estimatedLines;
  const label = mergedFiles.length === 1
    ? stemOf(mergedFiles[0]!)
    : `${stemOf(mergedFiles[0]!)} (+${mergedFiles.length - 1})`;

  keep.chunk = {
    unitId: keep.unitId,
    name: `${unitName}: ${label}`,
    sourceFiles: mergedFiles,
    symbols: mergedSymbols,
    ownedPaths: mergedOwned,
    estimatedLines: Math.max(1, mergedLines),
  };
  for (const sid of absorb.symbolIds) keep.symbolIds.add(sid);

  // Merge outgoing dependencies (removing self-edges)
  for (const d of absorb.deps) {
    if (d !== keep.id && d !== absorb.id) keep.deps.add(d);
  }
  keep.deps.delete(absorb.id);
  keep.deps.delete(keep.id);

  // Redirect all incoming edges pointing to `absorb.id` -> `keep.id`
  for (const node of working) {
    if (node.id === absorb.id) continue;
    if (node.deps.delete(absorb.id) && node.id !== keep.id) {
      node.deps.add(keep.id);
    }
  }

  depsView.delete(absorb.id);
  const idx = working.indexOf(absorb);
  if (idx >= 0) working.splice(idx, 1);
}

/**
 * Deterministic, DAG-safe same-unit small-task coalescing fixed-point pass.
 * Preserves unit boundaries, explicit `submoduleSplits`, DAG acyclicity,
 * and `maxLinesPerTask` / `maxFilesPerTask` bounds.
 */
function coalesceUnitTasks(
  working: WorkingTask[],
  depsView: Map<string, Set<string>>,
  unitById: ReadonlyMap<string, ProposedUnit>,
  maxLines: number,
  minLines: number,
  maxFilesPerTask: number,
  parallelFloorCap: number,
): void {
  const smallThreshold = Math.max(minLines, Math.floor(maxLines * 0.5));

  const canPair = (a: WorkingTask, b: WorkingTask): boolean => {
    if (a.id === b.id || a.unitId !== b.unitId) return false;
    if (a.chunk.explicitSplit || b.chunk.explicitSplit) return false;
    if (a.chunk.estimatedLines + b.chunk.estimatedLines > maxLines) return false;
    if (combinedUniqueCount(a.chunk.sourceFiles, b.chunk.sourceFiles) > maxFilesPerTask) return false;
    return canMergeAcyclically(a.id, b.id, depsView);
  };

  const sharesPathOrSource = (a: WorkingTask, b: WorkingTask): boolean =>
    a.chunk.ownedPaths.some((p) => b.chunk.ownedPaths.includes(p))
    || a.chunk.sourceFiles.some((f) => b.chunk.sourceFiles.includes(f));

  const directlyLinked = (a: WorkingTask, b: WorkingTask): boolean =>
    a.deps.has(b.id) || b.deps.has(a.id);

  const unitIds = [...new Set(working.map((w) => w.unitId))];
  for (const unitId of unitIds) {
    const unitName = unitById.get(unitId)?.name ?? unitId;

    // Pass 1: same target path or same source file shards (never hurts parallelism)
    // Pass 2: directly dependent serial sibling tasks in the same unit (shortens critical path)
    // Pass 3: pack remaining independent small tasks ONLY while unit task count exceeds parallelFloor
    for (const pass of [1, 2, 3] as const) {
      let mergedAny = true;
      while (mergedAny) {
        mergedAny = false;
        const unitTasks = working
          .filter((w) => w.unitId === unitId)
          .sort((a, b) => (a.chunk.estimatedLines - b.chunk.estimatedLines) || cmp(a.id, b.id));

        if (pass === 3 && unitTasks.length <= parallelFloorCap) {
          break;
        }

        for (let i = 0; i < unitTasks.length && !mergedAny; i++) {
          const a = unitTasks[i]!;
          if (pass === 3 && a.chunk.estimatedLines >= smallThreshold) continue;

          for (let j = i + 1; j < unitTasks.length; j++) {
            const b = unitTasks[j]!;
            if (pass === 1 && !sharesPathOrSource(a, b)) continue;
            if (pass === 2 && !directlyLinked(a, b)) continue;
            if (!canPair(a, b)) continue;

            // Keep deterministic earlier ID
            const [keep, absorb] = cmp(a.id, b.id) <= 0 ? [a, b] : [b, a];
            mergeWorkingTasks(keep, absorb, working, depsView, unitName);
            mergedAny = true;
            break;
          }
        }
      }
    }
  }

  // Re-number surviving task IDs cleanly per unit and remap deps
  const oldToNew = new Map<string, string>();
  const counters = new Map<string, number>();
  for (const w of working) {
    const idx = (counters.get(w.unitId) ?? 0) + 1;
    counters.set(w.unitId, idx);
    oldToNew.set(w.id, `${w.unitId}-t${String(idx).padStart(2, '0')}`);
  }
  depsView.clear();
  for (const w of working) {
    w.id = oldToNew.get(w.id)!;
    const remapped = new Set<string>();
    for (const d of w.deps) {
      const mapped = oldToNew.get(d);
      if (mapped && mapped !== w.id) remapped.add(mapped);
    }
    w.deps = remapped;
    depsView.set(w.id, w.deps);
  }
}

/**
 * Stage 2 post-skeleton task freezer.
 * Projects tasks onto real target paths, guarantees disjoint `ownedPaths[]` or
 * explicit `sequentialAfter` edges, registers skeleton placeholders as open
 * obligations, and returns a validated `FrozenPlan` with SHA-256 `planHash`.
 */
export function freezeExecutablePlan(
  proposal: ArchitectureProposal,
  graph: SourceGraphSnapshot,
  spec: MigrationSpec,
  skeletonInventory: SkeletonInventory,
  options: FreezePlanOptions = {},
): FreezePlanResult {
  const maxLines = options.maxLinesPerTask ?? spec.pipeline.maxLinesPerTask ?? DEFAULT_MAX_LINES;
  const minLines = options.minLinesPerTask ?? DEFAULT_MIN_LINES;
  const shouldCoalesce = options.coalesceSmallTasks ?? spec.pipeline.coalesceSmallTasks ?? true;
  const maxFilesPerTask = options.maxFilesPerTask ?? DEFAULT_MAX_FILES_PER_TASK;
  const pack = resolveLanguageMetadata(spec.target.language, spec.languages);
  const barrels = new Set(pack.unitRootBarrels.map(norm));

  const fileMappings: Record<string, string> = {};
  for (const [k, v] of Object.entries(proposal.fileMappings ?? {})) fileMappings[norm(k)] = norm(v);
  const splitsByFile = new Map<string, readonly SubmoduleSplit[]>();
  for (const [k, v] of Object.entries(proposal.submoduleSplits ?? {})) {
    splitsByFile.set(norm(k), [...v].sort((a, b) => (a.startLine - b.startLine) || (a.endLine - b.endLine)));
  }

  const unitById = new Map<string, ProposedUnit>(proposal.units.map((u) => [u.id, u]));
  const unitTopo = topologicalOrderOrThrow(
    proposal.units.map((u) => u.id),
    new Map(proposal.units.map((u) => [u.id, [...new Set(u.dependsOn)].sort(cmp)])),
    'Unit DAG',
  );
  const unitRank = new Map<string, number>(unitTopo.map((id, i) => [id, i]));

  const units: CompilationUnitSpec[] = unitTopo.map((id) => {
    const u = unitById.get(id)!;
    return {
      id: u.id,
      name: u.name,
      targetPath: norm(u.targetPath),
      ...(u.packageName ? { packageName: u.packageName } : {}),
      sourceFiles: [...new Set(u.sourceFiles.map(norm))].sort(cmp),
      dependsOn: [...new Set(u.dependsOn)].sort(cmp),
      ...(u.externalContract ? { externalContract: u.externalContract } : {}),
      ...(u.isPublicBoundary !== undefined ? { isPublicBoundary: u.isPublicBoundary } : {}),
    };
  });

  const chunks: DraftChunk[] = [];
  for (const unit of units) {
    const proposed = unitById.get(unit.id)!;
    const skelFiles = (skeletonInventory.unitFiles?.[unit.id] ?? []).map(norm);
    const remaining: string[] = [];

    for (const sf of unit.sourceFiles) {
      const explicit = splitsByFile.get(sf);
      const syms = graph.symbolsByFile.get(sf) ?? [];
      if (explicit && explicit.length > 0) {
        explicit.forEach((sp, i) => {
          const spSyms = sp.symbols?.length
            ? syms.filter((s) => sp.symbols!.includes(s.name))
            : syms.filter((s) => s.start_line >= sp.startLine && s.start_line <= sp.endLine);
          chunks.push({
            unitId: unit.id,
            name: sp.name ?? `${unit.name}: ${stemOf(sf)} split ${i + 1}`,
            sourceFiles: [sf],
            symbols: spSyms,
            ownedPaths: [norm(sp.targetPath)],
            estimatedLines: Math.max(sp.endLine - sp.startLine + 1, estimateLines(spSyms)),
            explicitSplit: true,
          });
        });
      } else if (estimateLines(syms) > maxLines && syms.length > 1) {
        chunks.push(...splitLargeFile(proposed, sf, syms, maxLines, pack.sourceExtension, pack.usesSrcSubdir));
      } else {
        remaining.push(sf);
      }
    }
    chunks.push(...clusterRemainingFiles(proposed, remaining, graph, maxLines, minLines, pack.sourceExtension, pack.usesSrcSubdir, fileMappings, skelFiles, options.db));
  }

  const counters = new Map<string, number>();
  const working = chunks.map((chunk) => {
    const idx = (counters.get(chunk.unitId) ?? 0) + 1;
    counters.set(chunk.unitId, idx);
    return {
      id: `${chunk.unitId}-t${String(idx).padStart(2, '0')}`,
      unitId: chunk.unitId,
      chunk,
      symbolIds: new Set(chunk.symbols.map((s) => s.id)),
      deps: new Set<string>(),
      sequentialAfter: new Set<string>(),
    };
  });

  const workingById = new Map(working.map((w) => [w.id, w]));
  const depsView = new Map(working.map((w) => [w.id, w.deps]));
  const taskBySym = new Map<number, string>();
  for (const w of working) for (const sid of w.symbolIds) if (!taskBySym.has(sid)) taskBySym.set(sid, w.id);

  const addAcyclicDep = (from: string, to: string): boolean => {
    if (from === to || canReach(to, from, depsView)) return false;
    if ((unitRank.get(workingById.get(to)!.unitId) ?? 0) > (unitRank.get(workingById.get(from)!.unitId) ?? 0)) return false;
    depsView.get(from)!.add(to);
    return true;
  };

  for (const e of graph.callEdges) {
    if (e.callee_id === null) continue;
    const a = taskBySym.get(e.caller_id);
    const b = taskBySym.get(e.callee_id);
    if (a && b && a !== b) addAcyclicDep(a, b);
  }
  for (const r of graph.typeRefs) {
    if (r.symbol_id === null || r.type_id === null || WEAK_REF_KINDS.has(r.ref_kind.toLowerCase())) continue;
    const a = taskBySym.get(r.symbol_id);
    const b = taskBySym.get(r.type_id);
    if (a && b && a !== b) addAcyclicDep(a, b);
  }

  // Coalesce fragmented small tasks within each compilation unit while preserving
  // DAG acyclicity, unit boundaries, explicit splits, and maxLinesPerTask bounds.
  if (shouldCoalesce) {
    const parallelFloorCap = Math.max(1, spec.agents.concurrency);
    coalesceUnitTasks(working, depsView, unitById, maxLines, minLines, maxFilesPerTask, parallelFloorCap);
  }

  const postCoalesceById = new Map(working.map((w) => [w.id, w]));
  const addPostCoalesceAcyclicDep = (from: string, to: string): boolean => {
    if (from === to || canReach(to, from, depsView)) return false;
    if ((unitRank.get(postCoalesceById.get(to)!.unitId) ?? 0) > (unitRank.get(postCoalesceById.get(from)!.unitId) ?? 0)) return false;
    depsView.get(from)!.add(to);
    return true;
  };

  // Serialize any remaining tasks sharing an owned target path.
  const ownersByTarget = new Map<string, WorkingTask[]>();
  for (const w of working) for (const p of w.chunk.ownedPaths) pushMap(ownersByTarget, p, w);
  const sharedPaths = new Set<string>();
  for (const [p, owners] of ownersByTarget) {
    if (owners.length <= 1) continue;
    sharedPaths.add(p);
    const ordered = [...owners].sort((a, b) => {
      if (canReach(b.id, a.id, depsView)) return -1;
      if (canReach(a.id, b.id, depsView)) return 1;
      return ((unitRank.get(a.unitId) ?? 0) - (unitRank.get(b.unitId) ?? 0)) || cmp(a.id, b.id);
    });
    for (let i = 1; i < ordered.length; i++) {
      if (addPostCoalesceAcyclicDep(ordered[i]!.id, ordered[i - 1]!.id)) {
        ordered[i]!.sequentialAfter.add(ordered[i - 1]!.id);
      }
    }
  }

  const tasks: TaskSpec[] = working.map((w) => {
    const unit = unitById.get(w.unitId)!;
    const outbound = new Set<string>();
    for (const e of graph.callEdges) {
      if (w.symbolIds.has(e.caller_id) && (e.callee_id === null || !w.symbolIds.has(e.callee_id))) {
        outbound.add(e.callee_id !== null ? `sym:${e.callee_id}` : `name:${e.callee_name}`);
      }
    }
    for (const r of graph.typeRefs) {
      if (r.symbol_id !== null && w.symbolIds.has(r.symbol_id) && (r.type_id === null || !w.symbolIds.has(r.type_id))) {
        outbound.add(r.type_id !== null ? `type:${r.type_id}` : `typeName:${r.type_name}`);
      }
    }
    const fanOut = outbound.size;
    const isBarrel = w.chunk.ownedPaths.some((p) => {
      const b = posix.basename(p);
      return barrels.has(b) || barrels.has(`src/${b}`) || b === 'mod.rs' || b === 'index.ts' || b === '__init__.py';
    });
    const touchesPublicApi = unit.isPublicBoundary === true || unit.externalContract !== undefined || isBarrel || w.chunk.symbols.some((s) => s.is_exported === 1);
    const touchesConcurrencyOrUnsafe =
      w.chunk.symbols.some((s) => CONCURRENCY_UNSAFE_RE.test(`${s.name} ${s.signature ?? ''} ${s.doc_comment ?? ''}`))
      || [...outbound].some((t) => CONCURRENCY_UNSAFE_RE.test(t));
    const isFacadeOrShared = isBarrel || w.sequentialAfter.size > 0 || w.chunk.ownedPaths.some((p) => sharedPaths.has(p));
    const seqAfter = [...w.sequentialAfter].sort(cmp);

    return {
      id: w.id,
      unitId: w.unitId,
      name: w.chunk.name,
      description: `Migrate ${w.chunk.sourceFiles.join(', ')} into ${w.chunk.ownedPaths.join(', ')}`,
      sourceFiles: [...w.chunk.sourceFiles],
      symbolNames: [...new Set(w.chunk.symbols.map((s) => s.name))].sort(cmp),
      ownedPaths: [...w.chunk.ownedPaths],
      dependsOn: [...w.deps].sort(cmp),
      ...(seqAfter.length > 0 ? { sequentialAfter: seqAfter } : {}),
      difficulty: classifyDifficulty(w.chunk.estimatedLines, fanOut, touchesPublicApi, touchesConcurrencyOrUnsafe, isFacadeOrShared),
      estimatedLines: w.chunk.estimatedLines,
      acceptanceCriteria: [
        `Implement assigned symbols in ${w.chunk.ownedPaths.join(', ')} without leaving placeholder stubs.`,
        `Satisfy unit compilation and tests for unit "${w.unitId}".`,
      ],
      isFacadeOrShared,
      touchesPublicApi,
      touchesConcurrencyOrUnsafe,
      fanOut,
    };
  });

  const tasksByUnit = new Map<string, TaskSpec[]>();
  for (const t of tasks) pushMap(tasksByUnit, t.unitId, t);

  const placeholderObligations: ObligationRecord[] = skeletonInventory.placeholders
    .map((ph) => {
      const file = norm(ph.filePath);
      const unitTasks = tasksByUnit.get(ph.unitId) ?? [];
      const pathMatches = unitTasks.filter((t) => t.ownedPaths.includes(file));
      const owner =
        pathMatches.find((t) => t.symbolNames.includes(ph.symbolName))
        ?? pathMatches[pathMatches.length - 1]
        ?? unitTasks.find((t) => t.symbolNames.includes(ph.symbolName))
        ?? unitTasks[0];
      return {
        id: ph.id ?? `skeleton-placeholder:${ph.unitId}:${file}:${ph.symbolName}`,
        kind: 'skeleton-placeholder' as const,
        subject: `${file}#${ph.symbolName}`,
        ...(owner ? { ownerTaskId: owner.id } : {}),
        unitId: ph.unitId,
        status: 'open' as const,
      };
    })
    .sort((a, b) => cmp(a.id, b.id));

  const widthReport = computeEffectiveParallelWidth(tasks);
  const planHash = createHash('sha256')
    .update(JSON.stringify({ units, tasks, effectiveParallelWidth: widthReport.effectiveParallelWidth, serializationRatio: widthReport.serializationRatio }))
    .digest('hex');

  const plan = FrozenPlanSchema.parse({
    planHash,
    units,
    tasks,
    effectiveParallelWidth: widthReport.effectiveParallelWidth,
    serializationRatio: widthReport.serializationRatio,
    createdAt: options.createdAt ?? new Date().toISOString(),
  });

  return { plan, placeholderObligations, widthReport };
}
