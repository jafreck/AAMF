/**
 * Smart task label disambiguation and shared-prefix stripping for compact
 * SVG DAG cards.
 *
 * @module observability/layout/labels
 */

import type { TaskProgressEntry, UnitProgressEntry } from "../progress-types.js";
import {
  LEADING_LABEL_SEP_RE,
  MIN_MEANINGFUL_LABEL_CHARS,
  MIN_SHARED_PREFIX_CHARS,
  UNIT_STOPWORDS,
  lookupTelemetry,
  type GraphLayoutTelemetry,
} from "./types.js";
import { isLifecycleTaskId } from "./lifecycle.js";

function stripLeadingSeparators(value: string): string {
  return value.replace(LEADING_LABEL_SEP_RE, '').trim();
}

function extractPrimaryFileStem(ownedPaths?: readonly string[]): string | undefined {
  if (!ownedPaths || ownedPaths.length === 0) return undefined;
  let fallback: string | undefined;
  for (const rawPath of ownedPaths) {
    const trimmed = rawPath.trim();
    if (!trimmed) continue;
    const segments = trimmed.split(/[/\\]+/).filter((s) => s.length > 0);
    const base = segments[segments.length - 1];
    if (!base) continue;
    const dotIdx = base.lastIndexOf('.');
    const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
    if (!stem) continue;
    if (fallback === undefined) fallback = stem;
    const lower = stem.toLowerCase();
    if (lower !== 'mod' && lower !== 'lib' && lower !== 'index') {
      return stem;
    }
  }
  return fallback;
}

function isWordBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || !/[a-zA-Z0-9]/.test(ch);
}

/**
 * Produce a concise, card-friendly display label for a single task by stripping
 * redundant leading prefixes shared with `unitName` (when the remaining text is
 * still meaningful, >= 4 chars), falling back to the primary owned file stem or
 * `taskId` when `taskName` is blank.
 */
export function disambiguateTaskLabel(
  taskName: string,
  unitName: string,
  taskId: string,
  ownedPaths?: readonly string[],
): string {
  const trimmed = taskName.trim();
  if (trimmed.length === 0) {
    return extractPrimaryFileStem(ownedPaths) ?? taskId;
  }

  const trimmedUnit = unitName.trim();
  if (trimmedUnit.length === 0) return trimmed;

  const lowerTask = trimmed.toLowerCase();
  const lowerUnit = trimmedUnit.toLowerCase();

  // 1. Exact leading match against full unitName at a word boundary
  if (lowerTask.startsWith(lowerUnit) && isWordBoundaryChar(trimmed[trimmedUnit.length])) {
    const remainder = stripLeadingSeparators(trimmed.slice(trimmedUnit.length));
    if (remainder.length >= MIN_MEANINGFUL_LABEL_CHARS) return remainder;
  }

  // 2. Leading match against non-stopword tokens of unitName
  const unitWords = new Set(
    lowerUnit
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 0 && !UNIT_STOPWORDS.has(w)),
  );
  if (unitWords.size === 0) return trimmed;

  let cursor = 0;
  let matchedWords = 0;
  while (cursor < trimmed.length) {
    const wordMatch = /^[a-zA-Z0-9]+/.exec(trimmed.slice(cursor));
    if (!wordMatch) break;
    const word = wordMatch[0]!;
    if (!unitWords.has(word.toLowerCase())) break;
    cursor += word.length;
    matchedWords += 1;
    const sepMatch = LEADING_LABEL_SEP_RE.exec(trimmed.slice(cursor));
    if (!sepMatch) break;
    cursor += sepMatch[0]!.length;
  }

  if (matchedWords > 0) {
    const remainder = stripLeadingSeparators(trimmed.slice(cursor));
    if (remainder.length >= MIN_MEANINGFUL_LABEL_CHARS) return remainder;
  }

  return trimmed;
}

interface LabelToken {
  readonly key: string;
  readonly end: number;
}

interface PrefixTrieNode {
  readonly depth: number;
  readonly indices: number[];
  readonly children: Map<string, PrefixTrieNode>;
}

function tokenizeLabelWords(label: string): LabelToken[] {
  const tokens: LabelToken[] = [];
  const re = /[^\s:/—–|·•]+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(label)) !== null) {
    const raw = match[0];
    const key = raw.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '').toLowerCase();
    if (key.length > 0) {
      tokens.push({ key, end: match.index + raw.length });
    }
  }
  return tokens;
}

