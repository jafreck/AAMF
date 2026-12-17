import { posix } from 'node:path';
import type { BarrelWiringMergeInput, BarrelWiringMergeResult } from '../types.js';
import { appendLines } from './generic-barrel.js';

const TS_VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const TS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;

function canonicalizeTsSpecifier(raw: string, treatAsLocalModule: boolean): string {
  const unquoted = raw.trim().replace(/^['"]|['"]$/g, '').replaceAll('\\', '/').trim();
  if (!unquoted) return '';

  const isExplicitRelative = unquoted.startsWith('./') || unquoted.startsWith('../');
  const isSrcPrefixed = unquoted.startsWith('src/') || unquoted.startsWith('./src/');

  if (!treatAsLocalModule && !isExplicitRelative && !isSrcPrefixed && !TS_EXT_RE.test(unquoted)) {
    // External package or bare specifier (e.g. 'zod', '@scope/pkg', 'node:fs')
    return unquoted;
  }

  let normalized = unquoted;
  if (normalized.startsWith('./src/')) {
    normalized = normalized.slice('./src/'.length);
  } else if (normalized.startsWith('src/')) {
    normalized = normalized.slice('src/'.length);
  }

  normalized = normalized.replace(TS_EXT_RE, '');
  normalized = posix.normalize(normalized);
  if (!normalized.startsWith('./') && !normalized.startsWith('../')) {
    normalized = `./${normalized}`;
  }
  return `${normalized}.js`;
}

function normalizeTsLine(stmt: string): string {
  return stmt.trim().replace(/;+$/, '').replace(/\s+/g, ' ');
}

/**
 * Split TypeScript/JavaScript source into top-level (brace-depth 0) statements.
 * When `preserveBlocks` is false (used for scanning `existingContent`), strips
 * comments, template literal bodies, and nested block bodies (`{ ... }`) so
 * inner declarations never pollute top-level bindings. When `preserveBlocks` is
 * true (used for incoming `input.exports`), keeps block bodies and trailing
 * semicolons intact for verbatim emission.
 */
function splitTsTopLevelStatements(source: string, preserveBlocks = false): string[] {
  const statements: string[] = [];
  const len = source.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let inExportList = false;
  let skippingBlock = false;
  let buf = '';

  const flush = (): void => {
    const trimmed = buf.trim();
    if (trimmed.length > 0) statements.push(trimmed);
    buf = '';
    inExportList = false;
  };

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : '';

    // Line comment
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') i++;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      if (!skippingBlock) buf += ' ';
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let str = ch;
      i++;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < len) {
          str += source[i]! + source[i + 1]!;
          i += 2;
        } else {
          str += source[i]!;
          i++;
        }
      }
      if (i < len) {
        str += quote;
        i++;
      }
      if (!skippingBlock) buf += str;
      continue;
    }

    // Template literal (strip body when scanning; preserve verbatim when emitting)
    if (ch === '`') {
      const startIdx = i;
      i++;
      let tplExprDepth = 0;
      while (i < len) {
        if (source[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          tplExprDepth++;
          i += 2;
          continue;
        }
        if (tplExprDepth > 0) {
          if (source[i] === '{') tplExprDepth++;
          else if (source[i] === '}') tplExprDepth--;
          i++;
          continue;
        }
        if (source[i] === '`') {
          i++;
          break;
        }
        i++;
      }
      if (!skippingBlock) buf += preserveBlocks ? source.slice(startIdx, i) : '""';
      continue;
    }

    if (skippingBlock) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') {
        braceDepth--;
        if (braceDepth === 0) {
          skippingBlock = false;
          buf = '';
        }
      }
      i++;
      continue;
    }

    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (ch === ';') {
        if (preserveBlocks) buf += ';';
        flush();
        i++;
        continue;
      }

      if (ch === '\n') {
        const trimmed = buf.trim();
        if (
          trimmed.length > 0
          && (/\bfrom\s+['"][^'"]+['"]\s*$/.test(trimmed)
            || (/^export(?:\s+type)?\s*\{[\s\S]*\}\s*$/.test(trimmed) && !/^\s*from\b/.test(source.slice(i + 1)))
            || /^export\s+(?:default\s+)?(?:declare\s+)?(?:const|let|var|type)\b/.test(trimmed))
        ) {
          flush();
          i++;
          continue;
        }
        buf += '\n';
        i++;
        continue;
      }

      if (ch === '{') {
        const trimmed = buf.trim();
        if (/^export(?:\s+type)?$/.test(trimmed)) {
          inExportList = true;
          braceDepth = 1;
          buf += '{';
        } else if (preserveBlocks) {
          braceDepth = 1;
          buf += '{';
        } else {
          flush();
          braceDepth = 1;
          skippingBlock = true;
        }
        i++;
        continue;
      }
    } else if (inExportList) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        if (braceDepth === 0) inExportList = false;
      }
      buf += ch;
      i++;
      continue;
    }

    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (preserveBlocks && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        buf += ch;
        // Terminate block-bodied export declarations (function/class/interface/enum)
        const trimmedAfter = buf.trim();
        if (/^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|class|interface|enum|namespace)\b/.test(trimmedAfter)) {
          flush();
          i++;
          continue;
        }
        i++;
        continue;
      }
    }

    buf += ch;
    i++;
  }

  flush();
  return statements;
}

