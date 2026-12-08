/**
 * Language-specific, deterministic, fail-closed production-code diff classifiers.
 *
 * Strips only provably non-semantic constructs (such as Rust `#[cfg(test)]`
 * module items, Rust item/member-level `#[allow(...)]`/`#[expect(...)]`
 * diagnostic lint-suppression attributes when no unknown/proc-macro attribute
 * is present, and non-semantic formatting whitespace) and fails closed on any
 * ambiguity, syntax anomaly, or potential proc-macro interaction.
 *
 * @module languages/production-diff
 */

import { extname } from 'node:path';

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

/** Diagnostic-only Rust lint attributes safe to strip at verified item/member boundaries. */
const STRIPPABLE_LINT_ATTRS = new Set(['allow', 'expect']);

/**
 * Explicit allowlist of provably benign diagnostic/scaffolding Rust lints
 * permitted inside strippable `#[allow(...)]` / `#[expect(...)]` /
 * `#![allow(...)]` / `#![expect(...)]` attributes.
 *
 * Security-, soundness-, correctness-, and catch-all lints (`warnings`,
 * `unsafe_code`, `unsafe_op_in_unsafe_fn`, `unused`, `unused_must_use`,
 * `improper_ctypes`, `improper_ctypes_definitions`, `arithmetic_overflow`,
 * `unconditional_panic`, `invalid_*`, `unknown_lints`, `clippy::all`,
 * `clippy::correctness`, `clippy::suspicious`, `clippy::perf`,
 * `clippy::pedantic`, `clippy::restriction`, `clippy::nursery`, and any
 * unknown/custom lint) are intentionally excluded so they always fail closed.
 */
const STRIPPABLE_BENIGN_LINTS = new Set([
  // Benign rustc diagnostic/scaffolding lints
  'dead_code',
  'unused_imports',
  'unused_variables',
  'unused_mut',
  'unused_assignments',
  'unused_parens',
  'unused_braces',
  'unused_macros',
  'unused_labels',
  'unused_qualifications',
  'unused_doc_comments',
  'unreachable_code',
  'unreachable_patterns',
  'non_snake_case',
  'non_camel_case_types',
  'non_upper_case_globals',
  'non_shorthand_field_patterns',
  'redundant_semicolons',
  'elided_lifetimes_in_paths',
  'single_use_lifetimes',
  'missing_docs',
  'missing_debug_implementations',
  // Benign clippy style/complexity/documentation lints
  'clippy::doc_markdown',
  'clippy::too_many_arguments',
  'clippy::type_complexity',
  'clippy::large_enum_variant',
  'clippy::module_inception',
  'clippy::new_without_default',
  'clippy::should_implement_trait',
  'clippy::wrong_self_convention',
  'clippy::needless_return',
  'clippy::collapsible_if',
  'clippy::collapsible_else_if',
  'clippy::manual_range_contains',
  'clippy::redundant_field_names',
  'clippy::len_without_is_empty',
  'clippy::single_match',
  'clippy::match_like_matches_macro',
  'clippy::upper_case_acronyms',
  'clippy::enum_variant_names',
  'clippy::field_reassign_with_default',
  'clippy::derivable_impls',
  'clippy::needless_borrow',
  'clippy::explicit_auto_deref',
  'clippy::let_and_return',
  'clippy::doc_lazy_continuation',
  'clippy::missing_safety_doc',
  'clippy::unnecessary_cast',
  'clippy::identity_op',
  'clippy::zero_prefixed_literal',
  'clippy::bool_comparison',
  'clippy::question_mark',
  'clippy::unnecessary_unwrap',
  'clippy::needless_lifetimes',
  'clippy::extra_unused_lifetimes',
  'clippy::vec_init_then_push',
  'clippy::from_over_into',
  'clippy::inherent_to_string',
  'clippy::box_default',
  'clippy::redundant_closure',
  'clippy::map_identity',
  'clippy::unnecessary_map_or',
  'clippy::unnecessary_lazy_evaluations',
  'clippy::op_ref',
  'clippy::needless_range_loop',
  'clippy::manual_strip',
  'clippy::manual_clamp',
  'clippy::manual_map',
  'clippy::manual_flatten',
  'clippy::ptr_arg',
  'clippy::too_long_first_doc_paragraph',
  'clippy::items_after_test_module',
  'clippy::useless_conversion',
  'clippy::clone_on_copy',
  'clippy::redundant_clone',
  'clippy::unnecessary_to_owned',
  'clippy::match_single_binding',
  'clippy::cognitive_complexity',
]);

/** All built-in Rust lint attributes (do not behave as proc-macros). */
const ALL_BUILTIN_LINT_ATTRS = new Set(['allow', 'expect', 'warn', 'deny', 'forbid']);

