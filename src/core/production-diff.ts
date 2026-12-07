/**
 * Deterministic, fail-closed production-code diff classifier.
 *
 * Used during Phase 4 epoch sealing and crash recovery to determine whether
 * post-integration changes (such as `test-writer` inline `#[cfg(test)]` blocks
 * or formatter whitespace adjustments) altered any non-test production code.
 *
 * All ambiguity, unrecognized extensions, or syntax anomalies fail closed
 * (returning `true` = semantic production code change).
 *
 * @module core/production-diff
 */

import { extname } from 'node:path';
import type { TargetChangeSetManager } from './target-change-set.js';

const BRACE_DELIMITED_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.go', '.java', '.cs', '.c', '.h', '.cpp', '.hpp', '.cc', '.hh',
]);

/** Languages where newlines are semantically significant (ASI or line-delimited preprocessors). */
const NEWLINE_SENSITIVE_BRACE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.go', '.cs', '.c', '.h', '.cpp', '.hpp', '.cc', '.hh',
]);

/** Multi-character Rust punctuation tokens (longest match first). */
const RUST_COMPOUND_PUNCT = [
  '..=', '...', '<<=', '>>=',
  '&&', '||', '==', '!=', '<=', '>=',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
  '<<', '>>', '->', '=>', '::', '..',
];

/** Multi-character brace-language punctuation tokens (longest match first). */
const BRACE_COMPOUND_PUNCT = [
  '>>>=', '===', '!==', '>>>', '<<=', '>>=', '&&=', '||=', '??=', '**=', '...',
  '&&', '||', '??', '==', '!=', '<=', '>=',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
  '<<', '>>', '++', '--', '->', '=>', '::', ':=', '<-', '**',
];

const JS_TS_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const C_FAMILY_EXTENSIONS = new Set(['.c', '.h', '.cpp', '.hpp', '.cc', '.hh', '.cs']);

interface RustToken {
  kind: 'ident' | 'punct' | 'literal' | 'outer-doc' | 'inner-doc';
  value: string;
}

/**
 * Lex Rust source into a sequence of non-whitespace tokens (preserving outer
 * doc comments `///`, `/**` and inner doc comments `//!`, `/*!` distinctly as
 * semantic tokens while stripping non-doc comments and whitespace). Returns
 * `undefined` on any unterminated or malformed literal/comment so callers fail
 * closed.
 */
