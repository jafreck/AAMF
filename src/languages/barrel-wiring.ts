/**
 * Language-specific idempotent root barrel wiring mergers.
 *
 * Each merger parses top-level declarations in an existing unit barrel file
 * (ignoring comments, literals, and nested blocks) and merges incoming
 * `modules` and `exports` without producing duplicate bindings, name
 * collisions, or syntax errors.
 *
 * @module languages/barrel-wiring
 */

import { posix } from 'node:path';
import type {
  BarrelWiringMergeInput,
  BarrelWiringMergeResult,
  LanguageBarrelWiringMergeFn,
} from './types.js';

const RUST_VALID_IDENT_RE = /^(?:r#)?[A-Za-z_][A-Za-z0-9_]*$/;
const TS_VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const PY_VALID_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function stripRustRawPrefix(ident: string): string {
  return ident.startsWith('r#') ? ident.slice(2) : ident;
}

function appendLines(existingContent: string, linesToAppend: readonly string[]): string {
  if (linesToAppend.length === 0) return existingContent;
  const sep = existingContent.length > 0 && !existingContent.endsWith('\n') ? '\n' : '';
  return `${existingContent}${sep}${linesToAppend.join('\n')}\n`;
}

function splitAtDepthZero(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | undefined;
  let current = '';

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < input.length) {
        current += input[i + 1]!;
        i++;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      // Avoid confusing Rust lifetimes ('a) inside splitAtDepthZero: only treat ' as quote when it closes a char/string literal
      if (ch === "'") {
        const next = input[i + 1];
        if (next === '\\') {
          quote = "'";
          current += ch;
          continue;
        }
        const cp = input.codePointAt(i + 1);
        const step = cp !== undefined && cp > 0xffff ? 2 : 1;
        if (cp !== undefined && input[i + 1 + step] === "'") {
          current += input.slice(i, i + 2 + step);
          i += 1 + step;
          continue;
        }
        // Check if this looks like a TS/Py single-quoted string literal (contains matching ' before newline)
        const closingSingle = input.indexOf("'", i + 1);
        const nextNl = input.indexOf('\n', i + 1);
        if (closingSingle > i && (nextNl === -1 || closingSingle < nextNl) && !/^[A-Za-z_][A-Za-z0-9_]*[\s,>)\]:;+]/.test(input.slice(i + 1))) {
          quote = "'";
          current += ch;
          continue;
        }
        current += ch;
        continue;
      }
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);

    if (ch === delimiter && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

// ─── Rust Barrel Wiring Merger ───────────────────────────────────────────────

/**
 * Normalize a raw Rust module reference (e.g. `pub mod beta;`, `parse::part_01`,
 * `fts3/part_02.rs`, `crate::fts3_eval`) into its top-level module identifier,
 * returning `undefined` for reserved (`lib`/`main`/`mod`) or invalid names.
 */
export function normalizeRustTopLevelModuleIdent(raw: string): string | undefined {
  const stripped = raw
    .trim()
    .replace(/^(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+/, '')
    .replace(/;+$/, '')
    .replace(/\.rs$/i, '')
    .replaceAll('\\', '/')
    .trim();
  if (!stripped) return undefined;
  const segments = stripped
    .split(/::|\//)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== 'crate' && s !== 'self' && s !== 'super' && s !== 'src');
  const top = segments[0];
  if (!top || top === 'lib' || top === 'main' || top === 'mod') return undefined;
  if (!RUST_VALID_IDENT_RE.test(top)) return undefined;
  return top;
}

/**
 * Strip Rust comments (`//`, nested `/* ... *\/`), char literals (`'c'`, `'"'`,
 * `'\u{...}'` without touching lifetimes `'a` / `'static`), regular/byte/c
 * strings (`"..."`), and raw strings (`r#*"..."#*`, `br#*"..."#*`, `cr#*"..."#*`).
 */
function stripRustCommentsAndLiterals(source: string): string {
  const out: string[] = [];
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : '';

    // Line comment
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') i++;
      continue;
    }

    // Nested block comment
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          if (source[i] === '\n') out.push('\n');
          i++;
        }
      }
      out.push(' ');
      continue;
    }

    // Raw strings: r#*"..."#*, br#*"..."#*, cr#*"..."#*
    const prevIsIdent = i > 0 && /[A-Za-z0-9_]/.test(source[i - 1]!);
    if (!prevIsIdent && (ch === 'r' || ((ch === 'b' || ch === 'c') && next === 'r'))) {
      const rIdx = ch === 'r' ? i : i + 1;
      let hashes = 0;
      while (rIdx + 1 + hashes < len && source[rIdx + 1 + hashes] === '#') {
        hashes++;
      }
      if (rIdx + 1 + hashes < len && source[rIdx + 1 + hashes] === '"') {
        i = rIdx + 2 + hashes;
        while (i < len) {
          if (source[i] === '"') {
            let closeHashes = 0;
            while (closeHashes < hashes && source[i + 1 + closeHashes] === '#') {
              closeHashes++;
            }
            if (closeHashes === hashes) {
              i += 1 + hashes;
              break;
            }
          }
          if (source[i] === '\n') out.push('\n');
          i++;
        }
        out.push('""');
        continue;
      }
    }

    // Regular, byte, or c-string literal
    if (ch === '"') {
      i++;
      while (i < len && source[i] !== '"') {
        if (source[i] === '\\' && i + 1 < len) {
          i += 2;
        } else {
          if (source[i] === '\n') out.push('\n');
          i++;
        }
      }
      if (i < len) i++;
      out.push('""');
      continue;
    }

    // Char literal (carefully distinguished from lifetimes like 'a / 'static / '_)
    if (ch === "'") {
      if (i + 1 < len && source[i + 1] === '\\') {
        let j = i + 2;
        const limit = Math.min(len, i + 20);
        let closed = false;
        while (j < limit && source[j] !== '\n') {
          if (source[j] === "'") {
            closed = true;
            j++;
            break;
          }
          j++;
        }
        if (closed) {
          out.push("''");
          i = j;
          continue;
        }
      } else {
        const cp = source.codePointAt(i + 1);
        if (cp !== undefined && cp !== 0x27 && cp !== 0x0a && cp !== 0x5c) {
          const step = cp > 0xffff ? 2 : 1;
          if (i + 1 + step < len && source[i + 1 + step] === "'") {
            out.push("''");
            i += 2 + step;
            continue;
          }
        }
      }
      // Lifetime token
      out.push("'");
      i++;
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

type RustUseLeaf =
  | { readonly kind: 'glob'; readonly prefix: string }
  | { readonly kind: 'anon'; readonly path: string }
  | { readonly kind: 'self'; readonly path: string; readonly boundIdent: string }
  | {
      readonly kind: 'named';
      readonly path: string;
      readonly alias?: string;
      readonly boundIdent: string;
    };

function canonicalizeRustSegments(
  rawSegments: readonly string[],
  leadingGlobal: boolean,
): string {
  const segs = [...rawSegments];
  if (!leadingGlobal) {
    while (segs.length > 1 && (segs[0] === 'crate' || segs[0] === 'self')) {
      segs.shift();
    }
  }
  const joined = segs.join('::');
  return leadingGlobal ? `::${joined}` : joined;
}

function parseRustUseTree(
  rawTree: string,
  prefixSegments: readonly string[],
  leadingGlobal: boolean,
  out: RustUseLeaf[],
  warnings: string[],
): void {
  const trimmed = rawTree.trim();
  if (!trimmed) return;

  const branches = splitAtDepthZero(trimmed, ',');
  for (const rawBranch of branches) {
    const branch = rawBranch.trim();
    if (!branch) continue;

    // Nested brace group: optional `<prefix>::` followed by `{ ... }`
    const openBrace = branch.indexOf('{');
    if (openBrace >= 0) {
      const closeBrace = branch.lastIndexOf('}');
      if (closeBrace < openBrace) {
        warnings.push(`Skipping malformed Rust use tree: "${branch}"`);
        continue;
      }
      const beforeBrace = branch.slice(0, openBrace).trim();
      const insideBrace = branch.slice(openBrace + 1, closeBrace);
      const afterBrace = branch.slice(closeBrace + 1).trim();
      if (afterBrace.length > 0) {
        warnings.push(`Skipping malformed Rust use tree suffix: "${branch}"`);
        continue;
      }
      let nextGlobal = leadingGlobal;
      let prefixPart = beforeBrace;
      if (prefixSegments.length === 0 && prefixPart.startsWith('::')) {
        nextGlobal = true;
        prefixPart = prefixPart.slice(2);
      }
      prefixPart = prefixPart.replace(/::\s*$/, '');
      const addedSegs = prefixPart
        ? prefixPart.split('::').map((s) => s.trim()).filter((s) => s.length > 0)
        : [];
      parseRustUseTree(insideBrace, [...prefixSegments, ...addedSegs], nextGlobal, out, warnings);
      continue;
    }

    // Leaf branch: `<path>[ as <alias>]`
    let leafGlobal = leadingGlobal;
    let leafText = branch;
    if (prefixSegments.length === 0 && leafText.startsWith('::')) {
      leafGlobal = true;
      leafText = leafText.slice(2);
    }

    const asMatch = /^([\s\S]+?)\s+as\s+((?:r#)?[A-Za-z_][A-Za-z0-9_]*|_)$/.exec(leafText);
    const pathPart = (asMatch ? asMatch[1]! : leafText).trim();
    const alias = asMatch ? asMatch[2]!.trim() : undefined;

    const leafSegs = pathPart
      .split('::')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (leafSegs.length === 0) {
      warnings.push(`Skipping empty Rust use branch: "${branch}"`);
      continue;
    }

    const combined = [...prefixSegments, ...leafSegs];
    const lastSeg = combined[combined.length - 1]!;

    // Glob: `<prefix>::*`
    if (lastSeg === '*') {
      if (alias) {
        warnings.push(`Skipping invalid aliased Rust glob import: "${branch}"`);
        continue;
      }
      const prefixOnly = combined.slice(0, -1);
      if (prefixOnly.length === 0) {
        warnings.push(`Skipping bare Rust glob import: "${branch}"`);
        continue;
      }
      out.push({
        kind: 'glob',
        prefix: canonicalizeRustSegments(prefixOnly, leafGlobal),
      });
      continue;
    }

    // `self` leaf (e.g. `a::b::{self}` or `a::b::{self as c}` or `a::b::{self as _}`)
    if (lastSeg === 'self') {
      const targetSegs = combined.slice(0, -1);
      if (targetSegs.length === 0) {
        warnings.push(`Skipping bare Rust self import: "${branch}"`);
        continue;
      }
      const canonicalPath = canonicalizeRustSegments(targetSegs, leafGlobal);
      if (alias === '_') {
        out.push({ kind: 'anon', path: canonicalPath });
      } else if (alias) {
        out.push({
          kind: 'named',
          path: canonicalPath,
          alias,
          boundIdent: stripRustRawPrefix(alias),
        });
      } else {
        const lastTarget = targetSegs[targetSegs.length - 1]!;
        if (!RUST_VALID_IDENT_RE.test(lastTarget)) {
          warnings.push(`Skipping invalid Rust self import: "${branch}"`);
          continue;
        }
        out.push({
          kind: 'self',
          path: canonicalPath,
          boundIdent: stripRustRawPrefix(lastTarget),
        });
      }
      continue;
    }

    // Validate segments (every non-final segment may be crate/self/super or valid ident; final must be valid ident)
    if (!RUST_VALID_IDENT_RE.test(lastSeg)) {
      warnings.push(`Skipping invalid Rust use target "${lastSeg}" in "${branch}"`);
      continue;
    }
    const invalidMid = combined.slice(0, -1).some((seg) => !RUST_VALID_IDENT_RE.test(seg));
    if (invalidMid) {
      warnings.push(`Skipping invalid Rust use path "${branch}"`);
      continue;
    }

    const canonicalPath = canonicalizeRustSegments(combined, leafGlobal);

    // Anonymous import: `<path> as _`
    if (alias === '_') {
      out.push({ kind: 'anon', path: canonicalPath });
      continue;
    }

    // Aliased import: `<path> as <alias>`
    if (alias) {
      out.push({
        kind: 'named',
        path: canonicalPath,
        alias,
        boundIdent: stripRustRawPrefix(alias),
      });
      continue;
    }

    // Single-segment bare import (e.g. `use foo;` or `exports: ['foo']`)
    if (!leafGlobal && combined.length === 1) {
      out.push({
        kind: 'self',
        path: canonicalPath,
        boundIdent: stripRustRawPrefix(lastSeg),
      });
      continue;
    }

    out.push({
      kind: 'named',
      path: canonicalPath,
      boundIdent: stripRustRawPrefix(lastSeg),
    });
  }
}

interface RustTopLevelIndex {
  readonly existingMods: Set<string>;
  readonly existingBoundNames: Set<string>;
  readonly existingGlobs: Set<string>;
  readonly existingAnonImports: Set<string>;
}

const RUST_MOD_DECL_RE = /^(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+((?:r#)?[A-Za-z_][A-Za-z0-9_]*)\b/;
const RUST_USE_STMT_RE = /^(?:(pub(?:\s*\([^)]*\))?)\s+)?use\s+([\s\S]+)$/;
const RUST_ITEM_DEF_RE =
  /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:default|auto|unsafe|async|const|extern(?:\s+"[^"]*")?)\s+)*(?:struct|enum|trait|type|fn|const|static|union)\s+((?:r#)?[A-Za-z_][A-Za-z0-9_]*)\b/;

function recordRustTopLevelStmt(stmt: string, index: RustTopLevelIndex): void {
  const trimmed = stmt.trim();
  if (!trimmed) return;

  const modMatch = RUST_MOD_DECL_RE.exec(trimmed);
  if (modMatch) {
    index.existingMods.add(stripRustRawPrefix(modMatch[1]!));
    return;
  }

  const useMatch = RUST_USE_STMT_RE.exec(trimmed);
  if (useMatch) {
    const leaves: RustUseLeaf[] = [];
    parseRustUseTree(useMatch[2]!, [], false, leaves, []);
    for (const leaf of leaves) {
      if (leaf.kind === 'glob') {
        index.existingGlobs.add(`${leaf.prefix}::*`);
      } else if (leaf.kind === 'anon') {
        index.existingAnonImports.add(`${leaf.path} as _`);
      } else if (leaf.kind === 'self') {
        index.existingBoundNames.add(leaf.boundIdent);
      } else {
        index.existingBoundNames.add(leaf.boundIdent);
        if (leaf.alias) {
          index.existingMods.add(leaf.boundIdent);
        }
      }
    }
    return;
  }

  const itemMatch = RUST_ITEM_DEF_RE.exec(trimmed);
  if (itemMatch) {
    const bare = stripRustRawPrefix(itemMatch[1]!);
    if (bare !== '_') {
      index.existingBoundNames.add(bare);
    }
  }
}

function scanRustTopLevel(source: string): RustTopLevelIndex {
  const index: RustTopLevelIndex = {
    existingMods: new Set<string>(),
    existingBoundNames: new Set<string>(),
    existingGlobs: new Set<string>(),
    existingAnonImports: new Set<string>(),
  };

  const cleaned = stripRustCommentsAndLiterals(source);
  const len = cleaned.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let inUseTree = false;
  let skippingBlock = false;
  let buf = '';

  while (i < len) {
    const ch = cleaned[i]!;

    if (skippingBlock) {
      if (ch === '{') {
        braceDepth++;
      } else if (ch === '}') {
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
      // Skip Rust outer/inner attributes `#[...]` / `#![...]`
      if (
        ch === '#'
        && (cleaned[i + 1] === '[' || (cleaned[i + 1] === '!' && cleaned[i + 2] === '['))
      ) {
        let j = cleaned[i + 1] === '!' ? i + 3 : i + 2;
        let attrDepth = 1;
        while (j < len && attrDepth > 0) {
          if (cleaned[j] === '[') attrDepth++;
          else if (cleaned[j] === ']') attrDepth--;
          j++;
        }
        buf += ' ';
        i = j;
        continue;
      }

      if (ch === ';') {
        recordRustTopLevelStmt(buf, index);
        buf = '';
        inUseTree = false;
        i++;
        continue;
      }

      if (ch === '{') {
        const trimmed = buf.trim();
        if (/^(?:pub(?:\s*\([^)]*\))?\s+)?use\b/.test(trimmed)) {
          inUseTree = true;
          braceDepth = 1;
          buf += '{';
        } else {
          recordRustTopLevelStmt(trimmed, index);
          buf = '';
          braceDepth = 1;
          skippingBlock = true;
        }
        i++;
        continue;
      }
    } else if (inUseTree) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      buf += ch;
      i++;
      continue;
    }

    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);

    buf += ch;
    i++;
  }

  return index;
}

/**
 * Idempotent Rust barrel merger (`src/lib.rs` / `src/main.rs`).
 * Deduplicates `pub mod` declarations and top-level `use` bindings across
 * brace-depth 0 statements while ignoring nested `#[cfg(test)] mod tests { ... }`
 * blocks, comments, char literals, and raw strings.
 */
export function mergeRustBarrelWiring(input: BarrelWiringMergeInput): BarrelWiringMergeResult {
  const index = scanRustTopLevel(input.existingContent);
  const warnings: string[] = [];
  const linesToAppend: string[] = [];

  const addModule = (rawMod: string): void => {
    const modIdent = normalizeRustTopLevelModuleIdent(rawMod);
    if (!modIdent) return;
    const bare = stripRustRawPrefix(modIdent);
    if (index.existingMods.has(bare)) return;
    index.existingMods.add(bare);
    linesToAppend.push(`pub mod ${modIdent};`);
  };

  for (const rawMod of input.modules) {
    addModule(rawMod);
  }

  for (const rawExp of input.exports) {
    const cleanedExp = stripRustCommentsAndLiterals(rawExp);
    const statements = splitAtDepthZero(cleanedExp, ';');
    for (const rawStmt of statements) {
      const stmt = rawStmt.trim();
      if (!stmt) continue;

      // Route `[pub(...)] mod <ident>` passed in exports to module handling
      if (RUST_MOD_DECL_RE.test(stmt)) {
        addModule(stmt);
        continue;
      }

      const useMatch = RUST_USE_STMT_RE.exec(stmt);
      const vis = useMatch ? (useMatch[1]?.trim() ?? '') : 'pub';
      const treeText = useMatch ? useMatch[2]!.trim() : stmt;
      const usePrefix = vis ? `${vis} use` : 'use';

      const leaves: RustUseLeaf[] = [];
      parseRustUseTree(treeText, [], false, leaves, warnings);

      for (const leaf of leaves) {
        if (leaf.kind === 'glob') {
          const globKey = `${leaf.prefix}::*`;
          if (index.existingGlobs.has(globKey)) continue;
          index.existingGlobs.add(globKey);
          linesToAppend.push(`${usePrefix} ${globKey};`);
          continue;
        }

        if (leaf.kind === 'anon') {
          const anonKey = `${leaf.path} as _`;
          if (index.existingAnonImports.has(anonKey)) continue;
          index.existingAnonImports.add(anonKey);
          linesToAppend.push(`${usePrefix} ${anonKey};`);
          continue;
        }

        if (leaf.kind === 'self') {
          if (index.existingMods.has(leaf.boundIdent) || index.existingBoundNames.has(leaf.boundIdent)) {
            warnings.push(
              `Skipping Rust self-import "${leaf.path}" because "${leaf.boundIdent}" is already declared at top level`,
            );
            continue;
          }
          index.existingBoundNames.add(leaf.boundIdent);
          linesToAppend.push(`${usePrefix} ${leaf.path};`);
          continue;
        }

        // Named or aliased import
        if (index.existingBoundNames.has(leaf.boundIdent)) {
          warnings.push(
            `Skipping Rust export "${leaf.path}${leaf.alias ? ` as ${leaf.alias}` : ''}" because "${leaf.boundIdent}" is already bound at top level`,
          );
          continue;
        }
        index.existingBoundNames.add(leaf.boundIdent);
        if (leaf.alias) {
          index.existingMods.add(leaf.boundIdent);
        }
        const rendered = leaf.alias
          ? `${usePrefix} ${leaf.path} as ${leaf.alias};`
          : `${usePrefix} ${leaf.path};`;
        linesToAppend.push(rendered);
      }
    }
  }

  const content = appendLines(input.existingContent, linesToAppend);
  return {
    content,
    changed: content !== input.existingContent,
    warnings,
  };
}

// ─── TypeScript / JavaScript Barrel Wiring Merger ────────────────────────────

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

// ─── Python Barrel Wiring Merger ─────────────────────────────────────────────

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

/** Built-in idempotent barrel wiring mergers indexed by canonical Language Pack ID. */
export const BUILT_IN_BARREL_WIRING_MERGERS: Readonly<Record<string, LanguageBarrelWiringMergeFn>> = {
  rust: mergeRustBarrelWiring,
  typescript: mergeTypeScriptBarrelWiring,
  javascript: mergeTypeScriptBarrelWiring,
  python: mergePythonBarrelWiring,
};