function stripSharedWordPrefixes(labels: string[]): void {
  const tokenized = labels.map((label) => tokenizeLabelWords(label));
  const root: PrefixTrieNode = { depth: 0, indices: [], children: new Map() };

  for (let i = 0; i < tokenized.length; i += 1) {
    let curr = root;
    for (const token of tokenized[i]!) {
      let next = curr.children.get(token.key);
      if (!next) {
        next = { depth: curr.depth + 1, indices: [], children: new Map() };
        curr.children.set(token.key, next);
      }
      next.indices.push(i);
      curr = next;
    }
  }

  const getPrefixCharLen = (node: PrefixTrieNode): number =>
    tokenized[node.indices[0]!]![node.depth - 1]!.end;

  const stripAtDepth = (idx: number, depth: number): string =>
    stripLeadingSeparators(labels[idx]!.slice(tokenized[idx]![depth - 1]!.end));

  const visit = (node: PrefixTrieNode): void => {
    for (const child of node.children.values()) {
      if (child.indices.length < 2) continue;

      const chain: PrefixTrieNode[] = [child];
      let curr = child;
      while (curr.children.size === 1) {
        const onlyChild = curr.children.values().next().value!;
        if (onlyChild.indices.length !== child.indices.length) break;
        chain.push(onlyChild);
        curr = onlyChild;
      }

      if (getPrefixCharLen(curr) < MIN_SHARED_PREFIX_CHARS) {
        visit(curr);
        continue;
      }

      // Prefer the deepest prefix >= 12 chars that preserves a >= 4-char remainder for every task in the group;
      // otherwise use the deepest prefix >= 12 chars and only strip tasks whose remainder is >= 4 chars.
      let chosen: PrefixTrieNode | undefined;
      for (let k = chain.length - 1; k >= 0; k -= 1) {
        const cand = chain[k]!;
        if (getPrefixCharLen(cand) < MIN_SHARED_PREFIX_CHARS) break;
        if (cand.indices.every((idx) => stripAtDepth(idx, cand.depth).length >= MIN_MEANINGFUL_LABEL_CHARS)) {
          chosen = cand;
          break;
        }
      }
      chosen ??= curr;

      for (const idx of chosen.indices) {
        const rem = stripAtDepth(idx, chosen.depth);
        if (rem.length >= MIN_MEANINGFUL_LABEL_CHARS) {
          labels[idx] = rem;
        }
      }
    }
  };

  visit(root);
}

/**
 * Batch-disambiguate task display labels within a single compilation unit:
 * 1. Strips redundant leading prefixes shared with `unitName`.
 * 2. Detects >= 2 tasks sharing a long common word prefix (>= 12 chars) and
 *    strips that boilerplate prefix so each card's distinguishing suffix is visible.
 * 3. Falls back to the primary target file stem from `ownedPaths` or `taskId`
 *    when a stripped label is empty or collides with another task in the unit.
 */
export function disambiguateUnitTaskLabels(
  tasks: readonly { readonly taskId: string; readonly name: string; readonly ownedPaths?: readonly string[] }[],
  unitName: string,
): ReadonlyMap<string, string> {
  if (tasks.length === 0) return new Map();

  const labels = tasks.map((t) => disambiguateTaskLabel(t.name, unitName, t.taskId, t.ownedPaths));
  if (tasks.length >= 2) {
    stripSharedWordPrefixes(labels);
  }

  const labelCounts = new Map<string, number>();
  for (const label of labels) {
    const key = label.toLowerCase();
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }

  // First fallback pass: replace empty or colliding labels with primary owned file stem or taskId
  const needsFallback = new Set<number>();
  for (let i = 0; i < labels.length; i += 1) {
    const label = labels[i]!;
    if (label.length === 0 || (labelCounts.get(label.toLowerCase()) ?? 0) > 1) {
      needsFallback.add(i);
      labels[i] = extractPrimaryFileStem(tasks[i]!.ownedPaths) ?? tasks[i]!.taskId;
    }
  }

  // Second pass: if a file-stem fallback still collides within the unit, fall back to taskId
  if (needsFallback.size > 0) {
    const resolvedCounts = new Map<string, number>();
    for (const label of labels) {
      const key = label.toLowerCase();
      resolvedCounts.set(key, (resolvedCounts.get(key) ?? 0) + 1);
    }
    for (const idx of needsFallback) {
      if ((resolvedCounts.get(labels[idx]!.toLowerCase()) ?? 0) > 1) {
        labels[idx] = tasks[idx]!.taskId;
      }
    }
  }

  const result = new Map<string, string>();
  for (let i = 0; i < tasks.length; i += 1) {
    result.set(tasks[i]!.taskId, labels[i]!);
  }
  return result;
}


export function buildDisplayNamesByTaskId(
  tasks: readonly TaskProgressEntry[],
  unitById: ReadonlyMap<string, UnitProgressEntry>,
  telemetry?: GraphLayoutTelemetry,
): Map<string, string> {
  const displayNames = new Map<string, string>();
  const leavesByUnit = new Map<string, Array<{
    readonly taskId: string;
    readonly name: string;
    readonly ownedPaths?: readonly string[];
  }>>();

  for (const entry of tasks) {
    if (isLifecycleTaskId(entry.taskId)) {
      displayNames.set(entry.taskId, entry.name || entry.taskId);
      continue;
    }
    const taskTelemetry = lookupTelemetry(telemetry?.tasks, entry.taskId);
    const ownedPaths = taskTelemetry?.ownedPaths ?? entry.ownedPaths;
    const item = {
      taskId: entry.taskId,
      name: entry.name || entry.taskId,
      ...(ownedPaths !== undefined ? { ownedPaths } : {}),
    };
    const list = leavesByUnit.get(entry.unitId);
    if (list) list.push(item);
    else leavesByUnit.set(entry.unitId, [item]);
  }

  for (const [unitId, unitLeaves] of leavesByUnit.entries()) {
    const unitName = unitById.get(unitId)?.name ?? unitId;
    const resolved = disambiguateUnitTaskLabels(unitLeaves, unitName);
    for (const [taskId, label] of resolved.entries()) {
      displayNames.set(taskId, label);
    }
  }

  return displayNames;
}

