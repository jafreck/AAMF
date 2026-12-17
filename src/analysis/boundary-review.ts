/**
 * $0 Deterministic Lore Boundary Review Report (Stage 1).
 *
 * Inspects SCIP source call edges, type edges, header-owned constants, and
 * unresolved macro/callback edges both before and after `architect` proposes
 * compilation unit boundaries so shared abstractions can be lifted upfront
 * without blindly rejecting valid target DAGs on raw source-language edges.
 *
 * @module analysis/boundary-review
 */

import { extname } from 'node:path';
import { z } from 'zod';
import type { SourceGraphSnapshot } from './source-index.js';
import { normalizeSourcePath } from './source-index.js';
import type { ArchitectureProposal } from './task-decomposer.js';

const HEADER_EXTENSIONS = new Set(['.h', '.hpp', '.hh', '.hxx', '.d.ts', '.inc']);
const CONSTANT_KINDS = new Set(['constant', 'const', 'enum', 'enum_member', 'macro', 'type_alias', 'typedef', 'struct', 'interface', 'trait']);
const WEAK_METHODS = new Set(['unresolved', 'heuristic', 'fuzzy']);
const MACRO_OR_CALLBACK_KINDS = new Set(['macro', 'preprocessor', 'callback', 'function_pointer', 'indirect']);

export const HeaderConstantHubSchema = z.object({
  filePath: z.string().min(1),
  unitId: z.string().min(1).optional(),
  symbolName: z.string(),
  kind: z.string(),
  referencedByFiles: z.array(z.string().min(1)),
  referencedByUnits: z.array(z.string().min(1)).optional(),
}).strict();

export interface HeaderConstantHub {
  readonly filePath: string;
  readonly unitId?: string;
  readonly symbolName: string;
  readonly kind: string;
  readonly referencedByFiles: readonly string[];
  readonly referencedByUnits?: readonly string[];
}

export const UnresolvedMacroCallbackEdgeSchema = z.object({
  fromFile: z.string().min(1),
  toFile: z.string().min(1).optional(),
  fromUnit: z.string().min(1).optional(),
  toUnit: z.string().min(1).optional(),
  symbolName: z.string(),
  refKind: z.string(),
  resolutionMethod: z.string(),
}).strict();

export interface UnresolvedMacroCallbackEdge {
  readonly fromFile: string;
  readonly toFile?: string;
  readonly fromUnit?: string;
  readonly toUnit?: string;
  readonly symbolName: string;
  readonly refKind: string;
  readonly resolutionMethod: string;
}

export const CrossUnitCallEdgeSummarySchema = z.object({
  fromUnit: z.string().min(1),
  toUnit: z.string().min(1),
  fromFile: z.string().min(1),
  toFile: z.string().min(1),
  calleeName: z.string(),
  count: z.number().int().nonnegative(),
}).strict();

export interface CrossUnitCallEdgeSummary {
  readonly fromUnit: string;
  readonly toUnit: string;
  readonly fromFile: string;
  readonly toFile: string;
  readonly calleeName: string;
  readonly count: number;
}

export const CrossUnitTypeEdgeSummarySchema = z.object({
  fromUnit: z.string().min(1),
  toUnit: z.string().min(1),
  fromFile: z.string().min(1),
  toFile: z.string().min(1),
  typeName: z.string(),
  refKind: z.string(),
}).strict();

export interface CrossUnitTypeEdgeSummary {
  readonly fromUnit: string;
  readonly toUnit: string;
  readonly fromFile: string;
  readonly toFile: string;
  readonly typeName: string;
  readonly refKind: string;
}

export const InvertedBoundaryEdgeSchema = z.object({
  fromUnit: z.string().min(1),
  toUnit: z.string().min(1),
  kind: z.enum(['call', 'type']),
  symbolName: z.string(),
  fromFile: z.string().min(1),
  toFile: z.string().min(1),
  strictInversion: z.boolean(),
  documentedByContract: z.boolean().optional(),
}).strict();

export interface InvertedBoundaryEdge {
  readonly fromUnit: string;
  readonly toUnit: string;
  readonly kind: 'call' | 'type';
  readonly symbolName: string;
  readonly fromFile: string;
  readonly toFile: string;
  /** True when `toUnit` transitively depends on `fromUnit` (strict DAG inversion). */
  readonly strictInversion: boolean;
  /** True when an explicit `cycleBreak` or unit `externalContract` documents this cross-unit seam. */
  readonly documentedByContract?: boolean;
}

