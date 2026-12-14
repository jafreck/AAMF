/**
 * Deterministic Rust module-tree synchronization for target crates.
 *
 * Parallel workers are prohibited from editing shared `lib.rs` and `mod.rs`
 * files to avoid write races. Running this helper at integration/quiescent
 * barriers before `cargo build` guarantees every migrated `.rs` file inside
 * a Cargo crate's `src/` tree is declared in its parent module file so `rustc`
 * actually compiles and type-checks all generated code.
 *
 * @module languages/rust-module-sync
 */

import { constants } from 'node:fs';
import { open, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Logger } from '../logging/logger.js';
import { isPathInsideRoot } from '../util/fs.js';
import { isExcludedManagedDir } from './metadata.js';
import type { ModuleSyncResult, SyncModuleTreeOptions } from './types.js';

const RUST_STRICT_OR_RESERVED_KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else',
  'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop',
  'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self',
  'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use',
  'where', 'while',
  // Reserved keywords
  'abstract', 'become', 'box', 'do', 'final', 'gen', 'macro', 'override',
  'priv', 'try', 'typeof', 'unsized', 'virtual', 'yield',
]);

// Keywords that cannot be used even with `r#` raw identifiers.
const UNESCAPABLE_KEYWORDS = new Set(['crate', 'self', 'Self', 'super']);
const VALID_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type RustModuleSyncResult = ModuleSyncResult;

async function pathExistsAsFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function pathExistsAsDir(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

function toRustModuleIdent(segment: string): string | undefined {
  if (!VALID_IDENT_RE.test(segment)) return undefined;
  if (UNESCAPABLE_KEYWORDS.has(segment)) return undefined;
  if (RUST_STRICT_OR_RESERVED_KEYWORDS.has(segment)) return `r#${segment}`;
  return segment;
}

/**
 * Strip Rust line/block comments and string literals so `mod <ident>` checks
 * do not match commented-out declarations.
 */
function stripRustCommentsAndStrings(source: string): string {
  const out: string[] = [];
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : '';

    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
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
    out.push(ch);
    i++;
  }
  return out.join('');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function skipRustWhitespaceAndComments(source: string, start: number): number {
  let i = start;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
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
          i++;
        }
      }
      continue;
    }
    break;
  }
  return i;
}

function readRustStringLiteral(
  source: string,
  start: number,
): { readonly value: string; readonly nextIndex: number } | undefined {
  const len = source.length;
  if (start >= len) return undefined;

  // Standard string literal: "..."
  if (source[start] === '"') {
    let i = start + 1;
    let value = '';
    while (i < len && source[i] !== '"') {
      if (source[i] === '\\' && i + 1 < len) {
        const esc = source[i + 1]!;
        if (esc === 'n') value += '\n';
        else if (esc === 'r') value += '\r';
        else if (esc === 't') value += '\t';
        else value += esc;
        i += 2;
      } else {
        value += source[i]!;
        i++;
      }
    }
    if (i >= len) return undefined;
    return { value, nextIndex: i + 1 };
  }

  // Raw string literal: r"..." or r#"..."#
  if (source[start] === 'r') {
    let i = start + 1;
    let hashes = 0;
    while (i < len && source[i] === '#') {
      hashes++;
      i++;
    }
    if (source[i] !== '"') return undefined;
    i++;
    const closeSeq = `"${'#'.repeat(hashes)}`;
    const closeIdx = source.indexOf(closeSeq, i);
    if (closeIdx === -1) return undefined;
    return { value: source.slice(i, closeIdx), nextIndex: closeIdx + closeSeq.length };
  }

  return undefined;
}

function readRustIdent(
  source: string,
  start: number,
): { readonly ident: string; readonly nextIndex: number } | undefined {
  const len = source.length;
  let i = start;
  if (source.startsWith('r#', i)) i += 2;
  const identStart = i;
  if (i >= len || !/[A-Za-z_]/.test(source[i]!)) return undefined;
  i++;
  while (i < len && /[A-Za-z0-9_]/.test(source[i]!)) i++;
  return { ident: source.slice(identStart, i), nextIndex: i };
}

/**
 * Extract absolute paths of `.rs` files explicitly wired by `filePath` via
 * `#[path = "..."]` / `#[cfg_attr(..., path = "...")]` attributes or
 * `include!("...")` macros, ignoring occurrences inside comments or strings.
 */