/** Rust standard library built-in derive traits (never arbitrary proc-macros). */
const BUILTIN_STD_DERIVES = new Set([
  'Clone', 'Copy', 'Debug', 'Default', 'PartialEq', 'Eq', 'PartialOrd', 'Ord', 'Hash',
]);

export interface RustToken {
  kind: 'ident' | 'punct' | 'literal' | 'outer-doc' | 'inner-doc';
  value: string;
}

interface ParsedOuterAttr {
  start: number;
  end: number;
  isCfgTest: boolean;
  isStrippable: boolean;
  isSafe: boolean;
}

interface CollectedLeadingAttrs {
  nextIdx: number;
  attrs: ParsedOuterAttr[];
  firstOuterAttrIsCfgTest: boolean;
  sawCfgTestAfterOtherAttr: boolean;
  allSafe: boolean;
}

function isPlainIdent(tok: RustToken | undefined): tok is RustToken {
  return tok !== undefined && tok.kind === 'ident' && !tok.value.startsWith("'");
}

function isRustStringLiteral(value: string): boolean {
  return value.startsWith('"') || /^r#*"/.test(value);
}

/**
 * Validate arguments inside `#[allow(...)]`, `#[expect(...)]`, `#[warn(...)]`,
 * `#[deny(...)]`, or `#[forbid(...)]`.
 *
 * Accepts ONLY a non-empty comma-separated list (optional trailing comma) of:
 * - lint paths: `ident` or `ident::ident(::ident)*`
 * - at most one `reason = <string-literal>` (standard `"..."` or raw `r#"..."#`)
 * Requires at least one lint path and rejects any nested delimiters, macros,
 * expressions, or unrecognized key-value entries.
 */
function isValidLintArgs(
  tokens: readonly RustToken[],
  start: number,
  end: number,
  allowedLintNames?: ReadonlySet<string>,
): boolean {
  if (start >= end) return false;
  let lintCount = 0;
  let reasonCount = 0;
  let pos = start;

  while (pos < end) {
    if (
      isPlainIdent(tokens[pos]) &&
      tokens[pos]!.value === 'reason' &&
      tokens[pos + 1]?.kind === 'punct' &&
      tokens[pos + 1]?.value === '='
    ) {
      if (pos + 2 >= end) return false;
      const lit = tokens[pos + 2]!;
      if (lit.kind !== 'literal' || !isRustStringLiteral(lit.value)) return false;
      reasonCount++;
      if (reasonCount > 1) return false;
      pos += 3;
    } else {
      if (!isPlainIdent(tokens[pos])) return false;
      let lintPath = tokens[pos]!.value;
      pos++;
      while (pos < end && tokens[pos]?.kind === 'punct' && tokens[pos]?.value === '::') {
        pos++;
        if (pos >= end || !isPlainIdent(tokens[pos])) return false;
        lintPath += `::${tokens[pos]!.value}`;
        pos++;
      }
      if (allowedLintNames && !allowedLintNames.has(lintPath)) return false;
      lintCount++;
    }

    if (pos < end) {
      if (tokens[pos]?.kind !== 'punct' || tokens[pos]?.value !== ',') return false;
      pos++;
    }
  }

  return lintCount >= 1 && reasonCount <= 1;
}

function isLintAttrOfNames(
  tokens: readonly RustToken[],
  attrStart: number,
  attrEnd: number,
  isInner: boolean,
  allowedNames: ReadonlySet<string>,
  allowedLintNames?: ReadonlySet<string>,
): boolean {
  const nameIdx = isInner ? attrStart + 3 : attrStart + 2;
  if (attrEnd < nameIdx + 3) return false;
  if (tokens[attrStart]?.kind !== 'punct' || tokens[attrStart]?.value !== '#') return false;
  if (isInner) {
    if (tokens[attrStart + 1]?.kind !== 'punct' || tokens[attrStart + 1]?.value !== '!') return false;
    if (tokens[attrStart + 2]?.kind !== 'punct' || tokens[attrStart + 2]?.value !== '[') return false;
  } else {
    if (tokens[attrStart + 1]?.kind !== 'punct' || tokens[attrStart + 1]?.value !== '[') return false;
  }
  if (tokens[attrEnd]?.kind !== 'punct' || tokens[attrEnd]?.value !== ']') return false;
  const nameTok = tokens[nameIdx];
  if (!isPlainIdent(nameTok) || !allowedNames.has(nameTok.value)) return false;
  if (tokens[nameIdx + 1]?.kind !== 'punct' || tokens[nameIdx + 1]?.value !== '(') return false;
  if (tokens[attrEnd - 1]?.kind !== 'punct' || tokens[attrEnd - 1]?.value !== ')') return false;
  return isValidLintArgs(tokens, nameIdx + 2, attrEnd - 1, allowedLintNames);
}

