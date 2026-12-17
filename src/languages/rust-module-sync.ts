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
import { RUST_MOD_DECL_RE, RUST_USE_STMT_RE, scanRustTopLevelStatements } from './rust-syntax.js';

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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasModuleDeclaration(source: string, ident: string): boolean {
  const bare = ident.startsWith('r#') ? ident.slice(2) : ident;
  const aliasRe = new RegExp(`\\bas\\s+(?:r#)?${escapeRegExp(bare)}\\s*(?:[,}]|$)`);
  for (const stmt of scanRustTopLevelStatements(source)) {
    const mod = RUST_MOD_DECL_RE.exec(stmt);
    if (mod && (mod[1]!.startsWith('r#') ? mod[1]!.slice(2) : mod[1]) === bare) return true;
    const use = RUST_USE_STMT_RE.exec(stmt);
    if (use && aliasRe.test(use[2]!)) return true;
  }
  return false;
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
    const resolvedRsFiles = onlyFilesSet ? rsFiles.map(file => resolve(file)) : [];
    for (const filePath of rsFiles) {
      if (onlyFilesSet && !onlyFilesSet.has(resolve(filePath))) continue;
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