function lexRust(source: string): RustToken[] | undefined {
  const tokens: RustToken[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i]!;

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }

    // Line comments: distinguish outer doc (///), inner doc (//!), and ordinary //
    if (ch === '/' && source[i + 1] === '/') {
      const start = i;
      i += 2;
      const isOuterDoc = source[i] === '/' && source[i + 1] !== '/';
      const isInnerDoc = source[i] === '!';
      while (i < len && source[i] !== '\n') i++;
      if (isOuterDoc) {
        tokens.push({ kind: 'outer-doc', value: source.slice(start, i).trimEnd() });
      } else if (isInnerDoc) {
        tokens.push({ kind: 'inner-doc', value: source.slice(start, i).trimEnd() });
      }
      continue;
    }

    // Nested block comments: distinguish outer doc (/**), inner doc (/*!), and ordinary /* */
    if (ch === '/' && source[i + 1] === '*') {
      const start = i;
      const isOuterDoc = source[i + 2] === '*' && source[i + 3] !== '*' && source[i + 3] !== '/';
      const isInnerDoc = source[i + 2] === '!';
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (depth !== 0) return undefined;
      if (isOuterDoc) {
        tokens.push({ kind: 'outer-doc', value: source.slice(start, i) });
      } else if (isInnerDoc) {
        tokens.push({ kind: 'inner-doc', value: source.slice(start, i) });
      }
      continue;
    }

    // Raw strings: r"...", r#"..."#, br"...", br#"..."#, cr"...", cr#"..."#
    if (
      (ch === 'r' || ((ch === 'b' || ch === 'c') && source[i + 1] === 'r'))
    ) {
      const start = i;
      let j = ch === 'r' ? i + 1 : i + 2;
      let hashes = 0;
      while (j < len && source[j] === '#') {
        hashes++;
        j++;
      }
      if (j < len && source[j] === '"') {
        j++;
        let closed = false;
        while (j < len) {
          if (source[j] === '"') {
            let matchHashes = 0;
            while (matchHashes < hashes && source[j + 1 + matchHashes] === '#') {
              matchHashes++;
            }
            if (matchHashes === hashes) {
              j += 1 + hashes;
              closed = true;
              break;
            }
          }
          j++;
        }
        if (!closed) return undefined;
        tokens.push({ kind: 'literal', value: source.slice(start, j) });
        i = j;
        continue;
      }
    }

    // Byte/C string literals: b"...", c"..."
    if ((ch === 'b' || ch === 'c') && source[i + 1] === '"') {
      const start = i;
      i += 2;
      let closed = false;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return undefined;
      tokens.push({ kind: 'literal', value: source.slice(start, i) });
      continue;
    }

    // Normal string literal: "..."
    if (ch === '"') {
      const start = i;
      i++;
      let closed = false;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return undefined;
      tokens.push({ kind: 'literal', value: source.slice(start, i) });
      continue;
    }

    // Byte char literal: b'a', b'\'', b'\x7f'
    if (ch === 'b' && source[i + 1] === "'") {
      const start = i;
      i += 2;
      if (i >= len) return undefined;
      if (source[i] === '\\') {
        i++;
        if (i >= len) return undefined;
        if (source[i] === 'x') {
          i += 3;
        } else {
          i++;
        }
      } else {
        const cp = source.codePointAt(i);
        if (cp === undefined || cp > 0x7f) return undefined;
        i++;
      }
      if (i >= len || source[i] !== "'") return undefined;
      i++;
      tokens.push({ kind: 'literal', value: source.slice(start, i) });
      continue;
    }

    // Char literal vs lifetime: 'a', '\'', '\n', '\x7f', '\u{1F600}', '😀' vs 'a / 'static / '_
    if (ch === "'") {
      const start = i;
      if (source[i + 1] === '\\') {
        i += 2;
        if (i >= len) return undefined;
        if (source[i] === 'u' && source[i + 1] === '{') {
          i += 2;
          while (i < len && /[0-9A-Fa-f_]/.test(source[i]!)) i++;
          if (source[i] !== '}') return undefined;
          i++;
        } else if (source[i] === 'x') {
          if (i + 2 >= len || !/[0-9A-Fa-f]/.test(source[i + 1]!) || !/[0-9A-Fa-f]/.test(source[i + 2]!)) {
            return undefined;
          }
          i += 3;
        } else {
          // Single-char escape: \', \", \\, \n, \r, \t, \0
          i++;
        }
        if (i >= len || source[i] !== "'") return undefined;
        i++;
        tokens.push({ kind: 'literal', value: source.slice(start, i) });
        continue;
      }
      if (i + 1 < len && source[i + 1] !== "'" && source[i + 1] !== '\n' && source[i + 1] !== '\r') {
        const cp = source.codePointAt(i + 1)!;
        const cpLen = cp > 0xffff ? 2 : 1;
        if (i + 1 + cpLen < len && source[i + 1 + cpLen] === "'") {
          i += 1 + cpLen + 1;
          tokens.push({ kind: 'literal', value: source.slice(start, i) });
          continue;
        }
      }
      // Lifetime token: 'ident or '_
      if (i + 1 >= len || !/[A-Za-z_]/.test(source[i + 1]!)) return undefined;
      i++;
      while (i < len && /[A-Za-z0-9_]/.test(source[i]!)) i++;
      tokens.push({ kind: 'ident', value: source.slice(start, i) });
      continue;
    }

    // Identifiers and keywords (including raw identifiers r#ident)
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      if (ch === 'r' && source[i + 1] === '#' && /[A-Za-z_]/.test(source[i + 2] ?? '')) {
        i += 2;
      }
      while (i < len && /[A-Za-z0-9_]/.test(source[i]!)) i++;
      tokens.push({ kind: 'ident', value: source.slice(start, i) });
      continue;
    }

    // Numeric literals (including suffixes & exponents)
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < len && /[0-9A-Za-z_.]/.test(source[i]!)) {
        // Stop before `..` range operator
        if (source[i] === '.' && source[i + 1] === '.') break;
        // Stop before `.method()` (dot followed by identifier)
        if (source[i] === '.' && /[A-Za-z_]/.test(source[i + 1] ?? '')) break;
        i++;
      }
      tokens.push({ kind: 'literal', value: source.slice(start, i) });
      continue;
    }

    // Multi-character compound Rust punctuation (distinguishes `&&` from `& &`, etc.)
    let matchedCompound: string | undefined;
    for (const op of RUST_COMPOUND_PUNCT) {
      if (source.startsWith(op, i)) {
        matchedCompound = op;
        break;
      }
    }
    if (matchedCompound) {
      tokens.push({ kind: 'punct', value: matchedCompound });
      i += matchedCompound.length;
      continue;
    }

    // Single punctuation character
    tokens.push({ kind: 'punct', value: ch });
    i++;
  }

  return tokens;
}

