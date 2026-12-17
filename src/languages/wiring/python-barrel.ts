import type { BarrelWiringMergeInput, BarrelWiringMergeResult } from '../types.js';
import { appendLines } from './generic-barrel.js';

const PY_VALID_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface PyAllSpan {
  readonly start: number;
  readonly end: number;
  readonly bracketOpen: '[' | '(';
  readonly bracketClose: ']' | ')';
  readonly quote: '"' | "'";
  readonly items: string[];
}

function stripPythonComments(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i]!;
    if (ch === '#') {
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const triple = source[i + 1] === ch && source[i + 2] === ch;
      if (triple) {
        out.push(ch, ch, ch);
        i += 3;
        while (i < len) {
          if (source[i] === '\\' && i + 1 < len) {
            out.push(source[i]!, source[i + 1]!);
            i += 2;
            continue;
          }
          if (source[i] === ch && source[i + 1] === ch && source[i + 2] === ch) {
            out.push(ch, ch, ch);
            i += 3;
            break;
          }
          out.push(source[i]!);
          i++;
        }
        continue;
      }
      out.push(ch);
      i++;
      while (i < len && source[i] !== ch && source[i] !== '\n') {
        if (source[i] === '\\' && i + 1 < len) {
          out.push(source[i]!, source[i + 1]!);
          i += 2;
        } else {
          out.push(source[i]!);
          i++;
        }
      }
      if (i < len) {
        out.push(source[i]!);
        i++;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

function splitPythonLogicalLines(source: string): string[] {
  const cleaned = stripPythonComments(source);
  const lines: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let current = '';

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    if (ch === '\\' && cleaned[i + 1] === '\n') {
      current += ' ';
      i++;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);

    if (ch === '\n' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const trimmed = current.trim();
      if (trimmed.length > 0) lines.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const trailing = current.trim();
  if (trailing.length > 0) lines.push(trailing);
  return lines;
}

function parsePythonStringList(body: string): { items: string[]; quote: '"' | "'" } {
  const items: string[] = [];
  let firstQuote: '"' | "'" = '"';
  let foundQuote = false;
  const re = /(['"])([^'"]*)\1/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    if (!foundQuote) {
      firstQuote = match[1] as '"' | "'";
      foundQuote = true;
    }
    const value = match[2]!.trim();
    if (value.length > 0) items.push(value);
  }
  return { items, quote: firstQuote };
}

function findExistingPyAllSpan(source: string): PyAllSpan | undefined {
  const match = /(^|\n)([ \t]*__all__\s*=\s*([[(])([\s\S]*?)([\])]))/.exec(source);
  if (!match) return undefined;
  const open = match[3] as '[' | '(';
  const close = match[5] as ']' | ')';
  if ((open === '[' && close !== ']') || (open === '(' && close !== ')')) {
    return undefined;
  }
  const start = match.index + match[1]!.length;
  const end = start + match[2]!.length;
  const { items, quote } = parsePythonStringList(match[4]!);
  return { start, end, bracketOpen: open, bracketClose: close, quote, items };
}

function normalizePythonModuleIdent(raw: string): string | undefined {
  const stripped = raw
    .trim()
    .replace(/^from\s+\.\s+import\s+/, '')
    .replace(/^import\s+/, '')
    .replace(/\.py$/i, '')
    .replace(/^\.+\/?/, '')
    .trim();
  if (!stripped || stripped === '__init__') return undefined;
  if (!PY_VALID_IDENT_RE.test(stripped)) return undefined;
  return stripped;
}

function parsePythonImportNames(
  rawNames: string,
): Array<{ readonly name: string; readonly alias?: string; readonly boundName: string; readonly rendered: string }> {
  const stripped = rawNames.trim().replace(/^\(/, '').replace(/\)$/, '');
  const out: Array<{ name: string; alias?: string; boundName: string; rendered: string }> = [];
  for (const part of stripped.split(',')) {
    const item = part.trim();
    if (!item) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/.exec(item);
    if (!match) continue;
    const name = match[1]!;
    const alias = match[2];
    const boundName = alias ?? name;
    out.push({
      name,
      alias,
      boundName,
      rendered: alias ? `${name} as ${alias}` : name,
    });
  }
  return out;
}

const PY_FROM_IMPORT_RE = /^from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)\s+import\s+([\s\S]+)$/;
const PY_IMPORT_RE = /^import\s+([\s\S]+)$/;
const PY_DEF_OR_CLASS_RE = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const PY_ALL_ASSIGN_RE = /^__all__\s*(?:\+?=)\s*([[(])([\s\S]*?)([\])])$/;

/**
 * Idempotent Python package barrel merger (`__init__.py`).
 * Emits valid `from . import <ident>` statements for modules, deduplicates
 * `from <mod> import ...` bindings (including parenthesized multiline imports),
 * and merges `__all__` entries without overwriting existing symbols.
 */
export function mergePythonBarrelWiring(input: BarrelWiringMergeInput): BarrelWiringMergeResult {
  const existingBoundNames = new Set<string>();
  const existingRelativeModules = new Set<string>();
  const existingStarImports = new Set<string>();
  const existingNormalizedLines = new Set<string>();
  const warnings: string[] = [];

  for (const line of splitPythonLogicalLines(input.existingContent)) {
    existingNormalizedLines.add(line.replace(/\s+/g, ' ').trim());

    const fromMatch = PY_FROM_IMPORT_RE.exec(line);
    if (fromMatch) {
      const mod = fromMatch[1]!;
      const rest = fromMatch[2]!.trim();
      if (rest === '*') {
        existingStarImports.add(mod);
      } else {
        for (const item of parsePythonImportNames(rest)) {
          existingBoundNames.add(item.boundName);
          if (mod === '.') {
            existingRelativeModules.add(item.name);
          }
        }
      }
      continue;
    }

    const importMatch = PY_IMPORT_RE.exec(line);
    if (importMatch) {
      for (const part of importMatch[1]!.split(',')) {
        const m = /^([A-Za-z_][A-Za-z0-9_.]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/.exec(part.trim());
        if (!m) continue;
        const bound = m[2] ?? m[1]!.split('.')[0]!;
        existingBoundNames.add(bound);
      }
      continue;
    }

    const defMatch = PY_DEF_OR_CLASS_RE.exec(line);
    if (defMatch) {
      existingBoundNames.add(defMatch[1]!);
    }
  }

  const existingAll = findExistingPyAllSpan(input.existingContent);
  const mergedAllItems: string[] = existingAll ? [...existingAll.items] : [];
  const mergedAllSet = new Set<string>(mergedAllItems);
  let sawIncomingAll = false;
  let allChanged = false;

  const linesToAppend: string[] = [];

  for (const rawMod of input.modules) {
    const ident = normalizePythonModuleIdent(rawMod);
    if (!ident) {
      if (rawMod.trim().length > 0) {
        warnings.push(`Skipping invalid Python module identifier "${rawMod}"`);
      }
      continue;
    }
    if (existingRelativeModules.has(ident) || existingBoundNames.has(ident)) continue;
    existingRelativeModules.add(ident);
    existingBoundNames.add(ident);
    const stmt = `from . import ${ident}`;
    existingNormalizedLines.add(stmt);
    linesToAppend.push(stmt);
  }

  for (const rawExp of input.exports) {
    for (const line of splitPythonLogicalLines(rawExp)) {
      // `__all__ = [...]` merging
      const allMatch = PY_ALL_ASSIGN_RE.exec(line);
      if (allMatch) {
        sawIncomingAll = true;
        const { items } = parsePythonStringList(allMatch[2]!);
        for (const item of items) {
          if (!mergedAllSet.has(item)) {
            mergedAllSet.add(item);
            mergedAllItems.push(item);
            allChanged = true;
          }
        }
        continue;
      }

      // `from <mod> import <names>`
      const fromMatch = PY_FROM_IMPORT_RE.exec(line);
      if (fromMatch) {
        const mod = fromMatch[1]!;
        const rest = fromMatch[2]!.trim();
        if (rest === '*') {
          if (existingStarImports.has(mod)) continue;
          existingStarImports.add(mod);
          const rendered = `from ${mod} import *`;
          existingNormalizedLines.add(rendered);
          linesToAppend.push(rendered);
          continue;
        }

        const parsed = parsePythonImportNames(rest);
        if (parsed.length === 0) {
          warnings.push(`Skipping unparseable Python import statement "${line}"`);
          continue;
        }
        const surviving: string[] = [];
        for (const item of parsed) {
          if (existingBoundNames.has(item.boundName)) {
            warnings.push(
              `Skipping Python import "${item.rendered}" from "${mod}" because "${item.boundName}" is already bound`,
            );
            continue;
          }
          existingBoundNames.add(item.boundName);
          if (mod === '.') {
            existingRelativeModules.add(item.name);
          }
          surviving.push(item.rendered);
        }
        if (surviving.length > 0) {
          const rendered = `from ${mod} import ${surviving.join(', ')}`;
          existingNormalizedLines.add(rendered);
          linesToAppend.push(rendered);
        }
        continue;
      }

      // `import <mod> [as <alias>]`
      const importMatch = PY_IMPORT_RE.exec(line);
      if (importMatch) {
        const surviving: string[] = [];
        for (const part of importMatch[1]!.split(',')) {
          const trimmedPart = part.trim();
          const m = /^([A-Za-z_][A-Za-z0-9_.]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/.exec(trimmedPart);
          if (!m) continue;
          const bound = m[2] ?? m[1]!.split('.')[0]!;
          if (existingBoundNames.has(bound)) {
            warnings.push(`Skipping Python import "${trimmedPart}" because "${bound}" is already bound`);
            continue;
          }
          existingBoundNames.add(bound);
          surviving.push(trimmedPart);
        }
        if (surviving.length > 0) {
          const rendered = `import ${surviving.join(', ')}`;
          existingNormalizedLines.add(rendered);
          linesToAppend.push(rendered);
        }
        continue;
      }

      const normalized = line.replace(/\s+/g, ' ').trim();
      if (existingNormalizedLines.has(normalized)) continue;
      existingNormalizedLines.add(normalized);
      linesToAppend.push(line);
    }
  }

  let baseContent = input.existingContent;
  if (sawIncomingAll) {
    if (existingAll) {
      if (allChanged) {
        const q = existingAll.quote;
        const renderedItems = mergedAllItems.map((item) => `${q}${item}${q}`).join(', ');
        const replacement = `__all__ = ${existingAll.bracketOpen}${renderedItems}${existingAll.bracketClose}`;
        baseContent = `${baseContent.slice(0, existingAll.start)}${replacement}${baseContent.slice(existingAll.end)}`;
      }
    } else if (mergedAllItems.length > 0) {
      const renderedItems = mergedAllItems.map((item) => `"${item}"`).join(', ');
      linesToAppend.push(`__all__ = [${renderedItems}]`);
    }
  }

  const content = appendLines(baseContent, linesToAppend);
  return {
    content,
    changed: content !== input.existingContent,
    warnings,
  };
}