export interface PreProposalBoundaryReport {
  readonly headerOwnedConstants: readonly HeaderConstantHub[];
  readonly unresolvedMacroOrCallbackEdges: readonly UnresolvedMacroCallbackEdge[];
  readonly topCrossFileHubs: readonly { readonly filePath: string; readonly inboundFileCount: number; readonly outboundFileCount: number }[];
  readonly summaryMarkdown: string;
}

export const ProposalBoundaryReviewSchema = z.object({
  crossUnitCallEdges: z.array(CrossUnitCallEdgeSummarySchema),
  crossUnitTypeEdges: z.array(CrossUnitTypeEdgeSummarySchema),
  invertedEdges: z.array(InvertedBoundaryEdgeSchema),
  headerOwnedConstants: z.array(HeaderConstantHubSchema),
  unresolvedMacroOrCallbackEdges: z.array(UnresolvedMacroCallbackEdgeSchema),
  summaryMarkdown: z.string(),
}).strict();

export interface ProposalBoundaryReview {
  readonly crossUnitCallEdges: readonly CrossUnitCallEdgeSummary[];
  readonly crossUnitTypeEdges: readonly CrossUnitTypeEdgeSummary[];
  readonly invertedEdges: readonly InvertedBoundaryEdge[];
  readonly headerOwnedConstants: readonly HeaderConstantHub[];
  readonly unresolvedMacroOrCallbackEdges: readonly UnresolvedMacroCallbackEdge[];
  readonly summaryMarkdown: string;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isHeaderOrSharedDefFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  const ext = extname(lower);
  if (HEADER_EXTENSIONS.has(ext) || lower.endsWith('.d.ts')) return true;
  return /(?:^|\/)(?:constants|consts|types|errors|abi|defs)\.[^/]+$/.test(lower);
}

function buildTransitiveDeps(proposal: ArchitectureProposal): Map<string, Set<string>> {
  const depMap = new Map<string, readonly string[]>(
    proposal.units.map((u) => [u.id, u.dependsOn]),
  );
  const cache = new Map<string, Set<string>>();
  const visit = (id: string, stack: Set<string>): Set<string> => {
    const hit = cache.get(id);
    if (hit) return hit;
    const out = new Set<string>();
    if (stack.has(id)) return out;
    stack.add(id);
    for (const d of depMap.get(id) ?? []) {
      out.add(d);
      for (const t of visit(d, stack)) out.add(t);
    }
    stack.delete(id);
    cache.set(id, out);
    return out;
  };
  for (const u of proposal.units) visit(u.id, new Set());
  return cache;
}

function collectUnresolvedMacroOrCallbackEdges(
  graph: SourceGraphSnapshot,
  ownerOf?: ReadonlyMap<string, string>,
): UnresolvedMacroCallbackEdge[] {
  const seen = new Set<string>();
  const out: UnresolvedMacroCallbackEdge[] = [];

  for (const edge of graph.callEdges) {
    const method = (edge.resolution_method ?? '').toLowerCase();
    const isWeak = WEAK_METHODS.has(method) || MACRO_OR_CALLBACK_KINDS.has(method);
    if (!isWeak) continue;
    const fromFile = normalizeSourcePath(edge.caller_file_path);
    const toFile = edge.callee_file_path ? normalizeSourcePath(edge.callee_file_path) : undefined;
    const key = `call:${fromFile}:${toFile ?? ''}:${edge.callee_name}:${method}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      fromFile,
      ...(toFile ? { toFile } : {}),
      ...(ownerOf?.get(fromFile) ? { fromUnit: ownerOf.get(fromFile) } : {}),
      ...(toFile && ownerOf?.get(toFile) ? { toUnit: ownerOf.get(toFile) } : {}),
      symbolName: edge.callee_name,
      refKind: 'call',
      resolutionMethod: edge.resolution_method,
    });
  }

  for (const ref of graph.typeRefs) {
    const method = (ref.resolution_method ?? '').toLowerCase();
    const refKind = (ref.ref_kind ?? '').toLowerCase();
    const typeKind = (ref.type_kind ?? '').toLowerCase();
    const isMacroOrUnresolved =
      WEAK_METHODS.has(method)
      || MACRO_OR_CALLBACK_KINDS.has(refKind)
      || MACRO_OR_CALLBACK_KINDS.has(typeKind);
    if (!isMacroOrUnresolved) continue;
    const fromFile = ref.symbol_file_path ? normalizeSourcePath(ref.symbol_file_path) : undefined;
    if (!fromFile) continue;
    const toFile = ref.type_file_path ? normalizeSourcePath(ref.type_file_path) : undefined;
    const key = `type:${fromFile}:${toFile ?? ''}:${ref.type_name}:${refKind}:${method}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      fromFile,
      ...(toFile ? { toFile } : {}),
      ...(ownerOf?.get(fromFile) ? { fromUnit: ownerOf.get(fromFile) } : {}),
      ...(toFile && ownerOf?.get(toFile) ? { toUnit: ownerOf.get(toFile) } : {}),
      symbolName: ref.type_name,
      refKind: ref.ref_kind,
      resolutionMethod: ref.resolution_method,
    });
  }

  return out.sort((a, b) => cmp(a.fromFile, b.fromFile) || cmp(a.symbolName, b.symbolName));
}