/**
 * Strip `#[cfg(test)]`-gated items ONLY at module item position (top-level or
 * directly inside a non-test `mod foo { ... }` body).
 *
 * Safety invariants (fail closed — returns `undefined` on any anomaly):
 * - Never strips `#[cfg(test)]` inside function bodies, `impl` blocks, `(...)`, `[...]`,
 *   or macro invocations (`stringify!(...)`, `quote! { ... }`, etc.).
 * - Only strips when `#[cfg(test)]` is the FIRST outer `#[...]` attribute on the item
 *   (preceding non-doc outer attributes could be attribute proc-macros that run even in
 *   non-test builds).
 * - Handles `const fn`, `const unsafe extern "C" fn`, `const X: T = Foo { .. };`,
 *   `mod tests { ... }`, `mod tests;`, `use ...;`, etc. accurately.
 */
function stripRustCfgTestItems(tokens: readonly RustToken[]): RustToken[] | undefined {
  // Validate overall delimiter balance up front so malformed files fail closed.
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (const t of tokens) {
    if (t.kind !== 'punct') continue;
    if (t.value === '{') braceDepth++;
    else if (t.value === '}') { braceDepth--; if (braceDepth < 0) return undefined; }
    else if (t.value === '(') parenDepth++;
    else if (t.value === ')') { parenDepth--; if (parenDepth < 0) return undefined; }
    else if (t.value === '[') bracketDepth++;
    else if (t.value === ']') { bracketDepth--; if (bracketDepth < 0) return undefined; }
  }
  if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) return undefined;

  const findMatchingBracket = (startIdx: number, endLimit: number, open: string, close: string): number => {
    let depth = 0;
    for (let j = startIdx; j < endLimit; j++) {
      const t = tokens[j]!;
      if (t.kind !== 'punct') continue;
      if (t.value === open) depth++;
      else if (t.value === close) {
        depth--;
        if (depth === 0) return j;
      }
    }
    return -1;
  };

  const isExactCfgTestAttr = (attrStart: number, attrEnd: number): boolean => {
    // Exact: # [ cfg ( test ) ]
    if (attrEnd - attrStart !== 6) return false;
    return (
      tokens[attrStart]?.kind === 'punct' && tokens[attrStart]?.value === '#' &&
      tokens[attrStart + 1]?.kind === 'punct' && tokens[attrStart + 1]?.value === '[' &&
      tokens[attrStart + 2]?.kind === 'ident' && tokens[attrStart + 2]?.value === 'cfg' &&
      tokens[attrStart + 3]?.kind === 'punct' && tokens[attrStart + 3]?.value === '(' &&
      tokens[attrStart + 4]?.kind === 'ident' && tokens[attrStart + 4]?.value === 'test' &&
      tokens[attrStart + 5]?.kind === 'punct' && tokens[attrStart + 5]?.value === ')' &&
      tokens[attrStart + 6]?.kind === 'punct' && tokens[attrStart + 6]?.value === ']'
    );
  };

  const processModuleRange = (rangeStart: number, rangeEnd: number): RustToken[] | undefined => {
    const out: RustToken[] = [];
    let i = rangeStart;

    while (i < rangeEnd) {
      // Inner doc comments (`//!`, `/*!`) attach to the enclosing module/crate — always emit verbatim.
      if (tokens[i]?.kind === 'inner-doc') {
        out.push(tokens[i]!);
        i++;
        continue;
      }

      // Inner attributes `#![...]` attach to the enclosing module/crate — always emit verbatim.
      if (
        tokens[i]?.kind === 'punct' && tokens[i]?.value === '#' &&
        tokens[i + 1]?.kind === 'punct' && tokens[i + 1]?.value === '!' &&
        tokens[i + 2]?.kind === 'punct' && tokens[i + 2]?.value === '['
      ) {
        const attrEnd = findMatchingBracket(i + 2, rangeEnd, '[', ']');
        if (attrEnd < 0) return undefined;
        for (let t = i; t <= attrEnd; t++) out.push(tokens[t]!);
        i = attrEnd + 1;
        continue;
      }

      // Collect leading outer doc comments (`///`, `/**`) + outer attributes at item boundary.
      const itemStart = i;
      let j = i;
      let firstOuterAttrIsCfgTest = false;
      let sawOuterAttr = false;
      let sawCfgTestAfterOtherAttr = false;

      while (j < rangeEnd) {
        if (tokens[j]?.kind === 'outer-doc') {
          j++;
        } else if (
          tokens[j]?.kind === 'punct' && tokens[j]?.value === '#' &&
          tokens[j + 1]?.kind === 'punct' && tokens[j + 1]?.value === '['
        ) {
          const attrEnd = findMatchingBracket(j + 1, rangeEnd, '[', ']');
          if (attrEnd < 0) return undefined;
          const isCfgTest = isExactCfgTestAttr(j, attrEnd);
          if (!sawOuterAttr) {
            sawOuterAttr = true;
            firstOuterAttrIsCfgTest = isCfgTest;
          } else if (isCfgTest && !firstOuterAttrIsCfgTest) {
            sawCfgTestAfterOtherAttr = true;
          }
          j = attrEnd + 1;
        } else {
          break;
        }
      }

      // If another outer attribute (potentially a proc-macro) preceded #[cfg(test)], fail closed.
      if (sawCfgTestAfterOtherAttr) return undefined;

      // Parse item header after optional attributes/docs.
      let k = j;
      if (tokens[k]?.kind === 'ident' && tokens[k]?.value === 'pub') {
        k++;
        if (tokens[k]?.kind === 'punct' && tokens[k]?.value === '(') {
          const visEnd = findMatchingBracket(k, rangeEnd, '(', ')');
          if (visEnd < 0) return undefined;
          k = visEnd + 1;
        }
      }
      let sawConst = false;
      while (k < rangeEnd) {
        const tok = tokens[k]!;
        if (
          tok.kind === 'ident' &&
          (tok.value === 'default' || tok.value === 'const' || tok.value === 'async' || tok.value === 'unsafe')
        ) {
          if (tok.value === 'const') sawConst = true;
          k++;
          continue;
        }
        if (tok.kind === 'ident' && tok.value === 'extern') {
          k++;
          if (tokens[k]?.kind === 'literal') k++;
          continue;
        }
        break;
      }

      const kw = tokens[k]?.kind === 'ident' ? tokens[k]!.value : undefined;
      // Determine item kind:
      // - `const fn` / `const unsafe extern "C" fn` -> kw === 'fn' (block/semi item)
      // - `const X: T = ...;` -> sawConst && kw !== 'fn' (semicolon-only item)
      const isFnOrBlockItem =
        kw === 'mod' || kw === 'fn' || kw === 'impl' || kw === 'struct' || kw === 'enum' || kw === 'trait' || kw === 'union';
      const isUseItem = kw === 'use';
      const isSemiOnlyItem =
        isUseItem || kw === 'static' || kw === 'type' || (sawConst && !isFnOrBlockItem);

      if (firstOuterAttrIsCfgTest) {
        if (!isFnOrBlockItem && !isSemiOnlyItem) return undefined;
        let pDepth = 0;
        let bDepth = 0;
        let cursor = k;
        let consumed = false;
        while (cursor < rangeEnd) {
          const tok = tokens[cursor]!;
          if (tok.kind === 'punct') {
            if (tok.value === '(') pDepth++;
            else if (tok.value === ')') pDepth--;
            else if (tok.value === '[') bDepth++;
            else if (tok.value === ']') bDepth--;
            else if (pDepth === 0 && bDepth === 0 && tok.value === ';') {
              cursor++;
              consumed = true;
              break;
            } else if (pDepth === 0 && bDepth === 0 && tok.value === '{') {
              const blockEnd = findMatchingBracket(cursor, rangeEnd, '{', '}');
              if (blockEnd < 0) return undefined;
              cursor = blockEnd + 1;
              if (isFnOrBlockItem) {
                consumed = true;
                break;
              }
              continue;
            }
          }
          cursor++;
        }
        if (!consumed) return undefined;
        i = cursor;
        continue;
      }

      // Non-cfg(test) item at module scope: emit its tokens, recursing ONLY into unannotated
      // `mod name { ... }` bodies (outer attribute proc-macros on a module receive inner tokens verbatim).
      if (kw === 'mod' && !sawConst && !sawOuterAttr) {
        // Check if this is `mod name { ... }` vs `mod name;`
        let cursor = k + 1;
        while (cursor < rangeEnd) {
          const tok = tokens[cursor]!;
          if (tok.kind === 'punct' && tok.value === ';') {
            for (let t = itemStart; t <= cursor; t++) out.push(tokens[t]!);
            i = cursor + 1;
            break;
          }
          if (tok.kind === 'punct' && tok.value === '{') {
            const blockEnd = findMatchingBracket(cursor, rangeEnd, '{', '}');
            if (blockEnd < 0) return undefined;
            for (let t = itemStart; t <= cursor; t++) out.push(tokens[t]!);
            const inner = processModuleRange(cursor + 1, blockEnd);
            if (!inner) return undefined;
            for (const tokInner of inner) out.push(tokInner);
            out.push(tokens[blockEnd]!);
            i = blockEnd + 1;
            break;
          }
          cursor++;
        }
        if (cursor >= rangeEnd) return undefined;
        continue;
      }

      // Any other non-test item (fn, struct, impl, const, macro invocation, etc.):
      // emit verbatim up to its balanced terminator so macros like `stringify!(#[cfg(test)] ...)`
      // are NEVER scanned for #[cfg(test)] stripping.
      let pDepth = 0;
      let bDepth = 0;
      let cursor = k < rangeEnd ? k : j;
      let itemEnd = -1;
      while (cursor < rangeEnd) {
        const tok = tokens[cursor]!;
        if (tok.kind === 'punct') {
          if (tok.value === '(') pDepth++;
          else if (tok.value === ')') {
            pDepth--;
            if (pDepth === 0 && bDepth === 0 && tokens[cursor + 1]?.value === ';') {
              itemEnd = cursor + 2;
              break;
            }
          } else if (tok.value === '[') bDepth++;
          else if (tok.value === ']') {
            bDepth--;
            if (pDepth === 0 && bDepth === 0 && tokens[cursor + 1]?.value === ';') {
              itemEnd = cursor + 2;
              break;
            }
          } else if (pDepth === 0 && bDepth === 0 && tok.value === ';') {
            itemEnd = cursor + 1;
            break;
          } else if (pDepth === 0 && bDepth === 0 && tok.value === '{') {
            const blockEnd = findMatchingBracket(cursor, rangeEnd, '{', '}');
            if (blockEnd < 0) return undefined;
            cursor = blockEnd + 1;
            if (!isSemiOnlyItem) {
              itemEnd = cursor;
              break;
            }
            continue;
          }
        }
        cursor++;
      }
      if (itemEnd < 0) {
        // Unrecognized trailing tokens at module scope (e.g. expression-less macro without ;) -> emit verbatim.
        for (let t = itemStart; t < rangeEnd; t++) out.push(tokens[t]!);
        break;
      }
      for (let t = itemStart; t < itemEnd; t++) out.push(tokens[t]!);
      i = itemEnd;
    }

    return out;
  };

  return processModuleRange(0, tokens.length);
}