function isStrippableLintAttr(
  tokens: readonly RustToken[],
  attrStart: number,
  attrEnd: number,
  isInner: boolean,
): boolean {
  return isLintAttrOfNames(
    tokens,
    attrStart,
    attrEnd,
    isInner,
    STRIPPABLE_LINT_ATTRS,
    STRIPPABLE_BENIGN_LINTS,
  );
}

function isSafeBuiltinDeriveAttr(
  tokens: readonly RustToken[],
  attrStart: number,
  attrEnd: number,
): boolean {
  if (attrEnd < attrStart + 6) return false;
  if (
    tokens[attrStart + 2]?.kind !== 'ident' || tokens[attrStart + 2]?.value !== 'derive' ||
    tokens[attrStart + 3]?.kind !== 'punct' || tokens[attrStart + 3]?.value !== '(' ||
    tokens[attrEnd - 1]?.kind !== 'punct' || tokens[attrEnd - 1]?.value !== ')' ||
    tokens[attrEnd]?.kind !== 'punct' || tokens[attrEnd]?.value !== ']'
  ) {
    return false;
  }

  let pos = attrStart + 4;
  const end = attrEnd - 1;
  if (pos >= end) return false;
  let count = 0;

  while (pos < end) {
    const leadingColons = tokens[pos]?.kind === 'punct' && tokens[pos]?.value === '::';
    if (leadingColons) pos++;
    if (pos >= end || !isPlainIdent(tokens[pos])) return false;
    const segments: string[] = [tokens[pos]!.value];
    pos++;
    while (pos < end && tokens[pos]?.kind === 'punct' && tokens[pos]?.value === '::') {
      pos++;
      if (pos >= end || !isPlainIdent(tokens[pos])) return false;
      segments.push(tokens[pos]!.value);
      pos++;
    }
    if (segments.length === 1) {
      if (leadingColons || !BUILTIN_STD_DERIVES.has(segments[0]!)) return false;
    } else {
      const root = segments[0]!;
      const leaf = segments[segments.length - 1]!;
      if ((root !== 'core' && root !== 'std') || !BUILTIN_STD_DERIVES.has(leaf)) return false;
    }
    count++;

    if (pos < end) {
      if (tokens[pos]?.kind !== 'punct' || tokens[pos]?.value !== ',') return false;
      pos++;
    }
  }

  return count >= 1;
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
 * Strip `#[cfg(test)]`-gated module items and provably diagnostic-only Rust
 * lint-suppression attributes (`#[allow(...)]`, `#[expect(...)]`,
 * `#![allow(...)]`, `#![expect(...)]`) ONLY at strictly verified item and
 * member boundaries.
 *
 * Safety invariants (fail closed — returns `undefined` on any anomaly):
 * - Never strips `#[cfg(test)]` inside function bodies, `impl` blocks, `(...)`,
 *   `[...]`, or macro invocations (`stringify!(...)`, `quote! { ... }`, etc.).
 * - Never strips `#[allow(...)]`/`#[expect(...)]` inside function bodies,
 *   expressions, or macro invocations.
 * - Only strips `#[cfg(test)]` when it is the FIRST outer `#[...]` attribute on
 *   a module item (preceding outer attributes fail closed).
 * - Only strips `#[allow(...)]`/`#[expect(...)]` on an item/member when BOTH the
 *   enclosing container AND the annotated item/member have exclusively known
 *   safe built-in non-proc-macro outer attributes (no custom derives or unknown
 *   attribute macros).
 */
function stripRustNonSemanticTokens(tokens: readonly RustToken[]): RustToken[] | undefined {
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

  const isSafeBuiltinOuterAttr = (attrStart: number, attrEnd: number): boolean => {
    if (attrEnd < attrStart + 3) return false;
    if (
      tokens[attrStart]?.kind !== 'punct' || tokens[attrStart]?.value !== '#' ||
      tokens[attrStart + 1]?.kind !== 'punct' || tokens[attrStart + 1]?.value !== '[' ||
      tokens[attrEnd]?.kind !== 'punct' || tokens[attrEnd]?.value !== ']'
    ) {
      return false;
    }
    const nameTok = tokens[attrStart + 2];
    if (!isPlainIdent(nameTok)) return false;
    const name = nameTok.value;

    if (ALL_BUILTIN_LINT_ATTRS.has(name)) {
      return isLintAttrOfNames(tokens, attrStart, attrEnd, false, ALL_BUILTIN_LINT_ATTRS);
    }
    if (name === 'derive') {
      return isSafeBuiltinDeriveAttr(tokens, attrStart, attrEnd);
    }
    if (name === 'non_exhaustive' || name === 'cold' || name === 'track_caller') {
      return attrEnd === attrStart + 3;
    }
    if (name === 'inline') {
      if (attrEnd === attrStart + 3) return true;
      return (
        attrEnd === attrStart + 6 &&
        tokens[attrStart + 3]?.kind === 'punct' && tokens[attrStart + 3]?.value === '(' &&
        isPlainIdent(tokens[attrStart + 4]) &&
        tokens[attrStart + 5]?.kind === 'punct' && tokens[attrStart + 5]?.value === ')'
      );
    }
    const isStringEqForm = (): boolean => (
      attrEnd === attrStart + 5 &&
      tokens[attrStart + 3]?.kind === 'punct' && tokens[attrStart + 3]?.value === '=' &&
      tokens[attrStart + 4]?.kind === 'literal' && isRustStringLiteral(tokens[attrStart + 4]!.value)
    );
    const isNonEmptyParenForm = (): boolean => (
      tokens[attrStart + 3]?.kind === 'punct' && tokens[attrStart + 3]?.value === '(' &&
      findMatchingBracket(attrStart + 3, attrEnd, '(', ')') === attrEnd - 1 &&
      attrEnd - 1 > attrStart + 4
    );
    if (name === 'cfg' || name === 'repr') {
      return isNonEmptyParenForm();
    }
    if (name === 'must_use') {
      return attrEnd === attrStart + 3 || isStringEqForm();
    }
    if (name === 'deprecated') {
      return attrEnd === attrStart + 3 || isStringEqForm() || isNonEmptyParenForm();
    }
    if (name === 'doc') {
      return isStringEqForm() || isNonEmptyParenForm();
    }
    return false;
  };

  const collectLeadingOuterAttrs = (start: number, rangeEnd: number): CollectedLeadingAttrs | undefined => {
    const attrs: ParsedOuterAttr[] = [];
    let j = start;
    let firstOuterAttrIsCfgTest = false;
    let sawOuterAttr = false;
    let sawCfgTestAfterOtherAttr = false;
    let allSafe = true;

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
        const isStrippable = isStrippableLintAttr(tokens, j, attrEnd, false);
        const isSafe = isStrippable || isSafeBuiltinOuterAttr(j, attrEnd);
        if (!sawOuterAttr) {
          sawOuterAttr = true;
          firstOuterAttrIsCfgTest = isCfgTest;
        } else if (isCfgTest && !firstOuterAttrIsCfgTest) {
          sawCfgTestAfterOtherAttr = true;
        }
        if (!isSafe) allSafe = false;
        attrs.push({ start: j, end: attrEnd, isCfgTest, isStrippable, isSafe });
        j = attrEnd + 1;
      } else {
        break;
      }
    }

    return { nextIdx: j, attrs, firstOuterAttrIsCfgTest, sawCfgTestAfterOtherAttr, allSafe };
  };

  const emitLeadingRange = (
    out: RustToken[],
    start: number,
    end: number,
    attrs: readonly ParsedOuterAttr[],
    stripSafeLint: boolean,
  ): void => {
    if (!stripSafeLint) {
      for (let t = start; t < end; t++) out.push(tokens[t]!);
      return;
    }
    let attrIdx = 0;
    let t = start;
    while (t < end) {
      while (attrIdx < attrs.length && attrs[attrIdx]!.end < t) attrIdx++;
      const current = attrs[attrIdx];
      if (current && t === current.start) {
        if (!current.isStrippable) {
          for (let a = current.start; a <= current.end; a++) out.push(tokens[a]!);
        }
        t = current.end + 1;
        attrIdx++;
        continue;
      }
      out.push(tokens[t]!);
      t++;
    }
  };

  const skipVisibilityAndModifiers = (
    start: number,
    rangeEnd: number,
  ): { nextIdx: number; sawConst: boolean } | undefined => {
    let k = start;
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
    return { nextIdx: k, sawConst };
  };

  /**
   * Scan from `startIdx` past generics, signatures, and `where` clauses to the
   * top-level `;` or `{ ... }` body terminator of a Rust item header.
   * Respects const-generic `{ ... }` blocks inside `<...>`.
   */
  const scanToBodyOrSemi = (
    startIdx: number,
    rangeEnd: number,
  ): { kind: 'semi'; pos: number } | { kind: 'block'; pos: number; blockEnd: number } | undefined => {
    let pDepth = 0;
    let bDepth = 0;
    let aDepth = 0;
    let cursor = startIdx;

    while (cursor < rangeEnd) {
      const tok = tokens[cursor]!;
      if (tok.kind === 'punct') {
        if (tok.value === '(') pDepth++;
        else if (tok.value === ')') {
          pDepth--;
          if (pDepth < 0) return undefined;
        } else if (tok.value === '[') bDepth++;
        else if (tok.value === ']') {
          bDepth--;
          if (bDepth < 0) return undefined;
        } else if (pDepth === 0 && bDepth === 0) {
          if (tok.value === '<') aDepth++;
          else if (tok.value === '<<') aDepth += 2;
          else if (tok.value === '>' && aDepth > 0) aDepth--;
          else if (tok.value === '>>' && aDepth > 0) aDepth = Math.max(0, aDepth - 2);
          else if (tok.value === ';') {
            if (aDepth === 0) return { kind: 'semi', pos: cursor };
          } else if (tok.value === '{') {
            const blockEnd = findMatchingBracket(cursor, rangeEnd, '{', '}');
            if (blockEnd < 0) return undefined;
            if (aDepth === 0) return { kind: 'block', pos: cursor, blockEnd };
            cursor = blockEnd + 1;
            continue;
          }
        }
      }
      cursor++;
    }
    return undefined;
  };

  const scanToSemiSkippingBlocks = (startIdx: number, rangeEnd: number): number => {
    let pDepth = 0;
    let bDepth = 0;
    let cursor = startIdx;
    while (cursor < rangeEnd) {
      const tok = tokens[cursor]!;
      if (tok.kind === 'punct') {
        if (tok.value === '(') pDepth++;
        else if (tok.value === ')') {
          pDepth--;
          if (pDepth < 0) return -1;
        } else if (tok.value === '[') bDepth++;
        else if (tok.value === ']') {
          bDepth--;
          if (bDepth < 0) return -1;
        } else if (pDepth === 0 && bDepth === 0 && tok.value === ';') {
          return cursor;
        } else if (pDepth === 0 && bDepth === 0 && tok.value === '{') {
          const blockEnd = findMatchingBracket(cursor, rangeEnd, '{', '}');
          if (blockEnd < 0) return -1;
          cursor = blockEnd + 1;
          continue;
        }
      }
      cursor++;
    }
    return -1;
  };

  const scanGenericItemEnd = (startIdx: number, rangeEnd: number, isSemiOnlyItem: boolean): number => {
    let pDepth = 0;
    let bDepth = 0;
    let cursor = startIdx;
    while (cursor < rangeEnd) {
      const tok = tokens[cursor]!;
      if (tok.kind === 'punct') {
        if (tok.value === '(') pDepth++;
        else if (tok.value === ')') {
          pDepth--;
          if (pDepth < 0) return -1;
          if (pDepth === 0 && bDepth === 0 && tokens[cursor + 1]?.kind === 'punct' && tokens[cursor + 1]?.value === ';') {
            return cursor + 2;
          }
        } else if (tok.value === '[') bDepth++;
        else if (tok.value === ']') {
          bDepth--;
          if (bDepth < 0) return -1;
          if (pDepth === 0 && bDepth === 0 && tokens[cursor + 1]?.kind === 'punct' && tokens[cursor + 1]?.value === ';') {
            return cursor + 2;
          }
        } else if (pDepth === 0 && bDepth === 0 && tok.value === ';') {
          return cursor + 1;
        } else if (pDepth === 0 && bDepth === 0 && tok.value === '{') {
          const blockEnd = findMatchingBracket(cursor, rangeEnd, '{', '}');
          if (blockEnd < 0) return -1;
          cursor = blockEnd + 1;
          if (!isSemiOnlyItem) return cursor;
          continue;
        }
      }
      cursor++;
    }
    return -1;
  };

  const processStructFields = (rangeStart: number, rangeEnd: number): RustToken[] | undefined => {
    const out: RustToken[] = [];
    let i = rangeStart;

    while (i < rangeEnd) {
      const collected = collectLeadingOuterAttrs(i, rangeEnd);
      if (!collected) return undefined;
      const j = collected.nextIdx;
      let k = j;
      if (tokens[k]?.kind === 'ident' && tokens[k]?.value === 'pub') {
        k++;
        if (tokens[k]?.kind === 'punct' && tokens[k]?.value === '(') {
          const visEnd = findMatchingBracket(k, rangeEnd, '(', ')');
          if (visEnd < 0) return undefined;
          k = visEnd + 1;
        }
      }
      if (
        k + 1 >= rangeEnd ||
        !isPlainIdent(tokens[k]) ||
        tokens[k + 1]?.kind !== 'punct' ||
        tokens[k + 1]?.value !== ':'
      ) {
        return undefined;
      }

      let pDepth = 0;
      let bDepth = 0;
      let localBraceDepth = 0;
      let aDepth = 0;
      let cursor = k + 2;
      let commaIdx = -1;
      while (cursor < rangeEnd) {
        const tok = tokens[cursor]!;
        if (tok.kind === 'punct') {
          if (tok.value === '(') pDepth++;
          else if (tok.value === ')') { pDepth--; if (pDepth < 0) return undefined; }
          else if (tok.value === '[') bDepth++;
          else if (tok.value === ']') { bDepth--; if (bDepth < 0) return undefined; }
          else if (tok.value === '{') localBraceDepth++;
          else if (tok.value === '}') { localBraceDepth--; if (localBraceDepth < 0) return undefined; }
          else if (pDepth === 0 && bDepth === 0 && localBraceDepth === 0) {
            if (tok.value === '<') aDepth++;
            else if (tok.value === '<<') aDepth += 2;
            else if (tok.value === '>' && aDepth > 0) aDepth--;
            else if (tok.value === '>>' && aDepth > 0) aDepth = Math.max(0, aDepth - 2);
            else if (tok.value === ',' && aDepth === 0) {
              commaIdx = cursor;
              break;
            }
          }
        }
        cursor++;
      }
      if (pDepth !== 0 || bDepth !== 0 || localBraceDepth !== 0 || aDepth !== 0) return undefined;
      const fieldEnd = commaIdx >= 0 ? commaIdx + 1 : rangeEnd;
      emitLeadingRange(out, i, j, collected.attrs, collected.allSafe);
      for (let t = j; t < fieldEnd; t++) out.push(tokens[t]!);
      i = fieldEnd;
    }

    return out;
  };

  const scanToCommaOrEnd = (startIdx: number, rangeEnd: number): number => {
    let pDepth = 0;
    let bDepth = 0;
    let localBraceDepth = 0;
    let cursor = startIdx;
    while (cursor < rangeEnd) {
      const tok = tokens[cursor]!;
      if (tok.kind === 'punct') {
        if (tok.value === '(') pDepth++;
        else if (tok.value === ')') { pDepth--; if (pDepth < 0) return -1; }
        else if (tok.value === '[') bDepth++;
        else if (tok.value === ']') { bDepth--; if (bDepth < 0) return -1; }
        else if (tok.value === '{') localBraceDepth++;
        else if (tok.value === '}') { localBraceDepth--; if (localBraceDepth < 0) return -1; }
        else if (pDepth === 0 && bDepth === 0 && localBraceDepth === 0 && tok.value === ',') {
          return cursor + 1;
        }
      }
      cursor++;
    }
    if (pDepth !== 0 || bDepth !== 0 || localBraceDepth !== 0) return -1;
    return rangeEnd;
  };

  const processEnumVariants = (rangeStart: number, rangeEnd: number): RustToken[] | undefined => {
    const out: RustToken[] = [];
    let i = rangeStart;

    while (i < rangeEnd) {
      const collected = collectLeadingOuterAttrs(i, rangeEnd);
      if (!collected) return undefined;
      const j = collected.nextIdx;
      if (j >= rangeEnd || !isPlainIdent(tokens[j])) return undefined;

      const cursor = j + 1;
      if (tokens[cursor]?.kind === 'punct' && tokens[cursor]?.value === '{') {
        const blockEnd = findMatchingBracket(cursor, rangeEnd, '{', '}');
        if (blockEnd < 0) return undefined;
        const variantEnd = scanToCommaOrEnd(blockEnd + 1, rangeEnd);
        if (variantEnd < 0) return undefined;
        emitLeadingRange(out, i, j, collected.attrs, collected.allSafe);
        out.push(tokens[j]!, tokens[cursor]!);
        if (collected.allSafe) {
          const innerFields = processStructFields(cursor + 1, blockEnd);
          if (!innerFields) return undefined;
          for (const tokInner of innerFields) out.push(tokInner);
        } else {
          for (let t = cursor + 1; t < blockEnd; t++) out.push(tokens[t]!);
        }
        for (let t = blockEnd; t < variantEnd; t++) out.push(tokens[t]!);
        i = variantEnd;
        continue;
      }

      const variantEnd = scanToCommaOrEnd(cursor, rangeEnd);
      if (variantEnd < 0) return undefined;
      emitLeadingRange(out, i, j, collected.attrs, collected.allSafe);
      for (let t = j; t < variantEnd; t++) out.push(tokens[t]!);
      i = variantEnd;
    }

    return out;
  };

  const processImplOrTraitBody = (rangeStart: number, rangeEnd: number): RustToken[] | undefined => {
    const out: RustToken[] = [];
    let i = rangeStart;

    while (i < rangeEnd) {
      if (tokens[i]?.kind === 'inner-doc') {
        out.push(tokens[i]!);
        i++;
        continue;
      }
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

      const collected = collectLeadingOuterAttrs(i, rangeEnd);
      if (!collected) return undefined;
      const j = collected.nextIdx;
      const header = skipVisibilityAndModifiers(j, rangeEnd);
      if (!header) return undefined;
      const { nextIdx: k, sawConst } = header;
      const nextTok = tokens[k + 1];
      const nextIsBang = nextTok?.kind === 'punct' && nextTok.value === '!';
      const kw = !nextIsBang && tokens[k]?.kind === 'ident' ? tokens[k]!.value : undefined;

      if (kw === 'fn' && isPlainIdent(nextTok)) {
        const term = scanToBodyOrSemi(k + 1, rangeEnd);
        if (!term) return undefined;
        const memberEnd = term.kind === 'block' ? term.blockEnd + 1 : term.pos + 1;
        emitLeadingRange(out, i, j, collected.attrs, collected.allSafe);
        for (let t = j; t < memberEnd; t++) out.push(tokens[t]!);
        i = memberEnd;
        continue;
      }

      if ((kw === 'type' && isPlainIdent(nextTok)) || (sawConst && kw !== 'fn' && !nextIsBang)) {
        const semiPos = scanToSemiSkippingBlocks(k, rangeEnd);
        if (semiPos < 0) return undefined;
        const memberEnd = semiPos + 1;
        emitLeadingRange(out, i, j, collected.attrs, collected.allSafe);
        for (let t = j; t < memberEnd; t++) out.push(tokens[t]!);
        i = memberEnd;
        continue;
      }

      // Macro invocation or unrecognized associated member: preserve verbatim.
      const memberEnd = scanGenericItemEnd(k < rangeEnd ? k : j, rangeEnd, false);
      if (memberEnd < 0) {
        for (let t = i; t < rangeEnd; t++) out.push(tokens[t]!);
        break;
      }
      for (let t = i; t < memberEnd; t++) out.push(tokens[t]!);
      i = memberEnd;
    }

    return out;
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

      // Inner attributes `#![...]` at module/crate scope: strip safe lint-suppression attrs, keep all others verbatim.
      if (
        tokens[i]?.kind === 'punct' && tokens[i]?.value === '#' &&
        tokens[i + 1]?.kind === 'punct' && tokens[i + 1]?.value === '!' &&
        tokens[i + 2]?.kind === 'punct' && tokens[i + 2]?.value === '['
      ) {
        const attrEnd = findMatchingBracket(i + 2, rangeEnd, '[', ']');
        if (attrEnd < 0) return undefined;
        if (!isStrippableLintAttr(tokens, i, attrEnd, true)) {
          for (let t = i; t <= attrEnd; t++) out.push(tokens[t]!);
        }
        i = attrEnd + 1;
        continue;
      }

      const itemStart = i;
      const collected = collectLeadingOuterAttrs(i, rangeEnd);
      if (!collected) return undefined;

      // If another outer attribute preceded #[cfg(test)], fail closed.
      if (collected.sawCfgTestAfterOtherAttr) return undefined;

      const j = collected.nextIdx;
      const header = skipVisibilityAndModifiers(j, rangeEnd);
      if (!header) return undefined;
      const { nextIdx: k, sawConst } = header;

      const nextTok = tokens[k + 1];
      const nextIsBang = nextTok?.kind === 'punct' && nextTok.value === '!';
      const rawKw = tokens[k]?.kind === 'ident' ? tokens[k]!.value : undefined;
      const isNamedItemKw =
        rawKw === 'mod' || rawKw === 'fn' || rawKw === 'struct' || rawKw === 'enum' || rawKw === 'trait' || rawKw === 'union';
      const kw = isNamedItemKw
        ? (!nextIsBang && isPlainIdent(nextTok) ? rawKw : undefined)
        : (!nextIsBang ? rawKw : undefined);
      const isFnOrBlockItem =
        kw === 'mod' || kw === 'fn' || kw === 'impl' || kw === 'struct' || kw === 'enum' || kw === 'trait' || kw === 'union';
      const isSemiOnlyItem =
        kw === 'use' || kw === 'static' || kw === 'type' || (sawConst && !isFnOrBlockItem && !nextIsBang);

      if (collected.firstOuterAttrIsCfgTest) {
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

      // Module declaration or inline `mod name { ... }` with only safe built-in outer attrs.
      if (kw === 'mod' && !sawConst && collected.allSafe) {
        let cursor = k + 1;
        while (cursor < rangeEnd) {
          const tok = tokens[cursor]!;
          if (tok.kind === 'punct' && tok.value === ';') {
            emitLeadingRange(out, itemStart, j, collected.attrs, true);
            for (let t = j; t <= cursor; t++) out.push(tokens[t]!);
            i = cursor + 1;
            break;
          }
          if (tok.kind === 'punct' && tok.value === '{') {
            const blockEnd = findMatchingBracket(cursor, rangeEnd, '{', '}');
            if (blockEnd < 0) return undefined;
            emitLeadingRange(out, itemStart, j, collected.attrs, true);
            for (let t = j; t <= cursor; t++) out.push(tokens[t]!);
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

      // Container items (`impl`, `trait`, `enum`, `struct`, `union`) with only safe built-in outer attrs.
      if (
        (kw === 'impl' || kw === 'trait' || kw === 'enum' || kw === 'struct' || kw === 'union') &&
        !sawConst &&
        collected.allSafe
      ) {
        const term = scanToBodyOrSemi(k + 1, rangeEnd);
        if (!term) return undefined;
        emitLeadingRange(out, itemStart, j, collected.attrs, true);
        if (term.kind === 'semi') {
          for (let t = j; t <= term.pos; t++) out.push(tokens[t]!);
          i = term.pos + 1;
          continue;
        }
        for (let t = j; t <= term.pos; t++) out.push(tokens[t]!);
        const inner = (kw === 'impl' || kw === 'trait')
          ? processImplOrTraitBody(term.pos + 1, term.blockEnd)
          : kw === 'enum'
            ? processEnumVariants(term.pos + 1, term.blockEnd)
            : processStructFields(term.pos + 1, term.blockEnd);
        if (!inner) return undefined;
        for (const tokInner of inner) out.push(tokInner);
        out.push(tokens[term.blockEnd]!);
        i = term.blockEnd + 1;
        continue;
      }

      // Other genuine Rust items (`fn`, `use`, `static`, `type`, `const`) with only safe built-in outer attrs:
      // strip safe lint attrs on the item boundary, but emit the item body completely verbatim.
      if ((isFnOrBlockItem || isSemiOnlyItem) && collected.allSafe) {
        let itemEnd: number;
        if (isSemiOnlyItem) {
          const semiPos = scanToSemiSkippingBlocks(k, rangeEnd);
          if (semiPos < 0) return undefined;
          itemEnd = semiPos + 1;
        } else {
          const term = scanToBodyOrSemi(k + 1, rangeEnd);
          if (!term) return undefined;
          itemEnd = term.kind === 'block' ? term.blockEnd + 1 : term.pos + 1;
        }
        emitLeadingRange(out, itemStart, j, collected.attrs, true);
        for (let t = j; t < itemEnd; t++) out.push(tokens[t]!);
        i = itemEnd;
        continue;
      }

      // Any item with unknown/proc-macro outer attributes or any macro invocation:
      // emit completely verbatim so macros and proc-macros are NEVER stripped.
      let itemEnd: number;
      if (isFnOrBlockItem && !sawConst) {
        const term = scanToBodyOrSemi(k + 1, rangeEnd);
        itemEnd = term ? (term.kind === 'block' ? term.blockEnd + 1 : term.pos + 1) : -1;
      } else {
        itemEnd = scanGenericItemEnd(k < rangeEnd ? k : j, rangeEnd, isSemiOnlyItem);
      }
      if (itemEnd < 0) {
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
 * Language-specific dedicated test path classifier.
 *
 * Returns `true` when `relPath` unambiguously identifies a dedicated test file
 * that is NOT compiled as production source.
 *
 * For Rust (`.rs`): Cargo compiles `.rs` files under any `src/` tree into the
 * production crate (and `syncRustModuleTree` emits `pub mod` without
 * `#[cfg(test)]`), so `.rs` files under `src/` are NEVER classified as
 * dedicated test paths — only Cargo integration test files outside `src/`
 * (e.g., `tests/...` or `crates/<pkg>/tests/...`).
 */
export function isLanguageDedicatedTestPath(relPath: string): boolean {
  const norm = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
  const ext = extname(norm).toLowerCase();
  if (ext === '.rs') {
    if (/(?:^|\/)src\//.test(norm)) return false;
    return /(?:^|\/)tests\//.test(norm);
  }
  if (/(?:^|\/)(?:tests|__tests__)\//.test(norm)) return true;
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (/(?:_test|\.(?:test|spec))\.[^./]+$/i.test(base)) return true;
  if (/^test_[^/]+\.py$/i.test(base)) return true;
  return false;
}

export function tokenizeRust(source: string): RustToken[] | undefined {
  return lexRust(source);
}

export function normalizeRustProductionTokens(tokens: readonly RustToken[]): RustToken[] | undefined {
  return stripRustNonSemanticTokens(tokens);
}

/**
 * Language-dispatched, fail-closed production-code change classifier for a
 * file extension (lowercase with leading dot, e.g. `'.rs'`, `'.ts'`).
 * Returns `false` ONLY when production tokens are deterministically identical.
 */
export function hasLanguageProductionCodeChange(
  ext: string,
  before: string,
  after: string,
): boolean {
  if (ext === '.rs') {
    const beforeTokens = lexRust(before);
    const afterTokens = lexRust(after);
    if (!beforeTokens || !afterTokens) return true;
    const beforeProd = stripRustNonSemanticTokens(beforeTokens);
    const afterProd = stripRustNonSemanticTokens(afterTokens);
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