function collectHeaderOwnedConstants(
  graph: SourceGraphSnapshot,
  ownerOf?: ReadonlyMap<string, string>,
): HeaderConstantHub[] {
  const refFilesByHeaderSym = new Map<string, { filePath: string; symbolName: string; kind: string; files: Set<string> }>();

  const recordRef = (defFile: string, symName: string, kind: string, fromFile: string): void => {
    if (!isHeaderOrSharedDefFile(defFile) || defFile === fromFile) return;
    if (!CONSTANT_KINDS.has(kind.toLowerCase())) return;
    const key = `${defFile}::${symName}`;
    let entry = refFilesByHeaderSym.get(key);
    if (!entry) {
      entry = { filePath: defFile, symbolName: symName, kind, files: new Set() };
      refFilesByHeaderSym.set(key, entry);
    }
    entry.files.add(fromFile);
  };

  for (const ref of graph.typeRefs) {
    if (!ref.type_file_path || !ref.symbol_file_path) continue;
    recordRef(
      normalizeSourcePath(ref.type_file_path),
      ref.type_name,
      ref.type_kind ?? ref.ref_kind,
      normalizeSourcePath(ref.symbol_file_path),
    );
  }
  for (const rel of graph.relationships) {
    if (!rel.target_file_path || !rel.source_file_path) continue;
    recordRef(
      normalizeSourcePath(rel.target_file_path),
      rel.target_symbol_name,
      rel.target_kind ?? rel.relationship_type,
      normalizeSourcePath(rel.source_file_path),
    );
  }
  // Also surface header-defined constants/macros directly from symbols table when referenced or numerous
  for (const sym of graph.symbols) {
    if (!sym.file_path) continue;
    const defFile = normalizeSourcePath(sym.file_path);
    if (!isHeaderOrSharedDefFile(defFile)) continue;
    if (!CONSTANT_KINDS.has(sym.kind.toLowerCase())) continue;
    const key = `${defFile}::${sym.name}`;
    if (!refFilesByHeaderSym.has(key)) {
      refFilesByHeaderSym.set(key, {
        filePath: defFile,
        symbolName: sym.name,
        kind: sym.kind,
        files: new Set(),
      });
    }
  }

  const out: HeaderConstantHub[] = [];
  for (const entry of refFilesByHeaderSym.values()) {
    const referencedByFiles = [...entry.files].sort(cmp);
    const unitId = ownerOf?.get(entry.filePath);
    const referencedByUnits = ownerOf
      ? [...new Set(referencedByFiles.map((f) => ownerOf.get(f)).filter((u): u is string => Boolean(u) && u !== unitId))].sort(cmp)
      : undefined;

    // Keep entries referenced across multiple files/units (or header constants in small repos)
    const crossUnit = referencedByUnits && referencedByUnits.length > 0;
    if (crossUnit || referencedByFiles.length >= 2) {
      out.push({
        filePath: entry.filePath,
        ...(unitId ? { unitId } : {}),
        symbolName: entry.symbolName,
        kind: entry.kind,
        referencedByFiles,
        ...(referencedByUnits ? { referencedByUnits } : {}),
      });
    }
  }

  return out.sort(
    (a, b) =>
      (b.referencedByUnits?.length ?? b.referencedByFiles.length)
        - (a.referencedByUnits?.length ?? a.referencedByFiles.length)
      || cmp(a.filePath, b.filePath)
      || cmp(a.symbolName, b.symbolName),
  );
}

/**
 * Compute a $0 pre-proposal Lore Boundary Summary surfaced to `architect`
 * BEFORE Stage 1 proposes unit boundaries so shared constants, locking/error
 * types, and unresolved macro/callback seams are lifted cleanly upfront.
 */
