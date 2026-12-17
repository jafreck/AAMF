import type {
  BarrelWiringMergeInput,
  BarrelWiringMergeResult,
  ModulePathCandidates,
} from '../types.js';
import { appendLines, normalizeCandidatePath, splitAtDepthZero } from './generic-barrel.js';

const RUST_VALID_IDENT_RE = /^(?:r#)?[A-Za-z_][A-Za-z0-9_]*$/;

function stripRustRawPrefix(ident: string): string {
  return ident.startsWith('r#') ? ident.slice(2) : ident;
}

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
 * Map a raw Rust module reference into candidate owned file/directory paths
 * (`<base>/<mod>.rs`, `<base>/<mod>/mod.rs`, `<base>/<mod>`).
 */
export function resolveRustModuleCandidates(
  rawModule: string,
  prefixBases: readonly string[],
): ModulePathCandidates | undefined {
  const modIdent = normalizeRustTopLevelModuleIdent(rawModule);
  if (!modIdent) return undefined;
  const bare = stripRustRawPrefix(modIdent);
  const exact: string[] = [];
  const dirs: string[] = [];
  for (const base of prefixBases) {
    const joinBase = (sub: string) => (base ? `${base}/${sub}` : sub);
    exact.push(normalizeCandidatePath(joinBase(`${bare}.rs`)));
    exact.push(normalizeCandidatePath(joinBase(`${bare}/mod.rs`)));
    dirs.push(normalizeCandidatePath(joinBase(bare)));
  }
  return { exact, dirs };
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
