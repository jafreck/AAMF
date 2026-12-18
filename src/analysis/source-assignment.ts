import type { SymbolRow } from '@jafreck/lore';
import type { TaskSpec } from '../spec/index.js';
import type { SourceGraphSnapshot } from './source-index.js';

type Descriptor = NonNullable<TaskSpec['sourceSymbols']>[number];
type Range = NonNullable<TaskSpec['sourceRanges']>[number];
const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function describe(symbol: SymbolRow): Descriptor {
  if (!symbol.file_path) throw new Error(`Indexed symbol ${symbol.name} has no file path`);
  return {
    filePath: symbol.file_path, startLine: symbol.start_line, endLine: symbol.end_line,
    name: symbol.name, kind: symbol.kind,
    startCharacter: symbol.start_character ?? null, endCharacter: symbol.end_character ?? null,
    selectionLine: symbol.selection_line ?? null, selectionCharacter: symbol.selection_character ?? null,
  };
}

const keyOf = (s: Descriptor) => JSON.stringify([
  s.filePath, s.startLine, s.endLine, s.name, s.kind, s.startCharacter, s.endCharacter, s.selectionLine, s.selectionCharacter,
]);

/** Split ranges restrict the assignment, not the identity of the original declaration. */
export function freezeSourceAssignment(symbols: readonly SymbolRow[], splits: readonly Range[] = []) {
  const sourceSymbols = symbols.map(describe).sort((a, b) =>
    cmp(a.filePath, b.filePath) || a.startLine - b.startLine || a.endLine - b.endLine
    || cmp(keyOf(a), keyOf(b)));
  const splitFiles = new Set(splits.map(range => range.filePath));
  const ranges = [...splits, ...sourceSymbols.filter(symbol => !splitFiles.has(symbol.filePath))];
  const sourceRanges: Range[] = [];
  for (const { filePath, startLine, endLine } of ranges.sort((a, b) => cmp(a.filePath, b.filePath) || a.startLine - b.startLine)) {
    const previous = sourceRanges.at(-1);
    if (previous && previous.filePath === filePath && startLine <= previous.endLine + 1) {
      previous.endLine = Math.max(previous.endLine, endLine);
    } else {
      sourceRanges.push({ filePath, startLine, endLine });
    }
  }
  return { sourceSymbols, sourceRanges, symbolNames: [...new Set(sourceSymbols.map(s => s.name))].sort(cmp) };
}

const declarationsByFile = new WeakMap<readonly SymbolRow[], Map<string, SymbolRow | null>>();

/** A rebuilt index may reorder rows, but it must still resolve every frozen declaration. */
export function resolveSourceAssignment(task: TaskSpec, graph: SourceGraphSnapshot): Map<string, SymbolRow[]> {
  const assigned = new Map<string, SymbolRow[]>();
  for (const symbol of task.sourceSymbols ?? []) {
    const rows = graph.symbolsByFile.get(symbol.filePath) ?? [];
    let index = declarationsByFile.get(rows);
    if (!index) {
      index = new Map();
      for (const row of rows) {
        const key = keyOf(describe(row));
        index.set(key, index.has(key) ? null : row);
      }
      declarationsByFile.set(rows, index);
    }
    const match = index.get(keyOf(symbol));
    if (!match) throw new Error(`Missing or ambiguous frozen source declaration for ${task.id}: ${keyOf(symbol)}`);
    const matches = assigned.get(symbol.filePath) ?? [];
    matches.push(match);
    assigned.set(symbol.filePath, matches);
  }
  return assigned;
}