export function computePreProposalBoundarySummary(
  graph: SourceGraphSnapshot,
): PreProposalBoundaryReport {
  const headerOwnedConstants = collectHeaderOwnedConstants(graph);
  const unresolvedMacroOrCallbackEdges = collectUnresolvedMacroOrCallbackEdges(graph);

  const inbound = new Map<string, Set<string>>();
  const outbound = new Map<string, Set<string>>();
  for (const [from, targets] of graph.fileCallAdjacency) {
    for (const to of targets) {
      if (from === to) continue;
      if (!outbound.has(from)) outbound.set(from, new Set());
      outbound.get(from)!.add(to);
      if (!inbound.has(to)) inbound.set(to, new Set());
      inbound.get(to)!.add(from);
    }
  }
  for (const ref of graph.typeRefs) {
    if (!ref.symbol_file_path || !ref.type_file_path) continue;
    const from = normalizeSourcePath(ref.symbol_file_path);
    const to = normalizeSourcePath(ref.type_file_path);
    if (from === to) continue;
    if (!outbound.has(from)) outbound.set(from, new Set());
    outbound.get(from)!.add(to);
    if (!inbound.has(to)) inbound.set(to, new Set());
    inbound.get(to)!.add(from);
  }

  const allHubs = new Set<string>([...inbound.keys(), ...outbound.keys()]);
  const topCrossFileHubs = [...allHubs]
    .map((filePath) => ({
      filePath,
      inboundFileCount: inbound.get(filePath)?.size ?? 0,
      outboundFileCount: outbound.get(filePath)?.size ?? 0,
    }))
    .filter((h) => h.inboundFileCount >= 2 || h.outboundFileCount >= 3)
    .sort((a, b) => (b.inboundFileCount - a.inboundFileCount) || (b.outboundFileCount - a.outboundFileCount) || cmp(a.filePath, b.filePath))
    .slice(0, 20);

  const lines: string[] = [
    'Use this $0 Lore boundary analysis to lift shared abstractions (e.g., error codes, concurrency traits, shared types, opaque handles) into foundational upstream units and capture cross-cutting invariants in `charter`.',
    'Note: Static call edges exclude unresolved/indirect calls (missing static evidence = unknown, not safe); shared-definition/header groupings below are optional hints where applicable to the source language.',
    '',
  ];

  if (topCrossFileHubs.length > 0) {
    lines.push('#### High Fan-In / Cross-File Hubs (Candidate Foundational Units)');
    for (const h of topCrossFileHubs.slice(0, 15)) {
      lines.push(`- \`${h.filePath}\`: ${h.inboundFileCount} inbound file(s), ${h.outboundFileCount} outbound file(s)`);
    }
    lines.push('');
  }

  if (headerOwnedConstants.length > 0) {
    lines.push('#### Shared Definition / Header-Owned Constants & Types (Optional Hint)');
    for (const hc of headerOwnedConstants.slice(0, 20)) {
      lines.push(`- \`${hc.filePath}\` \`${hc.symbolName}\` (${hc.kind}): referenced by ${hc.referencedByFiles.length} file(s)`);
    }
    lines.push('');
  }

  if (unresolvedMacroOrCallbackEdges.length > 0) {
    lines.push(`#### Unresolved Macro / Callback / Heuristic Edges (${unresolvedMacroOrCallbackEdges.length})`);
    for (const u of unresolvedMacroOrCallbackEdges.slice(0, 15)) {
      lines.push(`- \`${u.fromFile}\` -> ${u.toFile ? `\`${u.toFile}\`` : '(unresolved)'} \`${u.symbolName}\` (${u.refKind}/${u.resolutionMethod})`);
    }
    lines.push('');
  }

  if (
    topCrossFileHubs.length === 0
    && headerOwnedConstants.length === 0
    && unresolvedMacroOrCallbackEdges.length === 0
  ) {
    lines.push('*(No cross-file header hubs or unresolved macro/callback seams detected.)*');
  }

  return {
    headerOwnedConstants,
    unresolvedMacroOrCallbackEdges,
    topCrossFileHubs,
    summaryMarkdown: lines.join('\n').trim(),
  };
}

/**
 * Compute a $0 Lore Boundary Review Report for a candidate Stage 1
 * `ArchitectureProposal`: cross-unit call/type edges, inverted edges (upstream
 * referencing downstream), header-owned constants spanning units, and
 * unresolved macro/callback edges.
 */
