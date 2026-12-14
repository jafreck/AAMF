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

const RUST_QUOTED_STRING_PATTERN = String.raw`"(?:\\[\s\S]|[^"\\])*"`;
const RUST_CHAR_LITERAL_PATTERN =
  String.raw`'(?:\\(?:['"\\nrt0]|x[0-9A-Fa-f]{2}|u\{[0-9A-Fa-f_]+\})|[^'\\\n])'`;

function rustRawStringPattern(hashesGroup: string): string {
  return String.raw`(?<![A-Za-z0-9_])[bc]?r(?=#*")(?<${hashesGroup}>#*)"[\s\S]*?"\k<${hashesGroup}>`;
}

function rustStringValuePattern(
  stdGroup: string,
  rawHashesGroup: string,
  rawGroup: string,
): string {
  return String.raw`(?:"(?<${stdGroup}>(?:\\[\s\S]|[^"\\])*)"|r(?=#*")(?<${rawHashesGroup}>#*)"(?<${rawGroup}>[\s\S]*?)"\k<${rawHashesGroup}>)`;
}

const RUST_LITERAL_RE = new RegExp(
  `${rustRawStringPattern('litHashes')}|${RUST_QUOTED_STRING_PATTERN}|${RUST_CHAR_LITERAL_PATTERN}`,
  'gu',
);

const RUST_COMMENT_OR_LITERAL_RE = new RegExp(
  String.raw`\/\/[^\n]*|\/\*|${rustRawStringPattern('comHashes')}|${RUST_QUOTED_STRING_PATTERN}|${RUST_CHAR_LITERAL_PATTERN}`,
  'gu',
);

const RUST_BLOCK_COMMENT_DELIM_RE = /\/\*|\*\//g;

function rustAttrAtom(hashesGroup: string): string {
  return String.raw`(?:${rustRawStringPattern(hashesGroup)}|${RUST_QUOTED_STRING_PATTERN}|${RUST_CHAR_LITERAL_PATTERN}|[^\]"])`;
}

const RUST_EXPLICIT_REF_RE = new RegExp(
  [
    // Skip standalone string/char literals so embedded code never false-positives
    rustRawStringPattern('skipHashes'),
    RUST_QUOTED_STRING_PATTERN,
    RUST_CHAR_LITERAL_PATTERN,
    // Outer attribute with `path = "..."` / `path = r#"..."#` (including `cfg_attr(..., path = "...")`)
    String.raw`#\[${rustAttrAtom('attrPreHashes')}*?\bpath\s*=\s*${rustStringValuePattern('attrPath', 'attrHashes', 'attrRawPath')}${rustAttrAtom('attrPostHashes')}*\]`,
    // `include!("...")` / `include!["..."]` / `include!{"..."}`
    String.raw`\binclude\s*!\s*[(\[{]\s*${rustStringValuePattern('incPath', 'incHashes', 'incRawPath')}`,
    // Inline `mod <ident> {`
    String.raw`\bmod\s+(?:r#)?(?<inlineMod>[A-Za-z_][A-Za-z0-9_]*)\s*\{`,
    // External `mod <ident>;`
    String.raw`\bmod\s+(?:r#)?(?<externMod>[A-Za-z_][A-Za-z0-9_]*)\s*;`,
    // Braces for tracking inline `mod` nesting
    String.raw`(?<brace>[{}])`,
  ].join('|'),
  'gu',
);

/**
 * Strip Rust line (`//`) and arbitrarily nested block (`/* ... *\/`) comments
 * while leaving string and char literals untouched.
 */
function stripRustComments(source: string): string {
  if (!source.includes('//') && !source.includes('/*')) return source;
  const parts: string[] = [];
  let cursor = 0;
  RUST_COMMENT_OR_LITERAL_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = RUST_COMMENT_OR_LITERAL_RE.exec(source)) !== null) {
    const token = match[0];
    if (token.startsWith('//')) {
      parts.push(source.slice(cursor, match.index));
      cursor = match.index + token.length;
    } else if (token === '/*') {
      parts.push(source.slice(cursor, match.index), ' ');
      RUST_BLOCK_COMMENT_DELIM_RE.lastIndex = match.index + 2;
      let depth = 1;
      let delim: RegExpExecArray | null;
      while (depth > 0 && (delim = RUST_BLOCK_COMMENT_DELIM_RE.exec(source)) !== null) {
        depth += delim[0] === '/*' ? 1 : -1;
      }
      cursor = depth === 0 ? RUST_BLOCK_COMMENT_DELIM_RE.lastIndex : source.length;
      RUST_COMMENT_OR_LITERAL_RE.lastIndex = cursor;
    }
  }
  parts.push(source.slice(cursor));
  return parts.join('');
}

