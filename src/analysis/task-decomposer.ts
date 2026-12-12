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
import { basename, extname, posix } from 'node:path';
import { z } from 'zod';
import {
  clusterSymbols,
  computeNonOverlappingLines,
  findStronglyConnectedComponents,
  type LineSpan,
  type SymbolRow,
} from '@jafreck/lore';
import { GENERIC_MANIFEST_NAMES, resolveLanguageMetadata } from '../languages/metadata.js';
import type { LanguagePackMetadata } from '../languages/types.js';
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
  readonly ownerTaskId?: string;
}

export interface SkeletonTaskMapping {
  readonly taskId: string;
  readonly ownedPaths: readonly string[];
  readonly facadeFiles?: readonly string[];
}

export interface SkeletonInventory {
  readonly unitFiles?: Readonly<Record<string, readonly string[]>>;
  readonly placeholders: readonly SkeletonPlaceholder[];
  readonly sourceFileMappings?: Readonly<Record<string, string>>;
  readonly taskTargetMappings?: Readonly<Record<string, SkeletonTaskMapping>>;
  readonly unitFacadeFiles?: Readonly<Record<string, readonly string[]>>;
}

export interface ProvisionalTaskSummary {
  readonly id: string;
  readonly unitId: string;
  readonly name: string;
  readonly sourceFiles: readonly string[];
  readonly sourceRanges?: TaskSpec['sourceRanges'];
  readonly symbolNames: readonly string[];
  readonly suggestedOwnedPaths: readonly string[];
  readonly estimatedLines: number;
  readonly dependsOn: readonly string[];
  readonly deferredCycleDeps?: readonly string[];
  readonly sameLevelPeers: readonly string[];
  readonly explicitSplit?: boolean;
  readonly fromBrokenScc?: boolean;
}

export interface ProvisionalPlan {
  readonly units: readonly CompilationUnitSpec[];
  readonly tasks: readonly ProvisionalTaskSummary[];
  readonly tasksByUnit: ReadonlyMap<string, readonly ProvisionalTaskSummary[]>;
  readonly oversizedSccs: OversizedSccCutResult;
}

export type ContractOwnershipViolationCode =
  | 'path-outside-unit'
  | 'protected-manifest-path'
  | 'protected-barrel-path'
  | 'unknown-task-mapping'
  | 'duplicate-task-mapping'
  | 'unmapped-task'
  | 'facade-owned-overlap'
  | 'placeholder-in-protected-file'
  | 'placeholder-missing-file'
  | 'placeholder-unowned'
  | 'placeholder-owner-mismatch'
  | 'facade-with-placeholder'
  | 'unowned-skeleton-file'
  | 'missing-facade-file';

export interface ContractOwnershipViolation {
  readonly code: ContractOwnershipViolationCode;
  readonly message: string;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly filePath?: string;
}

export interface ContractOwnershipValidationResult {
  readonly valid: boolean;
  readonly violations: readonly ContractOwnershipViolation[];
  readonly summary: string;
}

export class ContractOwnershipValidationError extends Error {
  readonly violations: readonly ContractOwnershipViolation[];

  constructor(violations: readonly ContractOwnershipViolation[], message?: string) {
    super(message ?? formatOwnershipViolationSummary(violations));
    this.name = 'ContractOwnershipValidationError';
    this.violations = violations;
  }
}

export interface UnitContractOutputLike {
  readonly skeletonFiles?: readonly string[];
  readonly placeholders?: readonly {
    readonly filePath: string;
    readonly symbol?: string;
    readonly symbolName?: string;
    readonly ownerTaskId?: string;
  }[];
  readonly sourceFileMappings?: Readonly<Record<string, string>>;
  readonly taskTargetMappings?: readonly SkeletonTaskMapping[];
  readonly facadeFiles?: readonly string[];
}

export interface ValidateUnitContractInput {
  readonly unit: Pick<CompilationUnitSpec, 'id' | 'targetPath' | 'sourceFiles'>;
  readonly provisionalTasks: readonly ProvisionalTaskSummary[];
  readonly contractOutput: UnitContractOutputLike;
  readonly languagePack: Pick<LanguagePackMetadata, 'manifestNames' | 'manifestExtensions' | 'unitRootBarrels'>;
  readonly existingFiles?: ReadonlySet<string>;
}

export interface FreezePlanOptions {
  readonly maxLinesPerTask?: number;
  readonly minLinesPerTask?: number;
  readonly coalesceSmallTasks?: boolean;
  readonly maxFilesPerTask?: number;
  readonly db?: LoreDatabase;
  readonly createdAt?: string;
  readonly requireExplicitContractOwnership?: boolean;
}