export function computeProposalBoundaryReview(
  proposal: ArchitectureProposal,
  graph: SourceGraphSnapshot,
): ProposalBoundaryReview {
  const ownerOf = new Map<string, string>();
  const unitById = new Map(proposal.units.map((u) => [u.id, u]));
  for (const unit of proposal.units) {
    for (const f of unit.sourceFiles) {
      ownerOf.set(normalizeSourcePath(f), unit.id);
    }
  }
  const reachable = buildTransitiveDeps(proposal);
  const cycleBreaks = proposal.cycleBreaks ?? [];
  const isDocumentedPair = (a: string, b: string): boolean => {
    if (unitById.get(a)?.externalContract || unitById.get(b)?.externalContract) return true;
    return cycleBreaks.some(
      (cb) =>
        (cb.fromUnit === a && cb.toUnit === b)
        || (cb.fromUnit === b && cb.toUnit === a)
        || Boolean(cb.units?.includes(a) && cb.units?.includes(b)),
    );
  };

  // 1. Cross-unit call edges + inverted call edges
  const callAgg = new Map<string, CrossUnitCallEdgeSummary>();
  const invertedSeen = new Set<string>();
  const invertedEdges: InvertedBoundaryEdge[] = [];

  for (const edge of graph.callEdges) {
    const method = (edge.resolution_method ?? '').toLowerCase();
    if (WEAK_METHODS.has(method)) continue;
    const fromFile = normalizeSourcePath(edge.caller_file_path);
    const toFile = edge.callee_file_path ? normalizeSourcePath(edge.callee_file_path) : undefined;
    if (!toFile) continue;
    const fromUnit = ownerOf.get(fromFile);
    const toUnit = ownerOf.get(toFile);
    if (!fromUnit || !toUnit || fromUnit === toUnit) continue;

    const key = `${fromUnit}->${toUnit}:${fromFile}:${toFile}:${edge.callee_name}`;
    const prev = callAgg.get(key);
    if (prev) {
      callAgg.set(key, { ...prev, count: prev.count + 1 });
    } else {
      callAgg.set(key, {
        fromUnit,
        toUnit,
        fromFile,
        toFile,
        calleeName: edge.callee_name,
        count: 1,
      });
    }

    if (!reachable.get(fromUnit)?.has(toUnit)) {
      const invKey = `call:${fromUnit}->${toUnit}:${edge.callee_name}`;
      if (!invertedSeen.has(invKey)) {
        invertedSeen.add(invKey);
        const documentedByContract = isDocumentedPair(fromUnit, toUnit);
        invertedEdges.push({
          fromUnit,
          toUnit,
          kind: 'call',
          symbolName: edge.callee_name,
          fromFile,
          toFile,
          strictInversion: Boolean(reachable.get(toUnit)?.has(fromUnit)),
          ...(documentedByContract ? { documentedByContract: true } : {}),
        });
      }
    }
  }

  // 2. Cross-unit type/relationship edges + inverted type edges
  const typeSeen = new Set<string>();
  const crossUnitTypeEdges: CrossUnitTypeEdgeSummary[] = [];

  const visitType = (
    rawFrom: string | null,
    rawTo: string | null,
    typeName: string,
    refKind: string,
    method: string,
  ): void => {
    if (!rawFrom || !rawTo) return;
    if (WEAK_METHODS.has(method.toLowerCase()) || MACRO_OR_CALLBACK_KINDS.has(refKind.toLowerCase())) return;
    const fromFile = normalizeSourcePath(rawFrom);
    const toFile = normalizeSourcePath(rawTo);
    const fromUnit = ownerOf.get(fromFile);
    const toUnit = ownerOf.get(toFile);
    if (!fromUnit || !toUnit || fromUnit === toUnit) return;

    const key = `${fromUnit}->${toUnit}:${typeName}:${refKind}`;
    if (!typeSeen.has(key)) {
      typeSeen.add(key);
      crossUnitTypeEdges.push({ fromUnit, toUnit, fromFile, toFile, typeName, refKind });
    }
    if (!reachable.get(fromUnit)?.has(toUnit)) {
      const invKey = `type:${fromUnit}->${toUnit}:${typeName}`;
      if (!invertedSeen.has(invKey)) {
        invertedSeen.add(invKey);
        const documentedByContract = isDocumentedPair(fromUnit, toUnit);
        invertedEdges.push({
          fromUnit,
          toUnit,
          kind: 'type',
          symbolName: typeName,
          fromFile,
          toFile,
          strictInversion: Boolean(reachable.get(toUnit)?.has(fromUnit)),
          ...(documentedByContract ? { documentedByContract: true } : {}),
        });
      }
    }
  };

  for (const r of graph.typeRefs) {
    if (r.type_id !== null) {
      visitType(r.symbol_file_path, r.type_file_path, r.type_name, r.ref_kind, r.resolution_method);
    }
  }
  for (const r of graph.relationships) {
    if (r.target_symbol_id !== null) {
      visitType(r.source_file_path, r.target_file_path, r.target_symbol_name, r.relationship_type, r.resolution_method);
    }
  }

  const crossUnitCallEdges = [...callAgg.values()].sort(
    (a, b) => (b.count - a.count) || cmp(a.fromUnit, b.fromUnit) || cmp(a.toUnit, b.toUnit) || cmp(a.calleeName, b.calleeName),
  );
  crossUnitTypeEdges.sort(
    (a, b) => cmp(a.fromUnit, b.fromUnit) || cmp(a.toUnit, b.toUnit) || cmp(a.typeName, b.typeName),
  );
  invertedEdges.sort(
    (a, b) =>
      Number(b.strictInversion) - Number(a.strictInversion)
      || cmp(a.fromUnit, b.fromUnit)
      || cmp(a.toUnit, b.toUnit)
      || cmp(a.symbolName, b.symbolName),
  );

  const headerOwnedConstants = collectHeaderOwnedConstants(graph, ownerOf);
  const unresolvedMacroOrCallbackEdges = collectUnresolvedMacroOrCallbackEdges(graph, ownerOf);

  const lines: string[] = [
    '### $0 Lore Boundary Review Report',
    `- Cross-unit call edges: ${crossUnitCallEdges.length}`,
    `- Cross-unit type edges: ${crossUnitTypeEdges.length}`,
    `- Inverted/undeclared edges: ${invertedEdges.length}`,
    `- Shared definition / header-owned constants spanning units (optional hint): ${headerOwnedConstants.length}`,
    `- Unresolved macro/callback edges: ${unresolvedMacroOrCallbackEdges.length}`,
    '- Note: Static call edges exclude unresolved/indirect calls (missing evidence = unknown, not safe).',
    '',
  ];

  if (invertedEdges.length > 0) {
    lines.push('#### Inverted / Undeclared Cross-Unit Edges (Lift Shared Abstraction or Document Decoupling)');
    for (const inv of invertedEdges.slice(0, 25)) {
      const baseTag = inv.strictInversion ? 'INVERTED: upstream->downstream' : 'UNDECLARED';
      const tag = inv.documentedByContract ? `[${baseTag}; documented via contract/cycleBreak]` : `[${baseTag}]`;
      lines.push(`- ${tag} \`${inv.fromUnit}\` (${inv.fromFile}) -> \`${inv.toUnit}\` (${inv.toFile}) via ${inv.kind} \`${inv.symbolName}\``);
    }
    lines.push('');
  }

  if (headerOwnedConstants.length > 0) {
    lines.push('#### Shared Definition / Header-Owned Constants Referenced Across Units (Optional Hint)');
    for (const hc of headerOwnedConstants.slice(0, 20)) {
      const ownerLabel = hc.unitId ? `unit \`${hc.unitId}\`` : 'unassigned';
      const consumers = hc.referencedByUnits?.join(', ') || `${hc.referencedByFiles.length} file(s)`;
      lines.push(`- \`${hc.filePath}\` (${ownerLabel}) \`${hc.symbolName}\` (${hc.kind}) -> consumed by: ${consumers}`);
    }
    lines.push('');
  }

  if (unresolvedMacroOrCallbackEdges.length > 0) {
    lines.push('#### Unresolved Macro / Callback Edges');
    for (const u of unresolvedMacroOrCallbackEdges.slice(0, 15)) {
      lines.push(`- \`${u.fromUnit ?? u.fromFile}\` -> \`${u.toUnit ?? u.toFile ?? 'unresolved'}\` \`${u.symbolName}\` (${u.refKind}/${u.resolutionMethod})`);
    }
    lines.push('');
  }

  return {
    crossUnitCallEdges,
    crossUnitTypeEdges,
    invertedEdges,
    headerOwnedConstants,
    unresolvedMacroOrCallbackEdges,
    summaryMarkdown: lines.join('\n').trim(),
  };
}