function extractRustExplicitFileRefs(filePath: string, source: string): string[] {
  const refs: string[] = [];
  const fileDir = dirname(filePath);
  const len = source.length;
  let i = 0;
  let braceDepth = 0;
  // Stack of active inline `mod <name> { ... }` blocks and their directory segments.
  const inlineModStack: Array<{ readonly depth: number; readonly dirSegment: string }> = [];
  let pendingPathAttr: string | undefined;

  const currentModBaseDir = (): string =>
    inlineModStack.length > 0
      ? resolve(fileDir, ...inlineModStack.map((entry) => entry.dirSegment))
      : fileDir;

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : '';

    // Comments
    if (ch === '/' && (next === '/' || next === '*')) {
      i = skipRustWhitespaceAndComments(source, i);
      continue;
    }

    // String / byte-string / raw-string literals (skip so embedded code never false-positives)
    if (ch === '"') {
      const lit = readRustStringLiteral(source, i);
      i = lit ? lit.nextIndex : len;
      continue;
    }
    if (ch === 'b' && (next === '"' || next === 'r')) {
      const lit = readRustStringLiteral(source, i + 1);
      if (lit) {
        i = lit.nextIndex;
        continue;
      }
    }
    if (ch === 'r' && (next === '"' || next === '#')) {
      const lit = readRustStringLiteral(source, i);
      if (lit) {
        i = lit.nextIndex;
        continue;
      }
    }

    // Outer attributes: `#[path = "..."]` or `#[cfg_attr(..., path = "...")]`
    if (ch === '#' && next !== '!') {
      const openBracket = skipRustWhitespaceAndComments(source, i + 1);
      if (source[openBracket] === '[') {
        let j = openBracket + 1;
        let bracketDepth = 1;
        let attrPath: string | undefined;
        while (j < len && bracketDepth > 0) {
          const ac = source[j]!;
          const an = j + 1 < len ? source[j + 1]! : '';
          if (ac === '/' && (an === '/' || an === '*')) {
            j = skipRustWhitespaceAndComments(source, j);
            continue;
          }
          if (ac === '"') {
            const lit = readRustStringLiteral(source, j);
            j = lit ? lit.nextIndex : len;
            continue;
          }
          if (ac === 'r' && (an === '"' || an === '#')) {
            const lit = readRustStringLiteral(source, j);
            if (lit) {
              j = lit.nextIndex;
              continue;
            }
          }
          if (ac === '[') {
            bracketDepth++;
            j++;
            continue;
          }
          if (ac === ']') {
            bracketDepth--;
            j++;
            continue;
          }
          if (/[A-Za-z_]/.test(ac)) {
            const word = readRustIdent(source, j);
            if (word) {
              j = word.nextIndex;
              if (word.ident === 'path') {
                const eqPos = skipRustWhitespaceAndComments(source, j);
                if (source[eqPos] === '=') {
                  const strPos = skipRustWhitespaceAndComments(source, eqPos + 1);
                  const lit = readRustStringLiteral(source, strPos);
                  if (lit) {
                    attrPath = lit.value;
                    j = lit.nextIndex;
                  }
                }
              }
              continue;
            }
          }
          j++;
        }
        if (attrPath !== undefined) {
          pendingPathAttr = attrPath;
          if (attrPath.endsWith('.rs')) {
            refs.push(resolve(currentModBaseDir(), attrPath));
          }
        }
        i = j;
        continue;
      }
    }

    // Identifiers: track `include!("...")` and inline `mod <ident> { ... }`
    if (/[A-Za-z_]/.test(ch)) {
      const word = readRustIdent(source, i);
      if (word) {
        i = word.nextIndex;
        if (word.ident === 'include') {
          const bangPos = skipRustWhitespaceAndComments(source, i);
          if (source[bangPos] === '!') {
            const openPos = skipRustWhitespaceAndComments(source, bangPos + 1);
            const delim = source[openPos];
            if (delim === '(' || delim === '[' || delim === '{') {
              const strPos = skipRustWhitespaceAndComments(source, openPos + 1);
              const lit = readRustStringLiteral(source, strPos);
              if (lit) {
                refs.push(resolve(fileDir, lit.value));
                i = lit.nextIndex;
                continue;
              }
            }
          }
        } else if (word.ident === 'mod') {
          const namePos = skipRustWhitespaceAndComments(source, i);
          const modName = readRustIdent(source, namePos);
          if (modName) {
            const afterName = skipRustWhitespaceAndComments(source, modName.nextIndex);
            const attr = pendingPathAttr;
            pendingPathAttr = undefined;
            if (source[afterName] === '{') {
              braceDepth++;
              inlineModStack.push({
                depth: braceDepth,
                dirSegment: attr ?? modName.ident,
              });
              i = afterName + 1;
              continue;
            }
            if (source[afterName] === ';') {
              if (attr !== undefined) {
                refs.push(resolve(currentModBaseDir(), attr));
              }
              i = afterName + 1;
              continue;
            }
          }
        } else if (
          word.ident !== 'pub'
          && word.ident !== 'unsafe'
          && word.ident !== 'crate'
          && word.ident !== 'super'
          && word.ident !== 'self'
          && word.ident !== 'in'
        ) {
          pendingPathAttr = undefined;
        }
        continue;
      }
    }

    if (ch === '{') {
      braceDepth++;
      pendingPathAttr = undefined;
    } else if (ch === '}') {
      if (inlineModStack.length > 0 && inlineModStack[inlineModStack.length - 1]!.depth === braceDepth) {
        inlineModStack.pop();
      }
      if (braceDepth > 0) braceDepth--;
      pendingPathAttr = undefined;
    } else if (ch === ';') {
      pendingPathAttr = undefined;
    }

    i++;
  }

  return refs;
}