/**
 * Strip Rust comments and string/char literals so `mod <ident>` checks
 * do not match commented-out or stringified declarations.
 */
function stripRustCommentsAndStrings(source: string): string {
  return stripRustComments(source).replace(RUST_LITERAL_RE, '""');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function unescapeRustString(raw: string): string {
  return raw.replace(/\\(.)/g, (_, ch: string) =>
    ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch,
  );
}

/**
 * Extract absolute paths of `.rs` files explicitly wired by `filePath` via
 * `#[path = "..."]` / `#[cfg_attr(..., path = "...")]` attributes or
 * `include!("...")` macros, ignoring occurrences inside comments or strings.
 */
function extractRustExplicitFileRefs(filePath: string, source: string): string[] {
  const refs: string[] = [];
  const fileDir = dirname(filePath);
  const fileName = basename(filePath);
  const isModRsLike = fileName === 'lib.rs' || fileName === 'main.rs' || fileName === 'mod.rs';
  const fileStem = fileName.slice(0, -'.rs'.length);
  const cleaned = stripRustComments(source);

  let braceDepth = 0;
  const inlineModStack: Array<{ readonly depth: number; readonly dirSegment: string }> = [];
  let pendingPathAttr: string | undefined;

  const currentModBaseDir = (): string => {
    if (inlineModStack.length === 0) return fileDir;
    const segments = inlineModStack.map((entry) => entry.dirSegment);
    return isModRsLike ? resolve(fileDir, ...segments) : resolve(fileDir, fileStem, ...segments);
  };

  for (const match of cleaned.matchAll(RUST_EXPLICIT_REF_RE)) {
    const groups = match.groups;
    if (!groups) continue;

    if (groups['attrPath'] !== undefined || groups['attrRawPath'] !== undefined) {
      const attrPath = groups['attrRawPath'] ?? unescapeRustString(groups['attrPath']!);
      pendingPathAttr = attrPath;
      if (attrPath.endsWith('.rs')) {
        refs.push(resolve(currentModBaseDir(), attrPath));
      }
      continue;
    }

    if (groups['incPath'] !== undefined || groups['incRawPath'] !== undefined) {
      const incPath = groups['incRawPath'] ?? unescapeRustString(groups['incPath']!);
      refs.push(resolve(fileDir, incPath));
      continue;
    }

    if (groups['inlineMod'] !== undefined) {
      braceDepth++;
      inlineModStack.push({
        depth: braceDepth,
        dirSegment: pendingPathAttr ?? groups['inlineMod'],
      });
      pendingPathAttr = undefined;
      continue;
    }

    if (groups['externMod'] !== undefined) {
      if (pendingPathAttr !== undefined) {
        if (!pendingPathAttr.endsWith('.rs')) {
          refs.push(resolve(currentModBaseDir(), pendingPathAttr));
        }
      } else if (inlineModStack.length > 0) {
        const base = currentModBaseDir();
        refs.push(resolve(base, `${groups['externMod']}.rs`));
        refs.push(resolve(base, groups['externMod'], 'mod.rs'));
      }
      pendingPathAttr = undefined;
      continue;
    }

    if (groups['brace'] === '{') {
      braceDepth++;
      pendingPathAttr = undefined;
    } else if (groups['brace'] === '}') {
      if (inlineModStack.length > 0 && inlineModStack[inlineModStack.length - 1]!.depth === braceDepth) {
        inlineModStack.pop();
      }
      if (braceDepth > 0) braceDepth--;
      pendingPathAttr = undefined;
    }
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
    if (!source.includes('path') && !source.includes('include') && !source.includes('mod')) continue;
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