/**
 * Lex a generic brace-delimited language into non-whitespace tokens while
 * preserving string, template, char literals, and comments verbatim so
 * directives (e.g. `// @ts-expect-error`, `//go:build`) remain semantic.
 * Preserves newline boundaries in ASI- and preprocessor-sensitive languages
 * (JS/TS, Go, C/C++/C#) so line-break changes like `return\n1;` or `#define`
 * boundaries are always treated as semantic.
 * Returns `undefined` on any unterminated string or block comment (fail closed).
 */
function lexBraceLanguage(source: string, ext: string): string[] | undefined {
  const tokens: string[] = [];
  const len = source.length;
  const isGo = ext === '.go';
  const preserveNewlines = NEWLINE_SENSITIVE_BRACE_EXTENSIONS.has(ext);
  let i = 0;

  while (i < len) {
    const ch = source[i]!;
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i += 2;
      else i++;
      if (preserveNewlines && tokens.length > 0 && tokens[tokens.length - 1] !== '\n') {
        tokens.push('\n');
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }

    // Line comment (preserved verbatim without trailing spaces; fail closed on C/C++ backslash line splice)
    if (ch === '/' && source[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      const rawComment = source.slice(start, i);
      const trimmedComment = rawComment.trimEnd();
      if (ext !== '.cs' && C_FAMILY_EXTENSIONS.has(ext) && trimmedComment.endsWith('\\')) {
        return undefined;
      }
      tokens.push(trimmedComment);
      continue;
    }

    // Block comment (preserved verbatim)
    if (ch === '/' && source[i + 1] === '*') {
      const start = i;
      i += 2;
      let closed = false;
      while (i + 1 < len) {
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return undefined;
      tokens.push(source.slice(start, i));
      continue;
    }

    // Fail closed on Java/C# triple-quoted text blocks / raw strings (`"""..."""`)
    if (source.startsWith('"""', i)) {
      return undefined;
    }

    // Fail closed on C# verbatim/interpolated string prefixes (`@"..."`, `$"..."`, `$@"..."`, `@$"..."`)
    if (ext === '.cs' && (ch === '@' || (ch === '$' && (source[i + 1] === '"' || source[i + 1] === '@')))) {
      return undefined;
    }

    // String / char / backtick literals
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      const start = i;
      i++;
      let closed = false;
      while (i < len) {
        if (quote === '`' && !isGo && source[i] === '$' && source[i + 1] === '{') {
          // Template interpolation can contain nested quotes/expressions; fail closed.
          return undefined;
        }
        if (source[i] === '\\' && !(quote === '`' && isGo)) {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return undefined;
      tokens.push(source.slice(start, i));
      continue;
    }

    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_.]/.test(source[i]!)) i++;
      // Fail closed on C++14 numeric digit separators (e.g. `1'000`) so `'` never desynchronizes char/string lexing
      if (source[i] === "'" && C_FAMILY_EXTENSIONS.has(ext)) {
        return undefined;
      }
      tokens.push(source.slice(start, i));
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i]!)) i++;
      const ident = source.slice(start, i);
      // Fail closed on C++ raw string literals (`R"..."`, `u8R"..."`, `uR"..."`, `UR"..."`, `LR"..."`)
      if (source[i] === '"' && C_FAMILY_EXTENSIONS.has(ext) && ident.endsWith('R')) {
        return undefined;
      }
      tokens.push(ident);
      continue;
    }

    // Fail closed on C/C++/C# preprocessor directives (e.g. `#define FOO(x)` vs `#define FOO (x)`)
    if (ch === '#' && C_FAMILY_EXTENSIONS.has(ext)) {
      return undefined;
    }

    // Fail closed on `/` outside comments in JS/TS so regex literal whitespace changes never bypass
    if (ch === '/' && JS_TS_EXTENSIONS.has(ext)) {
      return undefined;
    }

    // Compound multi-character operators
    let matchedOp: string | undefined;
    for (const op of BRACE_COMPOUND_PUNCT) {
      if (source.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      tokens.push(matchedOp);
      i += matchedOp.length;
      continue;
    }

    tokens.push(ch);
    i++;
  }

  return tokens;
}