async function collectExplicitlyReferencedRsFiles(rsFiles: readonly string[]): Promise<Set<string>> {
  const referenced = new Set<string>();
  for (const filePath of rsFiles) {
    let source: string;
    try {
      source = await readFile(filePath, 'utf-8');
    } catch {
      continue;
    }
    if (!source.includes('path') && !source.includes('include')) continue;
    for (const refPath of extractRustExplicitFileRefs(filePath, source)) {
      referenced.add(resolve(refPath));
    }
  }
  return referenced;
}

function hasModuleDeclaration(source: string, ident: string): boolean {
  const bare = ident.startsWith('r#') ? ident.slice(2) : ident;
  const cleaned = stripRustCommentsAndStrings(source);
  const escaped = escapeRegExp(bare);
  const modRe = new RegExp(`\\bmod\\s+(?:r#)?${escaped}\\s*[;{]`);
  if (modRe.test(cleaned)) return true;
  const aliasRe = new RegExp(`\\buse\\b[^;]*\\bas\\s+(?:r#)?${escaped}\\s*[;},]`);
  return aliasRe.test(cleaned);
}

async function discoverRustCrateSrcDirs(rootDir: string, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const names = new Set(entries.map(e => e.name));

  if (names.has('Cargo.toml') && names.has('src')) {
    const srcDir = join(rootDir, 'src');
    if (await pathExistsAsDir(srcDir)) {
      out.push(srcDir);
    }
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (isExcludedManagedDir(entry.name, names)) continue;
    if (entry.name === 'src' && names.has('Cargo.toml')) continue;
    await discoverRustCrateSrcDirs(join(rootDir, entry.name), out);
  }
  return out;
}

async function collectRsFiles(dir: string, srcRoot: string, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    const relFromSrc = relative(srcRoot, fullPath).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      // Cargo auto-discovers binaries under src/bin/ — never declare `pub mod bin;`
      if (relFromSrc === 'bin') continue;
      await collectRsFiles(fullPath, srcRoot, out);
    } else if (entry.isFile() && entry.name.endsWith('.rs')) {
      out.push(fullPath);
    }
  }
  return out;
}