export interface FreezePlanResult {
  readonly plan: FrozenPlan;
  readonly placeholderObligations: readonly ObligationRecord[];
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

const DEFAULT_MAX_LINES = 1500;
const DEFAULT_MIN_LINES = 30;
const DEFAULT_MAX_FILES_PER_TASK = 8;
const SCC_STRONG_EDGE_MIN_WEIGHT = 15;
const SCC_STRONG_EDGE_MIN_SHARE = 0.20;
const SCC_SMALL_CLUSTER_MERGE_FLOOR = 400;
const WEAK_REF_KINDS = new Set(['macro', 'forward_declaration', 'forward_decl', 'comment', 'doc']);
const WEAK_SYMBOL_KINDS = new Set(['macro', 'preprocessor']);
const WEAK_METHODS = new Set(['unresolved', 'heuristic', 'fuzzy']);
const CONCURRENCY_UNSAFE_RE =
  /(?:^|[^a-z0-9]|_)(?:mutex|rwlock|spinlock|condvar|atomic|pthread|thread|semaphore|futex|channel|mpsc|async|await|spawn|unsafe|extern|asm|volatile|transmute|raw_ptr|mmap|ioctl|syscall|sigaction|lock_guard)(?:$|[^a-z0-9]|_)/i;
const WIRE_FORMAT_RE =
  /(?:^|[^a-z0-9]|_)(?:varint|endian|big_?endian|little_?endian|be16|be32|be64|le16|le32|le64|get2byte|put2byte|get4byte|put4byte|checksum|cksum|crc\d*|serializ|deserializ|marshal|unmarshal|wire_?format|pack|unpack|bitstream|huffman|codec|frame_?hdr|page_?hdr|wal_?frame)(?:$|[^a-z0-9]|_)/i;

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

function isSafeRelativeTargetPath(raw: string): boolean {
  if (!raw || raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) return false;
  return !raw.replaceAll('\\', '/').split('/').includes('..');
}

function isPathInsideUnitTarget(filePath: string, unitTargetPath: string): boolean {
  const normFile = norm(filePath);
  const normUnit = norm(unitTargetPath).replace(/\/+$/, '');
  if (!normUnit || normUnit === '.') return true;
  return normFile === normUnit || normFile.startsWith(`${normUnit}/`);
}

function isProtectedManifestFile(
  filePath: string,
  pack: Pick<LanguagePackMetadata, 'manifestNames' | 'manifestExtensions'>,
): boolean {
  const base = basename(filePath);
  const ext = extname(base);
  return (
    pack.manifestNames.includes(base)
    || GENERIC_MANIFEST_NAMES.includes(base)
    || (ext.length > 0 && pack.manifestExtensions.includes(ext))
  );
}

function isProtectedBarrelFile(
  filePath: string,
  pack: Pick<LanguagePackMetadata, 'unitRootBarrels'>,
): boolean {
  const normFile = norm(filePath);
  return pack.unitRootBarrels.some((b) => {
    const nb = norm(b);
    return normFile === nb || normFile.endsWith(`/${nb}`);
  });
}

function formatOwnershipViolationSummary(violations: readonly ContractOwnershipViolation[]): string {
  if (violations.length === 0) return '';
  const grouped = new Map<ContractOwnershipViolationCode, ContractOwnershipViolation[]>();
  for (const v of violations) pushMap(grouped, v.code, v);
  const lines = [`Contract ownership validation failed with ${violations.length} error(s):`, ''];
  for (const code of [...grouped.keys()].sort(cmp)) {
    const list = grouped.get(code)!;
    lines.push(`### ${code} (${list.length})`, ...list.map((v) => `- ${v.message}`), '');
  }
  return lines.join('\n').trim();
}

// ─── Stage 2: Post-Skeleton Task Freezer ─────────────────────────────────────

interface DraftChunk {
  readonly unitId: string;
  readonly name: string;
  readonly sourceFiles: readonly string[];
  readonly sourceRanges?: TaskSpec['sourceRanges'];
  readonly symbols: readonly SymbolRow[];
  readonly extraSymbolIds?: readonly number[];
  readonly ownedPaths: readonly string[];
  readonly facadeFiles?: readonly string[];
  readonly estimatedLines: number;
  readonly explicitSplit?: boolean;
  readonly fromBrokenScc?: boolean;
  readonly sccCutKey?: string;
  readonly sccClusterIndex?: number;
}

const estimateLines = (symbols: readonly SymbolRow[]): number =>
  symbols.length === 0
    ? 0
    : computeNonOverlappingLines(symbols.map((s): LineSpan => ({ fileId: s.file_id, startLine: s.start_line, endLine: Math.max(s.start_line, s.end_line) })));

const stemOf = (filePath: string): string => {
  const clean = posix.basename(filePath, posix.extname(filePath)).replace(/[^a-zA-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
  return clean || 'module';
};

// ─── Oversized Multi-File SCC Breaking (Shared by Stage 2 & Task Freezer) ────

function buildFileCallWeights(graph: SourceGraphSnapshot): Map<string, Map<string, number>> {
  const weights = new Map<string, Map<string, number>>();
  for (const e of graph.callEdges) {
    if (e.callee_id === null || !e.callee_file_path || e.caller_file_path === e.callee_file_path) continue;
    let inner = weights.get(e.caller_file_path);
    if (!inner) {
      inner = new Map<string, number>();
      weights.set(e.caller_file_path, inner);
    }
    inner.set(e.callee_file_path, (inner.get(e.callee_file_path) ?? 0) + 1);
  }
  return weights;
}

function clusterPairWeight(
  fromFiles: readonly string[],
  toFiles: readonly string[],
  fileWeights: ReadonlyMap<string, ReadonlyMap<string, number>>,
): number {
  let sum = 0;
  for (const f of fromFiles) {
    const out = fileWeights.get(f);
    if (!out) continue;
    for (const t of toFiles) {
      sum += out.get(t) ?? 0;
    }
  }
  return sum;
}

function computeMfasOrder(
  clusters: readonly { readonly files: readonly string[]; readonly lines: number }[],
  weightMatrix: readonly (readonly number[])[],
): number[] {
  const k = clusters.length;
  if (k <= 1) return k === 1 ? [0] : [];

  const remaining = new Set<number>(Array.from({ length: k }, (_, i) => i));
  const s1: number[] = [];
  const s2: number[] = [];
  const firstFile = (idx: number): string => clusters[idx]!.files[0] ?? '';

  while (remaining.size > 0) {
    const remArr = [...remaining].sort((a, b) => cmp(firstFile(a), firstFile(b)));
    const inW = new Map<number, number>();
    const outW = new Map<number, number>();
    for (const u of remArr) {
      let iSum = 0;
      let oSum = 0;
      for (const v of remArr) {
        if (v === u) continue;
        iSum += weightMatrix[v]![u]!;
        oSum += weightMatrix[u]![v]!;
      }
      inW.set(u, iSum);
      outW.set(u, oSum);
    }

    // Drain pure foundations (outW === 0) to left (s1)
    let drained = false;
    for (const u of remArr) {
      if (outW.get(u) === 0) {
        s1.push(u);
        remaining.delete(u);
        drained = true;
      }
    }
    if (drained) continue;

    // Drain pure top-level callers (inW === 0) to right (s2)
    for (const u of remArr) {
      if (inW.get(u) === 0) {
        s2.unshift(u);
        remaining.delete(u);
        drained = true;
      }
    }
    if (drained) continue;

    // Weighted Eades-Lin-Smyth pivot: maximize |inWeight - outWeight|
    let bestU = remArr[0]!;
    let bestAbs = -1;
    let bestDelta = -Infinity;
    for (const u of remArr) {
      const delta = inW.get(u)! - outW.get(u)!;
      const absDelta = Math.abs(delta);
      if (
        absDelta > bestAbs
        || (absDelta === bestAbs && delta > bestDelta)
        || (absDelta === bestAbs && delta === bestDelta && cmp(firstFile(u), firstFile(bestU)) < 0)
      ) {
        bestAbs = absDelta;
        bestDelta = delta;
        bestU = u;
      }
    }
    if (bestDelta >= 0) s1.push(bestU);
    else s2.unshift(bestU);
    remaining.delete(bestU);
  }

  let order = [...s1, ...s2];

  // Deterministic local insertion refinement for k <= 30 minimizing total back-edge weight
  if (k <= 30) {
    const backEdgeCost = (ord: readonly number[]): number => {
      let cost = 0;
      for (let i = 0; i < ord.length; i++) {
        const u = ord[i]!;
        const row = weightMatrix[u]!;
        for (let j = i + 1; j < ord.length; j++) {
          cost += row[ord[j]!]!;
        }
      }
      return cost;
    };

    let curCost = backEdgeCost(order);
    const maxPasses = k * 4;
    for (let pass = 0; pass < maxPasses; pass++) {
      let improved = false;
      for (let i = 0; i < k; i++) {
        const node = order[i]!;
        const without = [...order.slice(0, i), ...order.slice(i + 1)];
        let bestPos = i;
        let bestCost = curCost;
        for (let pos = 0; pos < k; pos++) {
          if (pos === i) continue;
          const cand = [...without.slice(0, pos), node, ...without.slice(pos)];
          const candCost = backEdgeCost(cand);
          if (candCost < bestCost) {
            bestCost = candCost;
            bestPos = pos;
          }
        }
        if (bestPos !== i) {
          order = [...without.slice(0, bestPos), node, ...without.slice(bestPos)];
          curCost = bestCost;
          improved = true;
        }
      }
      if (!improved) break;
    }
  }

  return order;
}

/**
 * Deterministically break oversized multi-file intra-unit call SCCs (`> maxLines`)
 * into cohesion-clustered, MFAS-ordered, strong-edge-pruned sub-clusters and
 * concrete cut seam symbols for Stage 2 `contract-designer` and Stage 3 task freezing.
 */
export function computeOversizedUnitSccs(
  units: readonly ProposedUnit[],
  graph: SourceGraphSnapshot,
  maxLines: number,
  maxFilesPerTask: number = DEFAULT_MAX_FILES_PER_TASK,
  excludedFiles?: ReadonlySet<string>,
): OversizedSccCutResult {
  const fileWeights = buildFileCallWeights(graph);
  const cutsByUnit = new Map<string, OversizedSccCut[]>();
  const allCuts: OversizedSccCut[] = [];
  const softTargetLines = Math.floor(maxLines * 0.55);

  for (const unit of units) {
    const nonSplitFiles = [...new Set(unit.sourceFiles.map(norm))]
      .filter((sf) => {
        if (excludedFiles?.has(sf)) return false;
        const syms = graph.symbolsByFile.get(sf) ?? [];
        if (estimateLines(syms) > maxLines && syms.length > 1) return false;
        return true;
      })
      .sort(cmp);

    if (nonSplitFiles.length <= 1) continue;
    const fileSet = new Set(nonSplitFiles);
    const adj = new Map<string, string[]>(
      nonSplitFiles.map((f) => [f, (graph.fileCallAdjacency.get(f) ?? []).filter((n) => fileSet.has(n))]),
    );

    const sccs = findStronglyConnectedComponents(nonSplitFiles, adj, { includeSelfLoops: false })
      .map((scc) => [...scc].sort(cmp))
      .filter((scc) => scc.length > 1)
      .sort((a, b) => cmp(a[0] ?? '', b[0] ?? ''));

    const unitCuts: OversizedSccCut[] = [];
    for (const scc of sccs) {
      const sccSymbols = scc.flatMap((f) => graph.symbolsByFile.get(f) ?? []);
      const totalLines = estimateLines(sccSymbols);
      if (totalLines <= maxLines) continue;

      // 1. Cohesion-first bounded sub-clustering
      const subClusters = scc.map((f) => ({
        files: [f],
        lines: estimateLines(graph.symbolsByFile.get(f) ?? []),
      }));

      for (;;) {
        let bestI = -1;
        let bestJ = -1;
        let bestBidir = -1;
        let bestTotal = -1;
        let bestIFirst = '';
        let bestJFirst = '';

        for (let i = 0; i < subClusters.length; i++) {
          const ci = subClusters[i]!;
          for (let j = i + 1; j < subClusters.length; j++) {
            const cj = subClusters[j]!;
            const combinedFiles = ci.files.length + cj.files.length;
            const combinedLines = ci.lines + cj.lines;
            if (combinedFiles > maxFilesPerTask || combinedLines > maxLines) continue;
            if (
              combinedLines > softTargetLines
              && Math.min(ci.lines, cj.lines) >= SCC_SMALL_CLUSTER_MERGE_FLOOR
            ) {
              continue;
            }
            const wij = clusterPairWeight(ci.files, cj.files, fileWeights);
            const wji = clusterPairWeight(cj.files, ci.files, fileWeights);
            const totalW = wij + wji;
            if (totalW === 0) continue;
            const bidir = Math.min(wij, wji);
            const iFirst = ci.files[0] ?? '';
            const jFirst = cj.files[0] ?? '';

            const isBetter =
              bidir > bestBidir
              || (bidir === bestBidir && totalW > bestTotal)
              || (bidir === bestBidir && totalW === bestTotal && (cmp(iFirst, bestIFirst) < 0 || (iFirst === bestIFirst && cmp(jFirst, bestJFirst) < 0)));

            if (isBetter) {
              bestI = i;
              bestJ = j;
              bestBidir = bidir;
              bestTotal = totalW;
              bestIFirst = iFirst;
              bestJFirst = jFirst;
            }
          }
        }

        if (bestI < 0 || bestJ < 0) break;
        const target = subClusters[bestI]!;
        const source = subClusters[bestJ]!;
        target.files = [...target.files, ...source.files].sort(cmp);
        target.lines += source.lines;
        subClusters.splice(bestJ, 1);
      }

      subClusters.sort((a, b) => cmp(a.files[0] ?? '', b.files[0] ?? ''));

      // 2. Weighted Eades-Lin-Smyth MFAS ordering + local insertion refinement
      const k = subClusters.length;
      const weightMatrix: number[][] = Array.from({ length: k }, (_, i) =>
        Array.from({ length: k }, (_, j) =>
          i === j ? 0 : clusterPairWeight(subClusters[i]!.files, subClusters[j]!.files, fileWeights),
        ),
      );
      const order = computeMfasOrder(subClusters, weightMatrix);
      const orderedClusters: OversizedSccCluster[] = order.map((origIdx, pos) => ({
        index: pos,
        files: [...subClusters[origIdx]!.files],
        estimatedLines: Math.max(1, subClusters[origIdx]!.lines),
      }));

      // 3. Strong-edge pruning
      const keptEdges: OversizedSccKeptEdge[] = [];
      const brokenEdges: OversizedSccBrokenEdge[] = [];
      for (let a = 0; a < k; a++) {
        const origA = order[a]!;
        let sccOut = 0;
        for (let b = 0; b < k; b++) {
          if (b !== a) sccOut += weightMatrix[origA]![order[b]!]!;
        }
        for (let b = 0; b < k; b++) {
          if (b === a) continue;
          const w = weightMatrix[origA]![order[b]!]!;
          if (w === 0) continue;
          if (b > a) {
            brokenEdges.push({ fromClusterIndex: a, toClusterIndex: b, weight: w, kind: 'back-edge' });
          } else if (
            w >= SCC_STRONG_EDGE_MIN_WEIGHT
            || (sccOut > 0 && w / sccOut >= SCC_STRONG_EDGE_MIN_SHARE)
          ) {
            keptEdges.push({ fromClusterIndex: a, toClusterIndex: b, weight: w });
          } else {
            brokenEdges.push({ fromClusterIndex: a, toClusterIndex: b, weight: w, kind: 'weak-forward' });
          }
        }
      }

      // 4. Collect concrete cut seam symbols/signatures across broken edges
      const brokenFilePairs = new Set<string>();
      for (const be of brokenEdges) {
        for (const ff of orderedClusters[be.fromClusterIndex]!.files) {
          for (const tf of orderedClusters[be.toClusterIndex]!.files) {
            brokenFilePairs.add(`${ff}\0${tf}`);
          }
        }
      }
      const seenSeams = new Set<string>();
      const seams: OversizedSccSeam[] = [];
      for (const e of graph.callEdges) {
        if (e.callee_id === null || !e.callee_file_path) continue;
        if (!brokenFilePairs.has(`${e.caller_file_path}\0${e.callee_file_path}`)) continue;
        const seamKey = `${e.caller_file_path}\0${e.callee_file_path}\0${e.callee_name}`;
        if (seenSeams.has(seamKey)) continue;
        seenSeams.add(seamKey);
        const sig = graph.symbolById.get(e.callee_id)?.signature ?? undefined;
        seams.push({
          fromFile: e.caller_file_path,
          toFile: e.callee_file_path,
          calleeName: e.callee_name,
          ...(sig ? { signature: sig } : {}),
        });
      }
      seams.sort((a, b) => cmp(a.fromFile, b.fromFile) || cmp(a.toFile, b.toFile) || cmp(a.calleeName, b.calleeName));

      const cut: OversizedSccCut = {
        unitId: unit.id,
        sccFiles: scc,
        totalLines,
        clusters: orderedClusters,
        keptEdges,
        brokenEdges,
        seams,
      };
      unitCuts.push(cut);
      allCuts.push(cut);
    }

    if (unitCuts.length > 0) {
      cutsByUnit.set(unit.id, unitCuts);
    }
  }

  return { cutsByUnit, allCuts };
}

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

interface DifficultyMetricsInput {
  readonly estimatedLines: number;
  readonly execLines: number;
  readonly maxLines: number;
  readonly maxCyclomatic: number;
  readonly scoreMaxCyclomatic: number;
  readonly branchPoints: number;
  readonly maxNesting: number;
  readonly crossUnitFanIn: number;
  readonly crossUnitFanOut: number;
  readonly touchesConcurrencyOrUnsafe: boolean;
  readonly heavyConcurrency: boolean;
  readonly wireFns: number;
  readonly touchesPublicApi: boolean;
  readonly isTerminalPublic: boolean;
  readonly execFnCount: number;
  readonly sourceFileCount: number;
  readonly deferredCycleDepCount: number;
}

function classifyDifficulty(input: DifficultyMetricsInput): {
  readonly difficulty: TaskDifficulty;
  readonly difficultyScore: number;
} {
  const effLines = input.execLines > 0
    ? input.execLines + 0.45 * Math.max(0, input.estimatedLines - input.execLines)
    : input.estimatedLines;
  const sizeRatio = effLines / Math.max(1, input.maxLines);

  const complexityScore =
    Math.min(22, (22 * Math.log1p(Math.max(0, input.scoreMaxCyclomatic - 1))) / Math.log1p(200))
    + Math.min(13, (13 * Math.log1p(Math.max(0, input.branchPoints))) / Math.log1p(800));

  const sizeScore = Math.min(22, 20 * Math.min(1, sizeRatio) + (sizeRatio > 1 ? 2 : 0));

  const couplingScore =
    Math.min(9, (9 * Math.log1p(input.crossUnitFanOut)) / Math.log1p(250))
    + Math.min(9, (9 * Math.log1p(input.crossUnitFanIn)) / Math.log1p(300));

  const hazardScore = Math.min(
    25,
    (input.heavyConcurrency ? 13 : input.touchesConcurrencyOrUnsafe ? 10 : 0)
    + (input.wireFns >= 2 ? 5 : 0)
    + (input.isTerminalPublic ? 12 : input.touchesPublicApi ? 4 : 0)
    + (input.maxNesting >= 7 ? 4 : 0)
    + (input.sourceFileCount >= 3 && input.deferredCycleDepCount > 0 ? 4 : 0),
  );

  const difficultyScore = Math.min(
    100,
    Math.max(0, Math.round((complexityScore + sizeScore + couplingScore + hazardScore) * 10) / 10),
  );

  const difficulty: TaskDifficulty =
    difficultyScore >= 65
    || input.maxCyclomatic >= 150
    || sizeRatio > 1.25
    || input.isTerminalPublic
    || (input.heavyConcurrency && sizeRatio >= 0.3)
      ? 'high'
      : difficultyScore >= 30
        || (input.touchesConcurrencyOrUnsafe && input.execFnCount <= 2 && difficultyScore >= 15)
        ? 'medium'
        : 'low';

  return { difficulty, difficultyScore };
}

interface WorkingTask {
  id: string;
  readonly unitId: string;
  chunk: DraftChunk;
  symbolIds: Set<number>;
  deps: Set<string>;
  sequentialAfter: Set<string>;
  deferredCycleDeps: Set<string>;
}

function findSymbolTask(
  tasksBySymbol: ReadonlyMap<number, readonly WorkingTask[]>,
  symbolId: number,
  line?: number,
): WorkingTask | undefined {
  return tasksBySymbol.get(symbolId)?.find((task) =>
    line === undefined
    || !task.chunk.explicitSplit
    || task.chunk.symbols.some((symbol) =>
      symbol.id === symbolId && symbol.start_line <= line && symbol.end_line >= line,
    ),
  );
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

  const mergedExtraSymIds = [
    ...new Set([...(keep.chunk.extraSymbolIds ?? []), ...(absorb.chunk.extraSymbolIds ?? [])]),
  ];
  keep.chunk = {
    unitId: keep.unitId,
    name: `${unitName}: ${label}`,
    sourceFiles: mergedFiles,
    symbols: mergedSymbols,
    ...(mergedExtraSymIds.length > 0 ? { extraSymbolIds: mergedExtraSymIds } : {}),
    ownedPaths: mergedOwned,
    estimatedLines: Math.max(1, mergedLines),
    ...(keep.chunk.fromBrokenScc || absorb.chunk.fromBrokenScc ? { fromBrokenScc: true } : {}),
  };
  for (const sid of absorb.symbolIds) keep.symbolIds.add(sid);

  // Merge outgoing dependencies (removing self-edges)
  for (const d of absorb.deps) {
    if (d !== keep.id && d !== absorb.id) keep.deps.add(d);
  }
  keep.deps.delete(absorb.id);
  keep.deps.delete(keep.id);

  // Merge deferred cycle dependencies (removing self-edges)
  for (const d of absorb.deferredCycleDeps) {
    if (d !== keep.id && d !== absorb.id) keep.deferredCycleDeps.add(d);
  }
  keep.deferredCycleDeps.delete(absorb.id);
  keep.deferredCycleDeps.delete(keep.id);

  // Redirect all incoming edges pointing to `absorb.id` -> `keep.id`
  for (const node of working) {
    if (node.id === absorb.id) continue;
    if (node.deps.delete(absorb.id) && node.id !== keep.id) {
      node.deps.add(keep.id);
    }
    if (node.deferredCycleDeps.delete(absorb.id) && node.id !== keep.id) {
      node.deferredCycleDeps.add(keep.id);
    }
  }

  depsView.delete(absorb.id);
  const idx = working.indexOf(absorb);
  if (idx >= 0) working.splice(idx, 1);
}

/**
 * Deterministic, DAG-safe same-unit small-task coalescing fixed-point pass.
 * Preserves unit boundaries, explicit `submoduleSplits`, DAG acyclicity,
 * broken-SCC bounds, and `maxLinesPerTask` / `maxFilesPerTask` bounds.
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
  const brokenSccMaxLines = Math.floor(maxLines * 0.65);

  const canPair = (a: WorkingTask, b: WorkingTask): boolean => {
    if (a.id === b.id || a.unitId !== b.unitId) return false;
    if (a.chunk.explicitSplit || b.chunk.explicitSplit) return false;
    const pairMaxLines = (a.chunk.fromBrokenScc || b.chunk.fromBrokenScc)
      ? brokenSccMaxLines
      : maxLines;
    if (a.chunk.estimatedLines + b.chunk.estimatedLines > pairMaxLines) return false;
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
    const remappedDeferred = new Set<string>();
    for (const d of w.deferredCycleDeps) {
      const mapped = oldToNew.get(d);
      if (mapped && mapped !== w.id && !remapped.has(mapped)) remappedDeferred.add(mapped);
    }
    w.deferredCycleDeps = remappedDeferred;
    depsView.set(w.id, w.deps);
  }
}

interface ProvisionalWorkingGraph {
  readonly units: readonly CompilationUnitSpec[];
  readonly unitById: ReadonlyMap<string, ProposedUnit>;
  readonly unitRank: ReadonlyMap<string, number>;
  readonly unitReachable: ReadonlyMap<string, Set<string>>;
  readonly downstreamUnitCountById: ReadonlyMap<string, number>;
  readonly fileMappings: Readonly<Record<string, string>>;
  readonly oversizedSccs: OversizedSccCutResult;
  readonly working: WorkingTask[];
  readonly depsView: Map<string, Set<string>>;
  readonly sameLevelPeersByTask: ReadonlyMap<string, readonly string[]>;
  readonly pack: LanguagePackMetadata;
  readonly maxLines: number;
}

function computeUnitSameLevelPeers(
  working: readonly WorkingTask[],
  depsView: ReadonlyMap<string, Set<string>>,
): Map<string, readonly string[]> {
  const byUnit = new Map<string, WorkingTask[]>();
  for (const w of working) pushMap(byUnit, w.unitId, w);

  const peersByTask = new Map<string, readonly string[]>();
  for (const unitTasks of byUnit.values()) {
    const idSet = new Set(unitTasks.map((w) => w.id));
    const depth = new Map<string, number>();
    const visit = (id: string, stack: Set<string>): number => {
      const hit = depth.get(id);
      if (hit !== undefined) return hit;
      if (stack.has(id)) return 0;
      stack.add(id);
      let d = 0;
      for (const dep of depsView.get(id) ?? []) {
        if (idSet.has(dep)) d = Math.max(d, visit(dep, stack) + 1);
      }
      stack.delete(id);
      depth.set(id, d);
      return d;
    };
    const byLayer = new Map<number, string[]>();
    for (const w of unitTasks) {
      const layer = visit(w.id, new Set());
      pushMap(byLayer, layer, w.id);
    }
    for (const layerIds of byLayer.values()) {
      layerIds.sort(cmp);
      for (const id of layerIds) {
        peersByTask.set(id, layerIds.filter((other) => other !== id));
      }
    }
  }
  return peersByTask;
}

function buildProvisionalWorkingGraph(
  proposal: ArchitectureProposal,
  graph: SourceGraphSnapshot,
  spec: MigrationSpec,
  options: Pick<FreezePlanOptions, 'maxLinesPerTask' | 'minLinesPerTask' | 'coalesceSmallTasks' | 'maxFilesPerTask' | 'db'> = {},
): ProvisionalWorkingGraph {
  const maxLines = options.maxLinesPerTask ?? spec.pipeline.maxLinesPerTask ?? DEFAULT_MAX_LINES;
  const minLines = options.minLinesPerTask ?? DEFAULT_MIN_LINES;
  const shouldCoalesce = options.coalesceSmallTasks ?? spec.pipeline.coalesceSmallTasks ?? true;
  const maxFilesPerTask = options.maxFilesPerTask ?? DEFAULT_MAX_FILES_PER_TASK;
  const pack = resolveLanguageMetadata(spec.target.language, spec.languages);

  const fileMappings: Record<string, string> = {};
  for (const [k, v] of Object.entries(proposal.fileMappings ?? {})) fileMappings[norm(k)] = norm(v);
  const splitsByFile = new Map<string, readonly SubmoduleSplit[]>();
  for (const [k, v] of Object.entries(proposal.submoduleSplits ?? {})) {
    splitsByFile.set(norm(k), [...v].sort((a, b) => (a.startLine - b.startLine) || (a.endLine - b.endLine)));
  }

  const unitById = new Map<string, ProposedUnit>(proposal.units.map((u) => [u.id, u]));
  const unitDepsMap = new Map<string, readonly string[]>(
    proposal.units.map((u) => [u.id, [...new Set(u.dependsOn)].sort(cmp)]),
  );
  const unitTopo = topologicalOrderOrThrow(
    proposal.units.map((u) => u.id),
    unitDepsMap,
    'Unit DAG',
  );
  const unitRank = new Map<string, number>(unitTopo.map((id, i) => [id, i]));
  const unitReachable = transitiveReachability(unitTopo, unitDepsMap);
  const downstreamUnitCountById = new Map<string, number>();
  for (const id of unitTopo) {
    let count = 0;
    for (const other of unitTopo) {
      if (other !== id && unitReachable.get(other)?.has(id)) count += 1;
    }
    downstreamUnitCountById.set(id, count);
  }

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

  // Identify same-unit pure out-of-line declaration files (e.g., C headers whose
  // SCIP-authoritative definitions live in another source file of the same unit)
  // so they fold into their canonical definition task instead of spawning bogus
  // 1-line header tasks that compete with compiled facades.
  interface DeclOnlyInfo {
    readonly syms: readonly SymbolRow[];
    readonly defFiles: ReadonlySet<string>;
    readonly symDefs: readonly { readonly name: string; readonly defFile: string }[];
  }
  const declOnlyByUnit = new Map<string, Map<string, DeclOnlyInfo>>();
  const allDeclOnlyFiles = new Set<string>();
  for (const unit of units) {
    const unitFileSet = new Set(unit.sourceFiles);
    const candidates = new Map<string, DeclOnlyInfo>();
    for (const sf of unit.sourceFiles) {
      if (splitsByFile.has(sf)) continue;
      const syms = graph.symbolsByFile.get(sf) ?? [];
      if (syms.length === 0) continue;
      const defFiles = new Set<string>();
      const symDefs: { name: string; defFile: string }[] = [];
      let allOutOfLineInUnit = true;
      for (const s of syms) {
        if (!s.definition_path) {
          allOutOfLineInUnit = false;
          break;
        }
        const defFile = normalizeSourcePath(s.definition_path, graph.rootDir);
        if (!defFile || defFile === sf || !unitFileSet.has(defFile)) {
          allOutOfLineInUnit = false;
          break;
        }
        defFiles.add(defFile);
        symDefs.push({ name: s.name, defFile });
      }
      if (allOutOfLineInUnit && defFiles.size > 0) {
        candidates.set(sf, { syms, defFiles, symDefs });
      }
    }
    // Guard against mutual declaration-only chains
    for (const [sf, info] of [...candidates.entries()]) {
      if ([...info.defFiles].some((df) => candidates.has(df))) {
        candidates.delete(sf);
      }
    }
    if (candidates.size > 0) {
      declOnlyByUnit.set(unit.id, candidates);
      for (const sf of candidates.keys()) allDeclOnlyFiles.add(sf);
    }
  }

  const excludedForScc = new Set<string>([...splitsByFile.keys(), ...allDeclOnlyFiles]);
  const oversizedSccs = computeOversizedUnitSccs(
    units,
    graph,
    maxLines,
    maxFilesPerTask,
    excludedForScc,
  );
  const cutByKey = new Map<string, OversizedSccCut>();

  const chunks: DraftChunk[] = [];
  for (const unit of units) {
    const proposed = unitById.get(unit.id)!;
    const unitDeclOnly = declOnlyByUnit.get(unit.id) ?? new Map<string, DeclOnlyInfo>();
    const unitChunks: DraftChunk[] = [];
    const remaining: string[] = [];

    for (const sf of unit.sourceFiles) {
      if (unitDeclOnly.has(sf)) continue;
      const explicit = splitsByFile.get(sf);
      const syms = graph.symbolsByFile.get(sf) ?? [];
      if (explicit && explicit.length > 0) {
        explicit.forEach((sp, i) => {
          const spSyms = syms
            .filter((s) =>
              s.start_line <= sp.endLine && s.end_line >= sp.startLine
              && (!sp.symbols?.length || sp.symbols.includes(s.name)),
            )
            .map((s) => ({
              ...s,
              start_line: Math.max(s.start_line, sp.startLine),
              end_line: Math.min(s.end_line, sp.endLine),
            }));
          unitChunks.push({
            unitId: unit.id,
            name: sp.name ?? `${unit.name}: ${stemOf(sf)} split ${i + 1}`,
            sourceFiles: [sf],
            sourceRanges: [{ filePath: sf, startLine: sp.startLine, endLine: sp.endLine }],
            symbols: spSyms,
            ownedPaths: [norm(sp.targetPath)],
            estimatedLines: sp.endLine - sp.startLine + 1,
            explicitSplit: true,
          });
        });
      } else if (estimateLines(syms) > maxLines && syms.length > 1) {
        unitChunks.push(...splitLargeFile(proposed, sf, syms, maxLines, pack.sourceExtension, pack.usesSrcSubdir));
      } else {
        remaining.push(sf);
      }
    }

    const unitCuts = oversizedSccs.cutsByUnit.get(unit.id) ?? [];
    const cutFileSet = new Set<string>();
    unitCuts.forEach((cut, cutIdx) => {
      const sccCutKey = `${unit.id}:scc:${cutIdx}`;
      cutByKey.set(sccCutKey, cut);
      for (const f of cut.sccFiles) cutFileSet.add(f);
      for (const cluster of cut.clusters) {
        const sorted = [...cluster.files].sort(cmp);
        const symbols = sorted.flatMap((f) => graph.symbolsByFile.get(f) ?? []);
        const ownedPaths = [...new Set(sorted.map((f) => defaultTargetPath(proposed, f, pack.sourceExtension, pack.usesSrcSubdir, fileMappings, [])))].sort(cmp);
        const label = sorted.length === 1 ? stemOf(sorted[0]!) : `${stemOf(sorted[0]!)} (+${sorted.length - 1})`;
        unitChunks.push({
          unitId: unit.id,
          name: `${unit.name}: ${label}`,
          sourceFiles: sorted,
          symbols,
          ownedPaths,
          estimatedLines: Math.max(1, cluster.estimatedLines),
          fromBrokenScc: true,
          sccCutKey,
          sccClusterIndex: cluster.index,
        });
      }
    });

    const nonCutRemaining = remaining.filter((f) => !cutFileSet.has(f));
    unitChunks.push(...clusterRemainingFiles(proposed, nonCutRemaining, graph, maxLines, minLines, pack.sourceExtension, pack.usesSrcSubdir, fileMappings, [], options.db));

    // Fold declaration-only files into the chunk owning their canonical definitions.
    const unfoldedDeclFiles: string[] = [];
    for (const [declFile, info] of [...unitDeclOnly.entries()].sort(([a], [b]) => cmp(a, b))) {
      let bestIdx = -1;
      let bestSymMatches = 0;
      let bestFileMatches = 0;
      for (let i = 0; i < unitChunks.length; i++) {
        const chunk = unitChunks[i]!;
        const chunkFiles = new Set(chunk.sourceFiles);
        let fileMatches = 0;
        for (const df of info.defFiles) if (chunkFiles.has(df)) fileMatches += 1;
        if (fileMatches === 0) continue;
        const chunkSymNames = new Set(chunk.symbols.map((s) => s.name));
        let symMatches = 0;
        for (const sd of info.symDefs) {
          if (chunkFiles.has(sd.defFile) && chunkSymNames.has(sd.name)) symMatches += 1;
        }
        if (
          bestIdx < 0
          || symMatches > bestSymMatches
          || (symMatches === bestSymMatches && fileMatches > bestFileMatches)
        ) {
          bestIdx = i;
          bestSymMatches = symMatches;
          bestFileMatches = fileMatches;
        }
      }
      if (bestIdx >= 0) {
        const target = unitChunks[bestIdx]!;
        const mergedSourceFiles = [...new Set([...target.sourceFiles, declFile])].sort(cmp);
        const mergedExtra = [...new Set([...(target.extraSymbolIds ?? []), ...info.syms.map((s) => s.id)])];
        unitChunks[bestIdx] = {
          ...target,
          sourceFiles: mergedSourceFiles,
          extraSymbolIds: mergedExtra,
        };
      } else {
        unfoldedDeclFiles.push(declFile);
      }
    }
    if (unfoldedDeclFiles.length > 0) {
      unitChunks.push(...clusterRemainingFiles(proposed, unfoldedDeclFiles, graph, maxLines, minLines, pack.sourceExtension, pack.usesSrcSubdir, fileMappings, [], options.db));
    }

    chunks.push(...unitChunks);
  }

  const counters = new Map<string, number>();
  const working: WorkingTask[] = chunks.map((chunk) => {
    const idx = (counters.get(chunk.unitId) ?? 0) + 1;
    counters.set(chunk.unitId, idx);
    return {
      id: `${chunk.unitId}-t${String(idx).padStart(2, '0')}`,
      unitId: chunk.unitId,
      chunk,
      symbolIds: new Set([...chunk.symbols.map((s) => s.id), ...(chunk.extraSymbolIds ?? [])]),
      deps: new Set<string>(),
      sequentialAfter: new Set<string>(),
      deferredCycleDeps: new Set<string>(),
    };
  });

  const workingById = new Map(working.map((w) => [w.id, w]));
  const depsView = new Map(working.map((w) => [w.id, w.deps]));
  const taskBySym = new Map<number, WorkingTask[]>();
  for (const w of working) for (const sid of w.symbolIds) pushMap(taskBySym, sid, w);

  const addAcyclicDep = (from: string, to: string): boolean => {
    if (from === to || canReach(to, from, depsView)) return false;
    const fromU = workingById.get(from)!.unitId;
    const toU = workingById.get(to)!.unitId;
    if (fromU !== toU && !unitReachable.get(fromU)?.has(toU)) return false;
    depsView.get(from)!.add(to);
    return true;
  };

  // Apply MFAS strong-edge policy & deferredCycleDeps for broken intra-unit SCC cuts
  const sccClusterTaskMap = new Map<string, Map<number, string>>();
  for (const w of working) {
    if (w.chunk.sccCutKey !== undefined && w.chunk.sccClusterIndex !== undefined) {
      let inner = sccClusterTaskMap.get(w.chunk.sccCutKey);
      if (!inner) {
        inner = new Map<number, string>();
        sccClusterTaskMap.set(w.chunk.sccCutKey, inner);
      }
      inner.set(w.chunk.sccClusterIndex, w.id);
    }
  }
  for (const [sccCutKey, cut] of cutByKey) {
    const clusterToTask = sccClusterTaskMap.get(sccCutKey);
    if (!clusterToTask) continue;
    for (const ke of cut.keptEdges) {
      const fromTask = clusterToTask.get(ke.fromClusterIndex);
      const toTask = clusterToTask.get(ke.toClusterIndex);
      if (fromTask && toTask) addAcyclicDep(fromTask, toTask);
    }
    for (const be of cut.brokenEdges) {
      const fromTask = clusterToTask.get(be.fromClusterIndex);
      const toTask = clusterToTask.get(be.toClusterIndex);
      if (fromTask && toTask && fromTask !== toTask) {
        workingById.get(fromTask)!.deferredCycleDeps.add(toTask);
      }
    }
  }

  for (const e of graph.callEdges) {
    if (e.callee_id === null) continue;
    const a = findSymbolTask(taskBySym, e.caller_id, e.call_line)?.id;
    const b = findSymbolTask(taskBySym, e.callee_id)?.id;
    if (!a || !b || a === b) continue;
    const aCut = workingById.get(a)!.chunk.sccCutKey;
    const bCut = workingById.get(b)!.chunk.sccCutKey;
    if (aCut !== undefined && aCut === bCut) continue;
    addAcyclicDep(a, b);
  }
  for (const r of graph.typeRefs) {
    if (r.symbol_id === null || r.type_id === null || WEAK_REF_KINDS.has(r.ref_kind.toLowerCase())) continue;
    const a = findSymbolTask(taskBySym, r.symbol_id, r.ref_line)?.id;
    const b = findSymbolTask(taskBySym, r.type_id)?.id;
    if (!a || !b || a === b) continue;
    const aCut = workingById.get(a)!.chunk.sccCutKey;
    const bCut = workingById.get(b)!.chunk.sccCutKey;
    if (aCut !== undefined && aCut === bCut) continue;
    addAcyclicDep(a, b);
  }

  // Coalesce fragmented small tasks within each compilation unit while preserving
  // DAG acyclicity, unit boundaries, explicit splits, broken SCC bounds, and maxLinesPerTask bounds.
  if (shouldCoalesce) {
    const parallelFloorCap = Math.max(1, spec.agents.concurrency);
    coalesceUnitTasks(working, depsView, unitById, maxLines, minLines, maxFilesPerTask, parallelFloorCap);
  }

  const sameLevelPeersByTask = computeUnitSameLevelPeers(working, depsView);

  return {
    units,
    unitById,
    unitRank,
    unitReachable,
    downstreamUnitCountById,
    fileMappings,
    oversizedSccs,
    working,
    depsView,
    sameLevelPeersByTask,
    pack,
    maxLines,
  };
}

/**
 * Compute deterministic provisional tasks BEFORE Stage 2 `contract-designer` runs.
 * Task IDs produced here are 1-to-1 stable with `freezeExecutablePlan(...)` so
 * `contract-designer` can bind every provisional task directly to its compiled
 * target files and read-only facades.
 */
export function planProvisionalTasks(
  proposal: ArchitectureProposal,
  graph: SourceGraphSnapshot,
  spec: MigrationSpec,
  options: Pick<FreezePlanOptions, 'maxLinesPerTask' | 'minLinesPerTask' | 'coalesceSmallTasks' | 'maxFilesPerTask' | 'db'> = {},
): ProvisionalPlan {
  const built = buildProvisionalWorkingGraph(proposal, graph, spec, options);
  const tasksByUnitMut = new Map<string, ProvisionalTaskSummary[]>();
  const tasks: ProvisionalTaskSummary[] = built.working.map((w) => {
    const deferredCycleDeps = [...w.deferredCycleDeps].filter((d) => !w.deps.has(d) && d !== w.id).sort(cmp);
    const summary: ProvisionalTaskSummary = {
      id: w.id,
      unitId: w.unitId,
      name: w.chunk.name,
      sourceFiles: [...w.chunk.sourceFiles],
      ...(w.chunk.sourceRanges ? { sourceRanges: w.chunk.sourceRanges } : {}),
      symbolNames: [...new Set(w.chunk.symbols.map((s) => s.name))].sort(cmp),
      suggestedOwnedPaths: [...w.chunk.ownedPaths],
      estimatedLines: w.chunk.estimatedLines,
      dependsOn: [...w.deps].sort(cmp),
      ...(deferredCycleDeps.length > 0 ? { deferredCycleDeps } : {}),
      sameLevelPeers: [...(built.sameLevelPeersByTask.get(w.id) ?? [])],
      ...(w.chunk.explicitSplit ? { explicitSplit: true } : {}),
      ...(w.chunk.fromBrokenScc ? { fromBrokenScc: true } : {}),
    };
    pushMap(tasksByUnitMut, w.unitId, summary);
    return summary;
  });

  const tasksByUnit = new Map<string, readonly ProvisionalTaskSummary[]>(
    built.units.map((u) => [u.id, tasksByUnitMut.get(u.id) ?? []]),
  );

  return {
    units: built.units,
    tasks,
    tasksByUnit,
    oversizedSccs: built.oversizedSccs,
  };
}

/**
 * Deterministically validate that a Stage 2 `contract-designer` unit output
 * provides complete, safe, and non-contradictory task ownership over all
 * compiled skeleton files and placeholders.
 */
export function validateUnitContractOwnership(
  input: ValidateUnitContractInput,
): ContractOwnershipValidationResult {
  const { unit, provisionalTasks, contractOutput, languagePack, existingFiles } = input;
  const violations: ContractOwnershipViolation[] = [];
  const fail = (
    code: ContractOwnershipViolationCode,
    message: string,
    extra?: Pick<ContractOwnershipViolation, 'taskId' | 'filePath'>,
  ): void => {
    violations.push({ code, message, unitId: unit.id, ...extra });
  };

  const validateTargetPath = (
    rawPath: string,
    kind: 'owned' | 'facade' | 'skeleton' | 'placeholder',
    taskId?: string,
  ): string | undefined => {
    if (!isSafeRelativeTargetPath(rawPath) || !isPathInsideUnitTarget(rawPath, unit.targetPath)) {
      fail(
        'path-outside-unit',
        `Path "${rawPath}" (${kind}) is outside unit "${unit.id}" target directory "${unit.targetPath}".`,
        { ...(taskId ? { taskId } : {}), filePath: rawPath },
      );
      return undefined;
    }
    const p = norm(rawPath);
    if (kind === 'owned') {
      if (isProtectedManifestFile(p, languagePack)) {
        fail('protected-manifest-path', `Task "${taskId ?? unit.id}" cannot own protected manifest "${p}".`, {
          ...(taskId ? { taskId } : {}),
          filePath: p,
        });
        return undefined;
      }
      if (isProtectedBarrelFile(p, languagePack)) {
        fail('protected-barrel-path', `Task "${taskId ?? unit.id}" cannot own shared unit root barrel "${p}"; use declarative wiring or a dedicated submodule.`, {
          ...(taskId ? { taskId } : {}),
          filePath: p,
        });
        return undefined;
      }
    } else if (kind === 'placeholder') {
      if (isProtectedManifestFile(p, languagePack) || isProtectedBarrelFile(p, languagePack)) {
        fail(
          'placeholder-in-protected-file',
          `Placeholder in protected manifest or unit root barrel "${p}" cannot be discharged by a Stage 3 task; move deferred bodies into a task-owned submodule.`,
          { filePath: p },
        );
        return undefined;
      }
    }
    return p;
  };

  const provisionalById = new Map(provisionalTasks.map((t) => [t.id, t]));
  const sourceFileTaskCounts = new Map<string, number>();
  for (const t of provisionalTasks) {
    for (const sf of t.sourceFiles) {
      const nsf = norm(sf);
      sourceFileTaskCounts.set(nsf, (sourceFileTaskCounts.get(nsf) ?? 0) + 1);
    }
  }

  // 1. Validate explicit taskTargetMappings
  const mappingByTaskId = new Map<string, { ownedPaths: string[]; facadeFiles: string[] }>();
  for (const mapping of contractOutput.taskTargetMappings ?? []) {
    if (!provisionalById.has(mapping.taskId)) {
      fail(
        'unknown-task-mapping',
        `taskTargetMappings references unknown taskId "${mapping.taskId}" in unit "${unit.id}".`,
        { taskId: mapping.taskId },
      );
      continue;
    }
    if (mappingByTaskId.has(mapping.taskId)) {
      fail(
        'duplicate-task-mapping',
        `taskTargetMappings contains duplicate entry for taskId "${mapping.taskId}".`,
        { taskId: mapping.taskId },
      );
      continue;
    }
    const ownedPaths: string[] = [];
    for (const rawOwned of mapping.ownedPaths) {
      const p = validateTargetPath(rawOwned, 'owned', mapping.taskId);
      if (p) ownedPaths.push(p);
    }
    const ownedSet = new Set(ownedPaths);
    const facadeFiles: string[] = [];
    for (const rawFacade of mapping.facadeFiles ?? []) {
      const p = validateTargetPath(rawFacade, 'facade', mapping.taskId);
      if (!p) continue;
      if (ownedSet.has(p)) {
        fail(
          'facade-owned-overlap',
          `Task "${mapping.taskId}" lists "${p}" in both ownedPaths and read-only facadeFiles.`,
          { taskId: mapping.taskId, filePath: p },
        );
        continue;
      }
      if (existingFiles && !existingFiles.has(p)) {
        fail(
          'missing-facade-file',
          `Task "${mapping.taskId}" references facade file "${p}" which does not exist in "${unit.targetPath}".`,
          { taskId: mapping.taskId, filePath: p },
        );
      }
      facadeFiles.push(p);
    }
    mappingByTaskId.set(mapping.taskId, {
      ownedPaths: [...new Set(ownedPaths)].sort(cmp),
      facadeFiles: [...new Set(facadeFiles)].sort(cmp),
    });
  }

  // 2. Validate sourceFileMappings
  const validatedSourceFileMappings = new Map<string, string>();
  for (const [rawSrc, rawTarget] of Object.entries(contractOutput.sourceFileMappings ?? {})) {
    const p = validateTargetPath(rawTarget, 'owned');
    if (p) validatedSourceFileMappings.set(norm(rawSrc), p);
  }

  // 3. Validate unit-level read-only facadeFiles
  const unitFacadeSet = new Set<string>();
  for (const rawFacade of contractOutput.facadeFiles ?? []) {
    const p = validateTargetPath(rawFacade, 'facade');
    if (!p) continue;
    if (existingFiles && !existingFiles.has(p)) {
      fail(
        'missing-facade-file',
        `Unit "${unit.id}" lists facade file "${p}" which does not exist in "${unit.targetPath}".`,
        { filePath: p },
      );
    }
    unitFacadeSet.add(p);
  }

  // 4. Resolve ownedPaths for every provisional task
  const resolvedOwnedByTask = new Map<string, string[]>();
  const allOwnedPaths = new Set<string>();
  const allDeclaredFacades = new Set<string>(unitFacadeSet);

  for (const task of provisionalTasks) {
    const explicit = mappingByTaskId.get(task.id);
    if (explicit) {
      if (explicit.ownedPaths.length > 0) {
        resolvedOwnedByTask.set(task.id, explicit.ownedPaths);
        for (const p of explicit.ownedPaths) allOwnedPaths.add(p);
      }
      for (const f of explicit.facadeFiles) allDeclaredFacades.add(f);
      continue;
    }
    if (task.explicitSplit && task.suggestedOwnedPaths.length > 0) {
      const validSplitPaths = task.suggestedOwnedPaths
        .map((raw) => validateTargetPath(raw, 'owned', task.id))
        .filter((p): p is string => p !== undefined);
      if (validSplitPaths.length > 0) {
        resolvedOwnedByTask.set(task.id, [...new Set(validSplitPaths)].sort(cmp));
        for (const p of validSplitPaths) allOwnedPaths.add(p);
      }
      continue;
    }
    const allFilesUnsharedAndMapped =
      task.sourceFiles.length > 0
      && task.sourceFiles.every((sf) => {
        const nsf = norm(sf);
        return (sourceFileTaskCounts.get(nsf) ?? 0) === 1 && validatedSourceFileMappings.has(nsf);
      });
    if (allFilesUnsharedAndMapped) {
      const mapped = [...new Set(task.sourceFiles.map((sf) => validatedSourceFileMappings.get(norm(sf))!))].sort(cmp);
      resolvedOwnedByTask.set(task.id, mapped);
      for (const p of mapped) allOwnedPaths.add(p);
      continue;
    }
    fail(
      'unmapped-task',
      `Provisional task "${task.id}" (${task.sourceFiles.join(', ')}) has no explicit target ownership mapping in taskTargetMappings (or unambiguous sourceFileMappings).`,
      { taskId: task.id },
    );
  }

  // 5. Validate every placeholder is in an existing, task-owned file
  for (const ph of contractOutput.placeholders ?? []) {
    const symName = ph.symbol ?? ph.symbolName ?? '<unknown>';
    const p = validateTargetPath(ph.filePath, 'placeholder');
    if (!p) continue;
    if (existingFiles && !existingFiles.has(p)) {
      fail(
        'placeholder-missing-file',
        `Placeholder "${p}#${symName}" references file "${p}" which does not exist in "${unit.targetPath}".`,
        { filePath: p },
      );
    }
    if (unitFacadeSet.has(p)) {
      fail(
        'facade-with-placeholder',
        `Unit read-only facade file "${p}" contains placeholder "${symName}"; files with deferred placeholders must be assigned to a task's ownedPaths instead of unit-level facadeFiles.`,
        { filePath: p },
      );
    }
    const owningTaskIds = [...resolvedOwnedByTask.entries()]
      .filter(([, paths]) => paths.includes(p))
      .map(([tid]) => tid);
    if (owningTaskIds.length === 0) {
      fail(
        'placeholder-unowned',
        `Placeholder "${p}#${symName}" lives in "${p}", which is not in any provisional task's ownedPaths in unit "${unit.id}".`,
        { filePath: p },
      );
    } else if (ph.ownerTaskId !== undefined && !owningTaskIds.includes(ph.ownerTaskId)) {
      fail(
        'placeholder-owner-mismatch',
        `Placeholder "${p}#${symName}" declares ownerTaskId="${ph.ownerTaskId}", which does not own "${p}" (owned by: ${owningTaskIds.join(', ')}).`,
        { taskId: ph.ownerTaskId, filePath: p },
      );
    }
  }

  // 6. Validate every non-manifest, non-barrel skeleton file is owned or explicitly declared as a facade
  for (const rawSkel of contractOutput.skeletonFiles ?? []) {
    const p = validateTargetPath(rawSkel, 'skeleton');
    if (!p) continue;
    if (isProtectedManifestFile(p, languagePack) || isProtectedBarrelFile(p, languagePack)) {
      continue;
    }
    if (!allOwnedPaths.has(p) && !allDeclaredFacades.has(p)) {
      fail(
        'unowned-skeleton-file',
        `Compiled skeleton file "${p}" is neither assigned to any task's ownedPaths nor listed in read-only facadeFiles.`,
        { filePath: p },
      );
    }
  }

  return {
    valid: violations.length === 0,
    violations,
    summary: formatOwnershipViolationSummary(violations),
  };
}

/**
 * Stage 2 post-skeleton task freezer.
 * Projects tasks onto real target paths, guarantees disjoint `ownedPaths[]` or
 * explicit `sequentialAfter` edges, validates mandatory contract & placeholder
 * ownership, registers skeleton placeholders as open obligations, and returns
 * a validated `FrozenPlan` with SHA-256 `planHash`.
 */
export function freezeExecutablePlan(
  proposal: ArchitectureProposal,
  graph: SourceGraphSnapshot,
  spec: MigrationSpec,
  skeletonInventory: SkeletonInventory,
  options: FreezePlanOptions = {},
): FreezePlanResult {
  const built = buildProvisionalWorkingGraph(proposal, graph, spec, options);
  const {
    units,
    unitById,
    unitRank,
    unitReachable,
    downstreamUnitCountById,
    fileMappings,
    working,
    depsView,
    pack,
    maxLines,
  } = built;
  const barrels = new Set(pack.unitRootBarrels.map(norm));

  const normalizedSkelSourceMappings: Record<string, string> = {};
  for (const [k, v] of Object.entries(skeletonInventory.sourceFileMappings ?? {})) {
    normalizedSkelSourceMappings[norm(k)] = norm(v);
  }
  const mergedFileMappings: Record<string, string> = {
    ...fileMappings,
    ...normalizedSkelSourceMappings,
  };

  // Track which source files are shared across >1 task in the same unit so
  // single-file mappings never silently collapse split tasks onto one target file.
  const sourceFileTaskCountsByUnit = new Map<string, Map<string, number>>();
  for (const w of working) {
    let counts = sourceFileTaskCountsByUnit.get(w.unitId);
    if (!counts) {
      counts = new Map<string, number>();
      sourceFileTaskCountsByUnit.set(w.unitId, counts);
    }
    for (const sf of w.chunk.sourceFiles) {
      counts.set(sf, (counts.get(sf) ?? 0) + 1);
    }
  }

  // Apply authoritative target-ownership resolution from Stage 2 contract-designer
  // (taskTargetMappings > explicitSplit > unambiguous sourceFileMappings > default).
  for (const w of working) {
    const proposed = unitById.get(w.unitId)!;
    const taskMapping = skeletonInventory.taskTargetMappings?.[w.id];
    const unitSkelFiles = (skeletonInventory.unitFiles?.[w.unitId] ?? []).map(norm);
    const unitHasExplicitMappings =
      Object.values(skeletonInventory.taskTargetMappings ?? {}).some((m) =>
        working.some((wt) => wt.id === m.taskId && wt.unitId === w.unitId),
      )
      || w.chunk.sourceFiles.some((sf) => normalizedSkelSourceMappings[sf] !== undefined);

    if (taskMapping && taskMapping.ownedPaths.length > 0) {
      const ownedPaths = [...new Set(taskMapping.ownedPaths.map(norm))].sort(cmp);
      const ownedSet = new Set(ownedPaths);
      const facadeFiles = [...new Set((taskMapping.facadeFiles ?? []).map(norm))]
        .filter((f) => !ownedSet.has(f))
        .sort(cmp);
      w.chunk = {
        ...w.chunk,
        ownedPaths,
        ...(facadeFiles.length > 0 ? { facadeFiles } : {}),
      };
    } else if (!w.chunk.explicitSplit) {
      const unitCounts = sourceFileTaskCountsByUnit.get(w.unitId)!;
      const allUnsharedAndMapped =
        w.chunk.sourceFiles.length > 0
        && w.chunk.sourceFiles.every((sf) => (unitCounts.get(sf) ?? 0) === 1 && mergedFileMappings[sf] !== undefined);
      if (allUnsharedAndMapped) {
        const ownedPaths = [...new Set(w.chunk.sourceFiles.map((sf) => mergedFileMappings[sf]!))].sort(cmp);
        w.chunk = { ...w.chunk, ownedPaths };
      } else if (!unitHasExplicitMappings && unitSkelFiles.length > 0 && w.chunk.sourceFiles.every((sf) => (unitCounts.get(sf) ?? 0) === 1)) {
        // Legacy / contract-skipped stem fallback when no explicit mappings exist for the unit
        const ownedPaths = [
          ...new Set(
            w.chunk.sourceFiles.map((sf) =>
              defaultTargetPath(proposed, sf, pack.sourceExtension, pack.usesSrcSubdir, mergedFileMappings, unitSkelFiles),
            ),
          ),
        ].sort(cmp);
        w.chunk = { ...w.chunk, ownedPaths };
      }
    }
  }

  // Enforce mandatory contract ownership invariants when contracts were compiled.
  if (options.requireExplicitContractOwnership) {
    const provisionalByUnit = new Map<string, ProvisionalTaskSummary[]>();
    for (const w of working) {
      pushMap(provisionalByUnit, w.unitId, {
        id: w.id,
        unitId: w.unitId,
        name: w.chunk.name,
        sourceFiles: [...w.chunk.sourceFiles],
        ...(w.chunk.sourceRanges ? { sourceRanges: w.chunk.sourceRanges } : {}),
        symbolNames: [...new Set(w.chunk.symbols.map((s) => s.name))].sort(cmp),
        suggestedOwnedPaths: [...w.chunk.ownedPaths],
        estimatedLines: w.chunk.estimatedLines,
        dependsOn: [...w.deps].sort(cmp),
        sameLevelPeers: [...(built.sameLevelPeersByTask.get(w.id) ?? [])],
        ...(w.chunk.explicitSplit ? { explicitSplit: true } : {}),
        ...(w.chunk.fromBrokenScc ? { fromBrokenScc: true } : {}),
      });
    }
    const allViolations: ContractOwnershipViolation[] = [];
    for (const unit of units) {
      const unitTasks = provisionalByUnit.get(unit.id) ?? [];
      const unitTaskIdSet = new Set(unitTasks.map((t) => t.id));
      const unitTaskMappings = Object.values(skeletonInventory.taskTargetMappings ?? {}).filter((m) =>
        unitTaskIdSet.has(m.taskId),
      );
      const unitSourceSet = new Set(unit.sourceFiles);
      const unitSourceMappings: Record<string, string> = {};
      for (const [src, dst] of Object.entries(normalizedSkelSourceMappings)) {
        if (unitSourceSet.has(src)) unitSourceMappings[src] = dst;
      }
      const check = validateUnitContractOwnership({
        unit,
        provisionalTasks: unitTasks,
        contractOutput: {
          skeletonFiles: skeletonInventory.unitFiles?.[unit.id] ?? [],
          placeholders: skeletonInventory.placeholders.filter((p) => p.unitId === unit.id),
          sourceFileMappings: unitSourceMappings,
          taskTargetMappings: unitTaskMappings,
          facadeFiles: skeletonInventory.unitFacadeFiles?.[unit.id] ?? [],
        },
        languagePack: pack,
      });
      if (!check.valid) allViolations.push(...check.violations);
    }
    if (allViolations.length > 0) {
      throw new ContractOwnershipValidationError(allViolations);
    }
  }

  const postCoalesceById = new Map(working.map((w) => [w.id, w]));
  const addPostCoalesceAcyclicDep = (from: string, to: string): boolean => {
    if (from === to || canReach(to, from, depsView)) return false;
    const fromU = postCoalesceById.get(from)!.unitId;
    const toU = postCoalesceById.get(to)!.unitId;
    if (fromU !== toU && !unitReachable.get(fromU)?.has(toU)) return false;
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

  // Precompute per-task outgoing/incoming graph metrics in a single O(E) pass
  const finalTaskBySym = new Map<number, WorkingTask[]>();
  for (const w of working) {
    for (const sid of w.symbolIds) {
      pushMap(finalTaskBySym, sid, w);
    }
  }
  const ownerUnitByFile = new Map<string, string>();
  for (const u of units) {
    for (const sf of u.sourceFiles) ownerUnitByFile.set(sf, u.id);
  }
  const skeletonPathsByUnit = new Map<string, Set<string>>();
  for (const u of units) {
    const s = new Set<string>((skeletonInventory.unitFiles?.[u.id] ?? []).map(norm));
    for (const ph of skeletonInventory.placeholders) {
      if (ph.unitId === u.id) s.add(norm(ph.filePath));
    }
    skeletonPathsByUnit.set(u.id, s);
  }

  const outboundByTask = new Map<string, Set<string>>(working.map((w) => [w.id, new Set()]));
  const crossUnitFanInByTask = new Map<string, Set<string>>(working.map((w) => [w.id, new Set()]));
  const crossUnitFanOutByTask = new Map<string, Set<string>>(working.map((w) => [w.id, new Set()]));
  const crossUnitExportedSymsByTask = new Map<string, Set<number>>(working.map((w) => [w.id, new Set()]));
  const outgoingCallsByTask = new Map<string, { callerId: number; targetText: string }[]>(
    working.map((w) => [w.id, []]),
  );

  for (const e of graph.callEdges) {
    const callerTask = findSymbolTask(finalTaskBySym, e.caller_id, e.call_line);
    const calleeTask = e.callee_id !== null ? findSymbolTask(finalTaskBySym, e.callee_id) : undefined;
    const callerUnit = callerTask?.unitId ?? ownerUnitByFile.get(e.caller_file_path);
    const calleeUnit = calleeTask?.unitId ?? (e.callee_file_path ? ownerUnitByFile.get(e.callee_file_path) : undefined);

    if (callerTask && (e.callee_id === null || !callerTask.symbolIds.has(e.callee_id))) {
      outboundByTask.get(callerTask.id)!.add(
        e.callee_id !== null ? `sym:${e.callee_id}` : `name:${e.callee_name}`,
      );
      const calleeSym = e.callee_id !== null ? graph.symbolById.get(e.callee_id) : undefined;
      outgoingCallsByTask.get(callerTask.id)!.push({
        callerId: e.caller_id,
        targetText: calleeSym ? `${calleeSym.name} ${calleeSym.signature ?? ''}` : e.callee_name,
      });
    }

    if (callerUnit && calleeUnit && callerUnit !== calleeUnit && e.callee_id !== null) {
      const edgeKey = `call:${e.caller_id}->${e.callee_id}`;
      if (callerTask) crossUnitFanOutByTask.get(callerTask.id)!.add(edgeKey);
      if (calleeTask) {
        crossUnitFanInByTask.get(calleeTask.id)!.add(edgeKey);
        const calleeSym = graph.symbolById.get(e.callee_id);
        if (calleeSym?.is_exported === 1) {
          crossUnitExportedSymsByTask.get(calleeTask.id)!.add(e.callee_id);
        }
      }
    }
  }

  for (const r of graph.typeRefs) {
    if (r.symbol_id === null) continue;
    const srcTask = findSymbolTask(finalTaskBySym, r.symbol_id, r.ref_line);
    const dstTask = r.type_id !== null ? findSymbolTask(finalTaskBySym, r.type_id) : undefined;
    const srcUnit = srcTask?.unitId ?? (r.symbol_file_path ? ownerUnitByFile.get(r.symbol_file_path) : undefined);
    const dstUnit = dstTask?.unitId ?? (r.type_file_path ? ownerUnitByFile.get(r.type_file_path) : undefined);

    if (srcTask && (r.type_id === null || !srcTask.symbolIds.has(r.type_id))) {
      outboundByTask.get(srcTask.id)!.add(
        r.type_id !== null ? `type:${r.type_id}` : `typeName:${r.type_name}`,
      );
    }

    if (srcUnit && dstUnit && srcUnit !== dstUnit && r.type_id !== null) {
      const edgeKey = `type:${r.symbol_id}->${r.type_id}`;
      if (srcTask) crossUnitFanOutByTask.get(srcTask.id)!.add(edgeKey);
      if (dstTask) {
        crossUnitFanInByTask.get(dstTask.id)!.add(edgeKey);
        const dstSym = graph.symbolById.get(r.type_id);
        if (dstSym?.is_exported === 1) {
          crossUnitExportedSymsByTask.get(dstTask.id)!.add(r.type_id);
        }
      }
    }
  }

  const hasSymbolMetrics = graph.symbolMetricsById.size > 0;

  const tasks: TaskSpec[] = working.map((w) => {
    const unit = unitById.get(w.unitId)!;
    const fanOut = outboundByTask.get(w.id)!.size;
    const crossUnitFanIn = crossUnitFanInByTask.get(w.id)!.size;
    const crossUnitFanOut = crossUnitFanOutByTask.get(w.id)!.size;
    const crossUnitExportedRefs = crossUnitExportedSymsByTask.get(w.id)!.size;

    const isBarrel = w.chunk.ownedPaths.some((p) => {
      const b = posix.basename(p);
      return barrels.has(b) || barrels.has(`src/${b}`) || b === 'mod.rs' || b === 'index.ts' || b === '__init__.py';
    });
    const downstreamUnitCount = downstreamUnitCountById.get(w.unitId) ?? 0;
    const isTerminalPublic = unit.isPublicBoundary === true && downstreamUnitCount === 0;
    const unitSkelPaths = skeletonPathsByUnit.get(w.unitId);
    const intersectsSkeleton = unitSkelPaths !== undefined
      && w.chunk.ownedPaths.some((p) => unitSkelPaths.has(p));
    const touchesPublicApi =
      isBarrel
      || isTerminalPublic
      || (unit.isPublicBoundary === true && (intersectsSkeleton || crossUnitExportedRefs >= 10));

    // Executable functions: kind === 'function' || 'method' with >= 3 lines
    const execFns = w.chunk.symbols.filter((s) => {
      if (s.kind !== 'function' && s.kind !== 'method') return false;
      const metrics = graph.symbolMetricsById.get(s.id);
      const lineCount = metrics?.line_count ?? (s.end_line - s.start_line + 1);
      return lineCount >= 3;
    });
    const execFnIds = new Set(execFns.map((s) => s.id));
    const concFns = execFns.filter((s) =>
      CONCURRENCY_UNSAFE_RE.test(`${s.name} ${s.signature ?? ''}`),
    ).length;
    let concCalls = 0;
    for (const call of outgoingCallsByTask.get(w.id)!) {
      if (execFnIds.has(call.callerId) && CONCURRENCY_UNSAFE_RE.test(call.targetText)) {
        concCalls += 1;
      }
    }
    const touchesConcurrencyOrUnsafe =
      concFns >= 2
      || (execFns.length > 0 && concFns >= 1 && concFns / execFns.length >= 0.25)
      || concCalls >= 3;
    const heavyConcurrency = concFns >= 6 || concCalls >= 5;
    const wireFns = execFns.filter((s) =>
      WIRE_FORMAT_RE.test(`${s.name} ${s.signature ?? ''}`),
    ).length;

    let maxCyclomatic = 0;
    let scoreMaxCyclomatic = 0;
    let branchPoints = 0;
    let maxNesting = 0;
    if (hasSymbolMetrics) {
      for (const s of execFns) {
        const m = graph.symbolMetricsById.get(s.id);
        const cyc = m?.cyclomatic ?? 1;
        if (cyc > maxCyclomatic) maxCyclomatic = cyc;
        branchPoints += Math.max(0, cyc - 1);
        if ((m?.max_nesting ?? 0) > maxNesting) maxNesting = m!.max_nesting;
      }
      scoreMaxCyclomatic = maxCyclomatic;
    } else if (execFns.length > 0) {
      for (const s of execFns) {
        const spanLines = Math.max(1, s.end_line - s.start_line + 1);
        const estCyc = Math.max(1, Math.round(1 + spanLines / 15));
        if (estCyc > scoreMaxCyclomatic) scoreMaxCyclomatic = estCyc;
        branchPoints += Math.max(0, estCyc - 1);
      }
    }

    const execLines = estimateLines(execFns);
    const isFacadeOrShared = isBarrel || w.sequentialAfter.size > 0 || w.chunk.ownedPaths.some((p) => sharedPaths.has(p));
    const seqAfter = [...w.sequentialAfter].sort(cmp);
    const deferredCycleDeps = [...w.deferredCycleDeps].filter((d) => !w.deps.has(d) && d !== w.id).sort(cmp);

    const { difficulty, difficultyScore } = classifyDifficulty({
      estimatedLines: w.chunk.estimatedLines,
      execLines,
      maxLines,
      maxCyclomatic,
      scoreMaxCyclomatic,
      branchPoints,
      maxNesting,
      crossUnitFanIn,
      crossUnitFanOut,
      touchesConcurrencyOrUnsafe,
      heavyConcurrency,
      wireFns,
      touchesPublicApi,
      isTerminalPublic,
      execFnCount: execFns.length,
      sourceFileCount: w.chunk.sourceFiles.length,
      deferredCycleDepCount: deferredCycleDeps.length,
    });

    return {
      id: w.id,
      unitId: w.unitId,
      name: w.chunk.name,
      description: `Migrate ${w.chunk.sourceFiles.join(', ')} into ${w.chunk.ownedPaths.join(', ')}`,
      sourceFiles: [...w.chunk.sourceFiles],
      ...(w.chunk.sourceRanges ? { sourceRanges: w.chunk.sourceRanges } : {}),
      symbolNames: [...new Set(w.chunk.symbols.map((s) => s.name))].sort(cmp),
      ownedPaths: [...w.chunk.ownedPaths],
      ...(w.chunk.facadeFiles && w.chunk.facadeFiles.length > 0 ? { facadeFiles: [...w.chunk.facadeFiles] } : {}),
      dependsOn: [...w.deps].sort(cmp),
      ...(seqAfter.length > 0 ? { sequentialAfter: seqAfter } : {}),
      difficulty,
      difficultyScore,
      maxCyclomatic,
      crossUnitFanIn,
      crossUnitFanOut,
      ...(deferredCycleDeps.length > 0 ? { deferredCycleDeps } : {}),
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

  const placeholderViolations: ContractOwnershipViolation[] = [];
  const placeholderObligations: ObligationRecord[] = [];
  for (const ph of skeletonInventory.placeholders) {
    const file = norm(ph.filePath);
    const unitTasks = tasksByUnit.get(ph.unitId) ?? [];
    const pathMatches = unitTasks.filter((t) => t.ownedPaths.includes(file));
    let owner: TaskSpec | undefined;
    if (ph.ownerTaskId !== undefined) {
      owner = pathMatches.find((t) => t.id === ph.ownerTaskId);
      if (!owner) {
        placeholderViolations.push({
          code: 'placeholder-owner-mismatch',
          unitId: ph.unitId,
          taskId: ph.ownerTaskId,
          filePath: file,
          message: `Skeleton placeholder "${file}#${ph.symbolName}" in unit "${ph.unitId}" declares ownerTaskId="${ph.ownerTaskId}", which does not own "${file}".`,
        });
        continue;
      }
    } else {
      owner =
        pathMatches.find((t) => t.symbolNames.includes(ph.symbolName))
        ?? pathMatches[pathMatches.length - 1];
      if (!owner) {
        placeholderViolations.push({
          code: 'placeholder-unowned',
          unitId: ph.unitId,
          filePath: file,
          message: `Skeleton placeholder "${file}#${ph.symbolName}" in unit "${ph.unitId}" has no owning task whose ownedPaths includes "${file}".`,
        });
        continue;
      }
    }
    placeholderObligations.push({
      id: ph.id ?? `skeleton-placeholder:${ph.unitId}:${file}:${ph.symbolName}`,
      kind: 'skeleton-placeholder' as const,
      subject: `${file}#${ph.symbolName}`,
      ownerTaskId: owner.id,
      unitId: ph.unitId,
      status: 'open' as const,
    });
  }
  if (placeholderViolations.length > 0) {
    throw new ContractOwnershipValidationError(placeholderViolations);
  }
  placeholderObligations.sort((a, b) => cmp(a.id, b.id));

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