/**
 * Returns `true` if the change to `relPath` may have altered non-test
 * production code (fail-closed). Returns `false` ONLY when we can prove
 * deterministically that production tokens are identical (e.g., byte-identical,
 * Rust `#[cfg(test)]`-only / `rustfmt`-only changes, or whitespace-only
 * formatting changes in brace-delimited languages).
 */
export function hasProductionCodeChange(
  relPath: string,
  before: string | undefined,
  after: string | undefined,
): boolean {
  if (before === after) return false;
  if (before === undefined || after === undefined) return true;

  const ext = extname(relPath).toLowerCase();

  if (ext === '.rs') {
    const beforeTokens = lexRust(before);
    const afterTokens = lexRust(after);
    if (!beforeTokens || !afterTokens) return true;
    const beforeProd = stripRustCfgTestItems(beforeTokens);
    const afterProd = stripRustCfgTestItems(afterTokens);
    if (!beforeProd || !afterProd) return true;
    if (beforeProd.length !== afterProd.length) return true;
    for (let i = 0; i < beforeProd.length; i++) {
      if (
        beforeProd[i]!.kind !== afterProd[i]!.kind ||
        beforeProd[i]!.value !== afterProd[i]!.value
      ) {
        return true;
      }
    }
    return false;
  }

  if (BRACE_DELIMITED_EXTENSIONS.has(ext)) {
    const beforeTokens = lexBraceLanguage(before, ext);
    const afterTokens = lexBraceLanguage(after, ext);
    if (!beforeTokens || !afterTokens) return true;
    if (beforeTokens.length !== afterTokens.length) return true;
    for (let i = 0; i < beforeTokens.length; i++) {
      if (beforeTokens[i] !== afterTokens[i]) return true;
    }
    return false;
  }

  // Indentation-sensitive, config, manifest, or unknown file types fail closed.
  return true;
}