async function ensureModuleDeclaration(
  root: string,
  parentFile: string,
  childIdent: string,
  updatedFiles: Set<string>,
  explicitPathAttr?: string,
): Promise<boolean> {
  let existing = '';
  const exists = await pathExistsAsFile(parentFile);
  const destination = exists ? await realpath(parentFile) : join(await realpath(dirname(parentFile)), basename(parentFile));
  if (!isPathInsideRoot(root, destination)) throw new Error(`Rust module declaration outside the target worktree: ${parentFile}`);
  if (exists) {
    existing = await readFile(destination, 'utf-8');
    if (hasModuleDeclaration(existing, childIdent)) {
      return false;
    }
  }
  const decl = explicitPathAttr
    ? `#[path = "${explicitPathAttr}"]\npub mod ${childIdent};\n`
    : `pub mod ${childIdent};\n`;
  const nextContent = !exists
    ? decl
    : existing.length === 0
      ? decl
      : existing.endsWith('\n')
        ? `${existing}${decl}`
        : `${existing}\n${decl}`;
  if (!exists) await writeFile(destination, nextContent, { flag: 'wx' });
  else {
    // This write runs in the trusted runtime, not the agent sandbox. Never truncate
    // until the descriptor identifies a single regular inode inside this checkout.
    const file = await open(destination, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const current = await realpath(parentFile), pinned = await file.stat({ bigint: true }), now = await stat(current, { bigint: true });
      if (!isPathInsideRoot(root, current) || !pinned.isFile() || pinned.nlink !== 1n || pinned.dev !== now.dev || pinned.ino !== now.ino) {
        throw new Error(`Unsafe Rust module declaration destination: ${parentFile}`);
      }
      await file.truncate(0);
      await file.writeFile(nextContent);
    } finally { await file.close(); }
  }
  updatedFiles.add(parentFile);
  return true;
}

function hasPreExistingRsInModuleSubtree(
  ancestorDir: string,
  resolvedRsFiles: readonly string[],
  onlyFilesSet: ReadonlySet<string>,
  libRs: string,
  mainRs: string,
): boolean {
  const resolvedAncestorDir = resolve(ancestorDir);
  const rust2018Sibling = resolve(dirname(resolvedAncestorDir), `${basename(resolvedAncestorDir)}.rs`);
  const isCrateRootCollision =
    rust2018Sibling === resolve(libRs) || rust2018Sibling === resolve(mainRs);

  for (const candidate of resolvedRsFiles) {
    if (onlyFilesSet.has(candidate)) continue;
    if (!isCrateRootCollision && candidate === rust2018Sibling) {
      return true;
    }
    const rel = relative(resolvedAncestorDir, candidate);
    if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) {
      return true;
    }
  }
  return false;
}

/**
 * Synchronize Rust `pub mod` declarations for every Cargo crate under
 * `targetRoot`. Idempotent and non-destructive: existing module declarations
 * and Rust 2018 `<dir>.rs` module files are preserved without conflict.
 */