interface ParsedTsSpecifier {
  readonly isType: boolean;
  readonly name: string;
  readonly alias?: string;
  readonly boundName: string;
  readonly rendered: string;
}

function parseTsSpecifierList(inner: string, warnings: string[]): ParsedTsSpecifier[] {
  const out: ParsedTsSpecifier[] = [];
  for (const rawItem of inner.split(',')) {
    const item = rawItem.trim();
    if (!item) continue;
    const match = /^(?:(type)\s+)?([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(item);
    if (!match) {
      warnings.push(`Skipping invalid TypeScript export specifier "${item}"`);
      continue;
    }
    const isType = Boolean(match[1]);
    const name = match[2]!;
    const alias = match[3];
    const boundName = alias ?? name;
    const rendered = `${isType ? 'type ' : ''}${name}${alias ? ` as ${alias}` : ''}`;
    out.push({ isType, name, alias, boundName, rendered });
  }
  return out;
}

interface TsTopLevelIndex {
  readonly existingBoundNames: Set<string>;
  readonly existingStarSpecs: Set<string>;
  readonly existingNormalizedLines: Set<string>;
}

const TS_EXPORT_NAMED_FROM_RE = /^export\s+(?:(type)\s+)?\{([\s\S]*)\}\s*from\s*['"]([^'"]+)['"]$/;
const TS_EXPORT_LOCAL_NAMED_RE = /^export\s+(?:(type)\s+)?\{([\s\S]*)\}$/;
const TS_EXPORT_STAR_AS_RE = /^export\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+['"]([^'"]+)['"]$/;
const TS_EXPORT_STAR_FROM_RE = /^export\s+\*\s+from\s+['"]([^'"]+)['"]$/;
const TS_EXPORT_DECL_RE =
  /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:const|let|var|function\*?|class|type|interface|enum|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/;

function scanTsTopLevel(source: string): TsTopLevelIndex {
  const index: TsTopLevelIndex = {
    existingBoundNames: new Set<string>(),
    existingStarSpecs: new Set<string>(),
    existingNormalizedLines: new Set<string>(),
  };

  for (const rawStmt of splitTsTopLevelStatements(source)) {
    const stmt = rawStmt.trim().replace(/;+$/, '').trim();
    if (!stmt) continue;
    index.existingNormalizedLines.add(normalizeTsLine(stmt));

    const namedFrom = TS_EXPORT_NAMED_FROM_RE.exec(stmt);
    if (namedFrom) {
      for (const spec of parseTsSpecifierList(namedFrom[2]!, [])) {
        index.existingBoundNames.add(spec.boundName);
      }
      continue;
    }

    const starAs = TS_EXPORT_STAR_AS_RE.exec(stmt);
    if (starAs) {
      index.existingBoundNames.add(starAs[1]!);
      continue;
    }

    const starFrom = TS_EXPORT_STAR_FROM_RE.exec(stmt);
    if (starFrom) {
      const canonical = canonicalizeTsSpecifier(starFrom[1]!, false);
      if (canonical) index.existingStarSpecs.add(canonical);
      continue;
    }

    const localNamed = TS_EXPORT_LOCAL_NAMED_RE.exec(stmt);
    if (localNamed) {
      for (const spec of parseTsSpecifierList(localNamed[2]!, [])) {
        index.existingBoundNames.add(spec.boundName);
      }
      continue;
    }

    const decl = TS_EXPORT_DECL_RE.exec(stmt);
    if (decl) {
      index.existingBoundNames.add(decl[1]!);
    }
  }

  return index;
}

/**
 * Idempotent TypeScript / JavaScript barrel merger (`src/index.ts` / `index.ts`).
 * Canonicalizes relative specifiers to `.js` ESM form, deduplicates `export *`,
 * filters overlapping named re-exports, and prevents cross-module `TS2300`
 * duplicate identifier collisions.
 */
export function mergeTypeScriptBarrelWiring(
  input: BarrelWiringMergeInput,
): BarrelWiringMergeResult {
  const index = scanTsTopLevel(input.existingContent);
  const warnings: string[] = [];
  const linesToAppend: string[] = [];

  const handleExportStmt = (rawExport: string): void => {
    const stmts = splitTsTopLevelStatements(rawExport, true);
    for (const rawStmt of stmts) {
      const stmt = rawStmt.trim().replace(/;+$/, '').trim();
      if (!stmt) continue;

      // Bare identifier (e.g. 'add' -> 'export { add };')
      if (TS_VALID_IDENT_RE.test(stmt)) {
        if (index.existingBoundNames.has(stmt)) {
          warnings.push(`Skipping TypeScript export "${stmt}" because "${stmt}" is already exported`);
          continue;
        }
        index.existingBoundNames.add(stmt);
        const rendered = `export { ${stmt} };`;
        index.existingNormalizedLines.add(normalizeTsLine(rendered));
        linesToAppend.push(rendered);
        continue;
      }

      // `export [type] { ... } from '<spec>'`
      const namedFrom = TS_EXPORT_NAMED_FROM_RE.exec(stmt);
      if (namedFrom) {
        const isType = Boolean(namedFrom[1]);
        const canonicalSpec = canonicalizeTsSpecifier(namedFrom[3]!, false);
        const surviving: string[] = [];
        for (const spec of parseTsSpecifierList(namedFrom[2]!, warnings)) {
          if (index.existingBoundNames.has(spec.boundName)) {
            warnings.push(
              `Skipping TypeScript export "${spec.rendered}" from "${canonicalSpec}" because "${spec.boundName}" is already exported`,
            );
            continue;
          }
          index.existingBoundNames.add(spec.boundName);
          surviving.push(spec.rendered);
        }
        if (surviving.length > 0) {
          const rendered = `export ${isType ? 'type ' : ''}{ ${surviving.join(', ')} } from '${canonicalSpec}';`;
          index.existingNormalizedLines.add(normalizeTsLine(rendered));
          linesToAppend.push(rendered);
        }
        continue;
      }

      // `export * as <ns> from '<spec>'`
      const starAs = TS_EXPORT_STAR_AS_RE.exec(stmt);
      if (starAs) {
        const ns = starAs[1]!;
        const canonicalSpec = canonicalizeTsSpecifier(starAs[2]!, false);
        if (index.existingBoundNames.has(ns)) {
          warnings.push(
            `Skipping TypeScript namespace export "* as ${ns}" from "${canonicalSpec}" because "${ns}" is already exported`,
          );
          continue;
        }
        index.existingBoundNames.add(ns);
        const rendered = `export * as ${ns} from '${canonicalSpec}';`;
        index.existingNormalizedLines.add(normalizeTsLine(rendered));
        linesToAppend.push(rendered);
        continue;
      }

      // `export * from '<spec>'`
      const starFrom = TS_EXPORT_STAR_FROM_RE.exec(stmt);
      if (starFrom) {
        const canonicalSpec = canonicalizeTsSpecifier(starFrom[1]!, false);
        if (!canonicalSpec || index.existingStarSpecs.has(canonicalSpec)) continue;
        index.existingStarSpecs.add(canonicalSpec);
        const rendered = `export * from '${canonicalSpec}';`;
        index.existingNormalizedLines.add(normalizeTsLine(rendered));
        linesToAppend.push(rendered);
        continue;
      }

      // Local `export [type] { ... }`
      const localNamed = TS_EXPORT_LOCAL_NAMED_RE.exec(stmt);
      if (localNamed) {
        const isType = Boolean(localNamed[1]);
        const surviving: string[] = [];
        for (const spec of parseTsSpecifierList(localNamed[2]!, warnings)) {
          if (index.existingBoundNames.has(spec.boundName)) {
            warnings.push(
              `Skipping TypeScript local export "${spec.rendered}" because "${spec.boundName}" is already exported`,
            );
            continue;
          }
          index.existingBoundNames.add(spec.boundName);
          surviving.push(spec.rendered);
        }
        if (surviving.length > 0) {
          const rendered = `export ${isType ? 'type ' : ''}{ ${surviving.join(', ')} };`;
          index.existingNormalizedLines.add(normalizeTsLine(rendered));
          linesToAppend.push(rendered);
        }
        continue;
      }

      // Direct export declaration (`export const/function/class/type/interface/enum NAME ...`)
      const decl = TS_EXPORT_DECL_RE.exec(stmt);
      if (decl) {
        const name = decl[1]!;
        if (index.existingBoundNames.has(name)) {
          warnings.push(
            `Skipping TypeScript export declaration "${name}" because "${name}" is already exported`,
          );
          continue;
        }
        index.existingBoundNames.add(name);
        const normalized = normalizeTsLine(stmt);
        index.existingNormalizedLines.add(normalized);
        linesToAppend.push(rawStmt.trim());
        continue;
      }

      // Fallback normalized-line dedup (e.g. `export default ...`)
      const normalized = normalizeTsLine(stmt);
      if (index.existingNormalizedLines.has(normalized)) continue;
      index.existingNormalizedLines.add(normalized);
      linesToAppend.push(rawStmt.trim());
    }
  };

  for (const rawMod of input.modules) {
    const trimmed = rawMod.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('export ')) {
      handleExportStmt(trimmed);
      continue;
    }
    const canonicalSpec = canonicalizeTsSpecifier(trimmed, true);
    if (!canonicalSpec || index.existingStarSpecs.has(canonicalSpec)) continue;
    index.existingStarSpecs.add(canonicalSpec);
    const rendered = `export * from '${canonicalSpec}';`;
    index.existingNormalizedLines.add(normalizeTsLine(rendered));
    linesToAppend.push(rendered);
  }

  for (const rawExp of input.exports) {
    handleExportStmt(rawExp);
  }

  const content = appendLines(input.existingContent, linesToAppend);
  return {
    content,
    changed: content !== input.existingContent,
    warnings,
  };
}