/**
 * Returns `true` when `relPath` unambiguously identifies a dedicated test file
 * (outside production source modules), such as `tests/...`, `__tests__/...`,
 * `*_test.<ext>`, `*.test.<ext>`, or `*.spec.<ext>`.
 */
export function isDedicatedTestPath(relPath: string): boolean {
  const norm = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (/(?:^|\/)(?:tests|__tests__)\//.test(norm)) return true;
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (/(?:_test|\.(?:test|spec))\.[^./]+$/i.test(base)) return true;
  if (/^test_[^/]+\.py$/i.test(base)) return true;
  return false;
}

/**
 * Filter `changedPaths` between `fromTreeOid` and `toTreeOid` down to paths
 * that have a potential non-test production code change.
 * Fails closed (retains the path) whenever blobs cannot be read or classified.
 */
export async function filterSemanticChangedPaths(
  fromTreeOid: string,
  toTreeOid: string,
  changedPaths: readonly string[],
  targetChanges: TargetChangeSetManager,
): Promise<string[]> {
  if (changedPaths.length === 0 || fromTreeOid === toTreeOid) return [];

  const [beforeEntries, afterEntries] = await Promise.all([
    targetChanges.getTreeEntries(fromTreeOid),
    targetChanges.getTreeEntries(toTreeOid),
  ]);

  const semantic: string[] = [];
  for (const relPath of changedPaths) {
    const beforeEntry = beforeEntries.get(relPath);
    const afterEntry = afterEntries.get(relPath);
    if (!beforeEntry && !afterEntry) continue;
    if (beforeEntry && afterEntry && beforeEntry.mode === afterEntry.mode && beforeEntry.sha === afterEntry.sha) {
      continue;
    }
    // Mode change (e.g. executable bit or symlink), addition, or deletion fails closed.
    if (!beforeEntry || !afterEntry || beforeEntry.mode !== afterEntry.mode || beforeEntry.mode === '120000') {
      semantic.push(relPath);
      continue;
    }
    const [beforeText, afterText] = await Promise.all([
      targetChanges.readBlobUtf8(beforeEntry.sha),
      targetChanges.readBlobUtf8(afterEntry.sha),
    ]);
    if (beforeText === undefined || afterText === undefined) {
      semantic.push(relPath);
      continue;
    }
    if (hasProductionCodeChange(relPath, beforeText, afterText)) {
      semantic.push(relPath);
    }
  }
  return semantic;
}
