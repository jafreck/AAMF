/**
 * Stage 1 deterministic ArchitectureProposal structural and graph validation.
 *
 * @module analysis/decomposer/proposal-validation
 */

import { findStronglyConnectedComponents } from '@jafreck/lore';
import type { CycleBreak, MigrationSpec } from '../../spec/index.js';
import { isPathInsidePrefix } from '../../workspace/paths.js';
import type { SourceGraphSnapshot } from '../source-index.js';
import {
  WEAK_METHODS,
  WEAK_REF_KINDS,
  WEAK_SYMBOL_KINDS,
  cmp,
  norm,
  pushMap,
  transitiveReachability,
  type ArchitectureProposal,
  type ProposalValidationResult,
  type ProposalViolation,
  type ProposalViolationCode,
  type ProposedUnit,
} from './types.js';

function hasBoundaryContract(
  a: string,
  b: string,
  unitById: ReadonlyMap<string, ProposedUnit>,
  cycleBreaks: readonly CycleBreak[],
): boolean {
  if (unitById.get(a)?.externalContract || unitById.get(b)?.externalContract) return true;
  return cycleBreaks.some(
    (cb) =>
      (cb.fromUnit === a && cb.toUnit === b)
      || (cb.fromUnit === b && cb.toUnit === a)
      || Boolean(cb.units?.includes(a) && cb.units?.includes(b)),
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

  const targetOwners = new Map<string, Set<string>>();
  const addTarget = (path: string, owner: string): void => {
    const normalized = norm(path);
    const owners = targetOwners.get(normalized) ?? new Set<string>();
    owners.add(owner);
    targetOwners.set(normalized, owners);
  };
  const targetInside = (path: string, root: string): boolean => {
    const p = norm(path);
    return !/^(?:\/|[A-Za-z]:\/|\.\.(?:\/|$))/.test(p) && isPathInsidePrefix(p, root);
  };
  for (const [i, unit] of proposal.units.entries()) {
    if (!targetInside(unit.targetPath, '.')) {
      fail('invalid-target-ownership', `Invalid unit target "${unit.targetPath}".`, { unitIds: [unit.id] });
    }
    for (const other of proposal.units.slice(i + 1)) {
      if (targetInside(unit.targetPath, other.targetPath) || targetInside(other.targetPath, unit.targetPath)) {
        fail('target-path-collision', `Units "${unit.id}" and "${other.id}" have overlapping write roots.`, { unitIds: [unit.id, other.id] });
      }
    }
  }
  for (const [rawFile, rawTarget] of Object.entries(proposal.fileMappings ?? {})) {
    const file = norm(rawFile);
    const owner = ownerOf.get(file);
    const target = norm(rawTarget);
    if (owner) addTarget(target, owner);
    if (owner && !targetInside(target, unitById.get(owner)!.targetPath)) {
      fail('invalid-target-ownership', `Mapped target "${target}" for "${file}" is outside owning unit "${owner}" (${unitById.get(owner)!.targetPath}).`, { unitIds: [owner], sourceFiles: [file] });
    }
  }
  for (const [rawFile, splits] of Object.entries(proposal.submoduleSplits ?? {})) {
    const owner = ownerOf.get(norm(rawFile));
    if (!owner) continue;
    for (const split of splits) {
      const target = norm(split.targetPath);
      addTarget(target, owner);
      if (!targetInside(target, unitById.get(owner)!.targetPath)) {
        fail('invalid-target-ownership', `Split target "${target}" is outside owning unit "${owner}" (${unitById.get(owner)!.targetPath}).`, { unitIds: [owner], sourceFiles: [norm(rawFile)] });
      }
    }
  }
  const sortedTargets = [...targetOwners].sort(([a], [b]) => cmp(a, b));
  for (let i = 0; i < sortedTargets.length; i++) {
    const [path, owners] = sortedTargets[i]!;
    if (owners.size > 1) {
      const ids = [...owners].sort(cmp);
      fail('target-path-collision', `Target path "${path}" is claimed by units ${ids.join(', ')}.`, { unitIds: ids });
    }
    for (const [other, otherOwners] of sortedTargets.slice(i + 1)) {
      if (path === other || targetInside(other, path) || targetInside(path, other)) {
        const ids = [...new Set([...owners, ...otherOwners])].sort(cmp);
        if (ids.length > 1) fail('target-path-collision', `Target paths "${path}" and "${other}" collide across units ${ids.join(', ')}.`, { unitIds: ids });
      }
    }
  }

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
      fail('cross-unit-call-scc', `Call SCC [${scc.join(', ') }] spans units (${units.join(', ')}) without an explicit boundary contract or cycle break.`, { unitIds: units, sourceFiles: scc });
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