export async function syncRustModuleTree(
  targetRoot: string,
  logger?: Logger,
  options?: SyncModuleTreeOptions,
): Promise<RustModuleSyncResult> {
  const onlyFilesSet = options?.onlyFiles !== undefined
    ? new Set([...options.onlyFiles].map(file => resolve(file)))
    : undefined;
  if (onlyFilesSet && onlyFilesSet.size === 0) {
    return { cratesScanned: 0, filesUpdated: [], declarationsAdded: 0 };
  }

  const srcDirs = await discoverRustCrateSrcDirs(targetRoot);
  const root = srcDirs.length ? await realpath(targetRoot) : targetRoot;
  const updatedFiles = new Set<string>();
  let declarationsAdded = 0;

  for (const srcDir of srcDirs) {
    if (!isPathInsideRoot(root, await realpath(srcDir))) throw new Error(`Rust source directory outside the target worktree: ${srcDir}`);
    const libRs = join(srcDir, 'lib.rs');
    const mainRs = join(srcDir, 'main.rs');
    const crateRootFile = (await pathExistsAsFile(libRs))
      ? libRs
      : (await pathExistsAsFile(mainRs))
        ? mainRs
        : undefined;
    if (!crateRootFile) continue;

    const rsFiles = await collectRsFiles(srcDir, srcDir);
    const explicitlyReferenced = await collectExplicitlyReferencedRsFiles(rsFiles);
    const resolvedRsFiles = onlyFilesSet ? rsFiles.map(file => resolve(file)) : [];
    for (const filePath of rsFiles) {
      const resolvedFilePath = resolve(filePath);
      if (onlyFilesSet && !onlyFilesSet.has(resolvedFilePath)) continue;
      if (explicitlyReferenced.has(resolvedFilePath)) continue;
      const rel = relative(srcDir, filePath).replaceAll('\\', '/');
      if (rel === 'lib.rs' || rel === 'main.rs' || rel === 'mod.rs') continue;

      const segments = rel.split('/');
      const fileName = segments[segments.length - 1]!;
      const stem = fileName.slice(0, -'.rs'.length);
      const isModFile = stem === 'mod';

      // Build chain of (parentDir, childModuleName) from leaf up to srcDir
      const moduleSegments = isModFile ? segments.slice(0, -1) : [...segments.slice(0, -1), stem];
      if (moduleSegments.length === 0) continue;

      // Validate all segments are legal Rust module identifiers before mutating anything
      const idents = moduleSegments.map(toRustModuleIdent);
      if (idents.some(id => id === undefined)) continue;

      for (let depth = 0; depth < moduleSegments.length; depth++) {
        const childIdent = idents[depth]!;
        let parentFile: string;
        let explicitPathAttr: string | undefined;
        if (depth === 0) {
          parentFile = crateRootFile;
          // Inside `src/lib.rs`, a bare `pub mod lib;` triggers rustc E0761
          // (ambiguous between `src/lib.rs` and `src/lib/mod.rs`); same for
          // `pub mod main;` inside `src/main.rs`. Disambiguate with `#[path]`.
          const bareSegment = moduleSegments[0]!;
          if (
            (crateRootFile === libRs && bareSegment === 'lib') ||
            (crateRootFile === mainRs && bareSegment === 'main')
          ) {
            explicitPathAttr = `${bareSegment}/mod.rs`;
          }
        } else {
          const parentSegments = moduleSegments.slice(0, depth);
          const parentDir = join(srcDir, ...parentSegments);
          // Respect Rust 2018 `<parent>.rs` if it already exists to avoid E0761,
          // EXCEPT never confuse crate root `src/lib.rs` / `src/main.rs` with a
          // submodule file for `src/lib/` or `src/main/`.
          const rust2018Sibling = join(dirname(parentDir), `${basename(parentDir)}.rs`);
          const isCrateRootCollision =
            rust2018Sibling === libRs || rust2018Sibling === mainRs;
          parentFile = (!isCrateRootCollision && await pathExistsAsFile(rust2018Sibling))
            ? rust2018Sibling
            : join(parentDir, 'mod.rs');
        }
        // If an intermediate ancestor module is already explicitly wired via
        // `#[path = "..."]` (its `mod.rs` or Rust 2018 `<dir>.rs` is referenced),
        // never inject a duplicate `pub mod <ancestor>;` into its parent.
        if (depth < moduleSegments.length - 1) {
          const ancestorDir = join(srcDir, ...moduleSegments.slice(0, depth + 1));
          const ancestorModRs = resolve(join(ancestorDir, 'mod.rs'));
          const ancestorSiblingRs = resolve(dirname(ancestorDir), `${basename(ancestorDir)}.rs`);
          const isAncestorRootCollision =
            ancestorSiblingRs === resolve(libRs) || ancestorSiblingRs === resolve(mainRs);
          if (
            explicitlyReferenced.has(ancestorModRs)
            || (!isAncestorRootCollision && explicitlyReferenced.has(ancestorSiblingRs))
          ) {
            continue;
          }
        }
        if (onlyFilesSet && depth < moduleSegments.length - 1) {
          const parentExists = await pathExistsAsFile(parentFile);
          const parentAlreadyDeclares =
            parentExists && hasModuleDeclaration(await readFile(parentFile, 'utf-8'), childIdent);
          if (!parentAlreadyDeclares) {
            const ancestorDir = join(srcDir, ...moduleSegments.slice(0, depth + 1));
            if (hasPreExistingRsInModuleSubtree(ancestorDir, resolvedRsFiles, onlyFilesSet, libRs, mainRs)) {
              logger?.warn(
                `Skipping Rust module declaration for "${rel}": ancestor module "${moduleSegments.slice(0, depth + 1).join('::')}" is undeclared in ${basename(parentFile)} and contains pre-existing files outside the active transaction`,
              );
              break;
            }
          }
        }
        if (await ensureModuleDeclaration(root, parentFile, childIdent, updatedFiles, explicitPathAttr)) {
          declarationsAdded++;
        }
      }
    }
  }

  if (declarationsAdded > 0 && logger) {
    logger.info(
      `Synced Rust module tree: added ${declarationsAdded} declaration(s) across ${updatedFiles.size} file(s)`,
    );
  }

  return {
    cratesScanned: srcDirs.length,
    filesUpdated: [...updatedFiles].sort(),
    declarationsAdded,
  };
}
