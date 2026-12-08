/**
 * Language-specific, deterministic, fail-closed unwitnessed `[stubs]` contract
 * preservation prover.
 *
 * For Rust workspaces, proves that semantic production changes between
 * `originTreeOid` and `candidateTreeOid` are provably disjoint from a stub's
 * transitive compile-input closure (module hierarchy, imported types/macros,
 * workspace crate path dependencies, ancestor barrel modules, and associated-type
 * impls). Every ambiguity, unresolved path/macro, manifest/build-script change,
 * proc-macro edit, or unsupported language fails closed.
 *
 * @module languages/stub-contract
 */

import { isProtectedManifestFilename } from './metadata.js';
import {
  normalizeRustProductionTokens,
  tokenizeRust,
  type RustToken,
} from './production-diff.js';
import type { LanguagePackOverrides } from './types.js';

export interface LanguageStubTreeReader {
  getTreeEntries(treeOid: string): Promise<ReadonlyMap<string, { mode: string; sha: string }>>;
  readBlobUtf8(blobSha: string): Promise<string | undefined>;
}

export interface LanguageUnwitnessedStubCheckOptions {
  targetLanguage: string;
  stubTargetFiles: readonly string[];
  stubFacadeFiles?: readonly string[];
  originTreeOid: string;
  candidateTreeOid: string;
  semanticProductionChanged: readonly string[];
  treeReader: LanguageStubTreeReader;
  customPacks?: LanguagePackOverrides;
}

export interface LanguageUnwitnessedStubCheckResult {
  preserved: boolean;
  reason?: string;
}

const MAX_CLOSURE_FILES = 256;
const MAX_RESOLUTION_STEPS = 4096;

const STD_CRATES = new Set(['std', 'core', 'alloc', 'proc_macro', 'test']);

const BUILTIN_RUST_MACROS = new Set([
  'unimplemented', 'todo', 'unreachable', 'panic', 'format', 'format_args',
  'vec', 'println', 'eprintln', 'print', 'eprint', 'dbg',
  'assert', 'assert_eq', 'assert_ne', 'debug_assert', 'debug_assert_eq', 'debug_assert_ne',
  'cfg', 'matches', 'write', 'writeln', 'compile_error',
  'env', 'option_env', 'concat', 'stringify', 'line', 'column', 'file', 'module_path',
]);

const INCLUDE_MACROS = new Set(['include', 'include_str', 'include_bytes']);

const FORBIDDEN_GLOBAL_ATTRS = new Set([
  'macro_export',
  'proc_macro',
  'proc_macro_derive',
  'proc_macro_attribute',
  'macro_use',
]);

const RUST_KEYWORDS_AND_PRIMITIVES = new Set([
  'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else',
  'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop',
  'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self',
  'static', 'struct', 'super', 'trait', 'true', 'type', 'union', 'unsafe',
  'use', 'where', 'while', 'macro_rules', 'raw', 'default', 'auto', 'try',
  'bool', 'char', 'str', 'i8', 'i16', 'i32', 'i64', 'i128', 'isize',
  'u8', 'u16', 'u32', 'u64', 'u128', 'usize', 'f32', 'f64',
]);

function normalizeRepoPath(p: string): string {
  const parts = p.replaceAll('\\', '/').split('/').filter(seg => seg.length > 0 && seg !== '.');
  return parts.join('/');
}

function posixDirname(p: string): string {
  const idx = p.lastIndexOf('/');
  return idx < 0 ? '' : p.slice(0, idx);
}

function posixBasename(p: string): string {
  const idx = p.lastIndexOf('/');
  return idx < 0 ? p : p.slice(idx + 1);
}

function resolveRelativePath(baseDir: string, rel: string): string | undefined {
  const raw = (baseDir ? `${baseDir}/${rel}` : rel).replaceAll('\\', '/');
  const stack: string[] = [];
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return undefined;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

function isPlainIdent(tok: RustToken | undefined): tok is RustToken {
  return tok !== undefined && tok.kind === 'ident' && !tok.value.startsWith("'");
}

function stripRawIdent(name: string): string {
  return name.startsWith('r#') ? name.slice(2) : name;
}

function isSymlinkMode(mode: string): boolean {
  return mode === '120000';
}

// ── Cargo.toml parsing ───────────────────────────────────────────────────────

interface ParsedCargoDep {
  path?: string;
  package?: string;
  workspace?: boolean;
}

interface ParsedCargoManifest {
  hasPackage: boolean;
  packageName?: string;
  libName?: string;
  libPath?: string;
  isProcMacro: boolean;
  isWorkspace: boolean;
  dependencies: Map<string, ParsedCargoDep>;
  buildDependencies: Map<string, ParsedCargoDep>;
  workspaceDependencies: Map<string, ParsedCargoDep>;
}

interface CrateInfo {
  dir: string;
  packageName: string;
  libName: string;
  libPath: string;
  mainPath: string;
  isProcMacro: boolean;
  pathDeps: Map<string, CrateInfo>;
  externalDeps: Set<string>;
  buildPathDepDirs: Set<string>;
}

function stripTomlComments(source: string): string {
  let out = '';
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    if (source.startsWith('"""', i) || source.startsWith("'''", i)) {
      const delim = source.slice(i, i + 3);
      out += delim;
      i += 3;
      while (i < len) {
        if (delim === '"""' && source[i] === '\\') {
          out += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (source.startsWith(delim, i)) {
          out += delim;
          i += 3;
          break;
        }
        out += source[i]!;
        i++;
      }
      continue;
    }
    if (ch === '"') {
      out += ch;
      i++;
      while (i < len) {
        if (source[i] === '\\') {
          out += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += source[i]!;
        if (source[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "'") {
      out += ch;
      i++;
      while (i < len) {
        out += source[i]!;
        if (source[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '#') {
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function parseTomlStringValue(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return undefined;
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return typeof parsed === 'string' ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function splitTomlDottedKey(rawKey: string): string[] | undefined {
  const parts: string[] = [];
  let i = 0;
  const len = rawKey.length;
  while (i < len) {
    while (i < len && /\s/.test(rawKey[i]!)) i++;
    if (i >= len) break;
    if (rawKey[i] === '"' || rawKey[i] === "'") {
      const quote = rawKey[i]!;
      const start = i;
      i++;
      while (i < len && rawKey[i] !== quote) {
        if (quote === '"' && rawKey[i] === '\\') i += 2;
        else i++;
      }
      if (i >= len) return undefined;
      i++;
      const str = parseTomlStringValue(rawKey.slice(start, i));
      if (str === undefined) return undefined;
      parts.push(str);
    } else {
      const start = i;
      while (i < len && rawKey[i] !== '.' && !/\s/.test(rawKey[i]!)) i++;
      const bare = rawKey.slice(start, i).trim();
      if (!bare) return undefined;
      parts.push(bare);
    }
    while (i < len && /\s/.test(rawKey[i]!)) i++;
    if (i < len) {
      if (rawKey[i] !== '.') return undefined;
      i++;
    }
  }
  return parts.length > 0 ? parts : undefined;
}

function splitTopLevelCommas(body: string): string[] {
  const items: string[] = [];
  let start = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (inDouble) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth--;
    else if (ch === ',' && braceDepth === 0 && bracketDepth === 0) {
      const slice = body.slice(start, i).trim();
      if (slice) items.push(slice);
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function findTopLevelEquals(stmt: string): number {
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < stmt.length; i++) {
    const ch = stmt[i]!;
    if (inDouble) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '=') return i;
  }
  return -1;
}

function parseCargoDepValue(rawValue: string): ParsedCargoDep {
  const trimmed = rawValue.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return {};
  }
  const dep: ParsedCargoDep = {};
  for (const entry of splitTopLevelCommas(trimmed.slice(1, -1))) {
    const eq = findTopLevelEquals(entry);
    if (eq < 0) continue;
    const keyParts = splitTomlDottedKey(entry.slice(0, eq).trim());
    if (!keyParts || keyParts.length !== 1) continue;
    const key = keyParts[0]!;
    const val = entry.slice(eq + 1).trim();
    if (key === 'path') {
      const s = parseTomlStringValue(val);
      if (s !== undefined) dep.path = s;
    } else if (key === 'package') {
      const s = parseTomlStringValue(val);
      if (s !== undefined) dep.package = s;
    } else if (key === 'workspace') {
      dep.workspace = val === 'true';
    }
  }
  return dep;
}

function collectTomlStatements(cleaned: string): string[] {
  const statements: string[] = [];
  let current = '';
  let braceDepth = 0;
  let bracketDepth = 0;
  let inDouble = false;
  let inSingle = false;
  let inTripleDouble = false;
  let inTripleSingle = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    if (inTripleDouble) {
      if (ch === '\\') { current += cleaned.slice(i, i + 2); i++; continue; }
      if (cleaned.startsWith('"""', i)) { current += '"""'; i += 2; inTripleDouble = false; continue; }
      current += ch;
      continue;
    }
    if (inTripleSingle) {
      if (cleaned.startsWith("'''", i)) { current += "'''"; i += 2; inTripleSingle = false; continue; }
      current += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { current += cleaned.slice(i, i + 2); i++; continue; }
      if (ch === '"') inDouble = false;
      current += ch;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      current += ch;
      continue;
    }
    if (cleaned.startsWith('"""', i)) { current += '"""'; i += 2; inTripleDouble = true; continue; }
    if (cleaned.startsWith("'''", i)) { current += "'''"; i += 2; inTripleSingle = true; continue; }
    if (ch === '"') { inDouble = true; current += ch; continue; }
    if (ch === "'") { inSingle = true; current += ch; continue; }
    if (ch === '{') { braceDepth++; current += ch; continue; }
    if (ch === '}') { braceDepth = Math.max(0, braceDepth - 1); current += ch; continue; }
    if (ch === '[') { bracketDepth++; current += ch; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); current += ch; continue; }
    if (ch === '\n' && braceDepth === 0 && bracketDepth === 0) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

function mergeCargoDepField(map: Map<string, ParsedCargoDep>, depKey: string, field: string, rawVal: string): void {
  const existing = map.get(depKey) ?? {};
  if (field === 'path') {
    const s = parseTomlStringValue(rawVal);
    if (s !== undefined) existing.path = s;
  } else if (field === 'package') {
    const s = parseTomlStringValue(rawVal);
    if (s !== undefined) existing.package = s;
  } else if (field === 'workspace') {
    existing.workspace = rawVal.trim() === 'true';
  }
  map.set(depKey, existing);
}

function parseCargoToml(source: string): ParsedCargoManifest | undefined {
  const cleaned = stripTomlComments(source);
  const statements = collectTomlStatements(cleaned);

  const manifest: ParsedCargoManifest = {
    hasPackage: false,
    isProcMacro: false,
    isWorkspace: false,
    dependencies: new Map(),
    buildDependencies: new Map(),
    workspaceDependencies: new Map(),
  };

  let section: string[] = [];

  for (const stmt of statements) {
    if (stmt.startsWith('[[')) {
      if (!stmt.endsWith(']]')) return undefined;
      const parsed = splitTomlDottedKey(stmt.slice(2, -2).trim());
      if (!parsed) return undefined;
      section = parsed;
      continue;
    }
    if (stmt.startsWith('[')) {
      if (!stmt.endsWith(']')) return undefined;
      const parsed = splitTomlDottedKey(stmt.slice(1, -1).trim());
      if (!parsed) return undefined;
      section = parsed;
      if (section[0] === 'package' && section.length === 1) manifest.hasPackage = true;
      if (section[0] === 'workspace') manifest.isWorkspace = true;
      continue;
    }

    const eq = findTopLevelEquals(stmt);
    if (eq < 0) continue;
    const keyParts = splitTomlDottedKey(stmt.slice(0, eq).trim());
    if (!keyParts) return undefined;
    const rawVal = stmt.slice(eq + 1).trim();

    if (section.length === 1 && section[0] === 'package' && keyParts.length === 1 && keyParts[0] === 'name') {
      manifest.packageName = parseTomlStringValue(rawVal);
      continue;
    }
    if (section.length === 1 && section[0] === 'lib' && keyParts.length === 1) {
      const k = keyParts[0]!;
      if (k === 'name') manifest.libName = parseTomlStringValue(rawVal);
      else if (k === 'path') manifest.libPath = parseTomlStringValue(rawVal);
      else if (k === 'proc-macro' || k === 'proc_macro') {
        if (rawVal === 'true') manifest.isProcMacro = true;
      }
      continue;
    }

    // [dependencies], [build-dependencies], [workspace.dependencies], [target.<cfg>.dependencies], [target.<cfg>.build-dependencies]
    const classifyDepTable = (sec: string[]): { map: Map<string, ParsedCargoDep>; subDepKey?: string } | undefined => {
      if (sec[0] === 'dependencies') {
        return { map: manifest.dependencies, subDepKey: sec.length === 2 ? sec[1] : undefined };
      }
      if (sec[0] === 'build-dependencies') {
        return { map: manifest.buildDependencies, subDepKey: sec.length === 2 ? sec[1] : undefined };
      }
      if (sec[0] === 'workspace' && sec[1] === 'dependencies') {
        return { map: manifest.workspaceDependencies, subDepKey: sec.length === 3 ? sec[2] : undefined };
      }
      if (sec[0] === 'target' && sec.length >= 3) {
        if (sec[2] === 'dependencies') {
          return { map: manifest.dependencies, subDepKey: sec.length === 4 ? sec[3] : undefined };
        }
        if (sec[2] === 'build-dependencies') {
          return { map: manifest.buildDependencies, subDepKey: sec.length === 4 ? sec[3] : undefined };
        }
      }
      return undefined;
    };

    const depTarget = classifyDepTable(section);
    if (!depTarget) continue;

    if (depTarget.subDepKey) {
      if (keyParts.length === 1) {
        mergeCargoDepField(depTarget.map, depTarget.subDepKey, keyParts[0]!, rawVal);
      }
    } else if (keyParts.length === 1) {
      const depKey = keyParts[0]!;
      const existing = depTarget.map.get(depKey) ?? {};
      const parsed = parseCargoDepValue(rawVal);
      depTarget.map.set(depKey, {
        path: parsed.path ?? existing.path,
        package: parsed.package ?? existing.package,
        workspace: parsed.workspace ?? existing.workspace,
      });
    } else if (keyParts.length === 2) {
      mergeCargoDepField(depTarget.map, keyParts[0]!, keyParts[1]!, rawVal);
    }
  }

  return manifest;
}

async function discoverCargoCrates(
  originEntries: ReadonlyMap<string, { mode: string; sha: string }>,
  treeReader: LanguageStubTreeReader,
): Promise<{ cratesByDir: Map<string, CrateInfo> } | undefined> {
  const manifestsByDir = new Map<string, ParsedCargoManifest>();

  for (const [rawPath, entry] of originEntries) {
    const path = normalizeRepoPath(rawPath);
    if (posixBasename(path) !== 'Cargo.toml') continue;
    if (isSymlinkMode(entry.mode)) return undefined;
    const text = await treeReader.readBlobUtf8(entry.sha);
    if (text === undefined) return undefined;
    const parsed = parseCargoToml(text);
    if (!parsed) return undefined;
    manifestsByDir.set(posixDirname(path), parsed);
  }

  const cratesByDir = new Map<string, CrateInfo>();

  for (const [dir, manifest] of manifestsByDir) {
    if (!manifest.hasPackage) continue;
    if (!manifest.packageName) return undefined;
    const libName = (manifest.libName ?? manifest.packageName).replaceAll('-', '_');
    const libPath = resolveRelativePath(dir, manifest.libPath ?? 'src/lib.rs');
    const mainPath = resolveRelativePath(dir, 'src/main.rs');
    if (libPath === undefined || mainPath === undefined) return undefined;
    cratesByDir.set(dir, {
      dir,
      packageName: manifest.packageName,
      libName,
      libPath,
      mainPath,
      isProcMacro: manifest.isProcMacro,
      pathDeps: new Map(),
      externalDeps: new Set(),
      buildPathDepDirs: new Set(),
    });
  }

  // Find nearest enclosing workspace manifest for workspace-inherited deps.
  const findWorkspaceManifest = (crateDir: string): { dir: string; manifest: ParsedCargoManifest } | undefined => {
    let cur = crateDir;
    while (true) {
      const m = manifestsByDir.get(cur);
      if (m?.isWorkspace) return { dir: cur, manifest: m };
      if (!cur) return undefined;
      cur = posixDirname(cur);
    }
  };

  for (const [dir, crate] of cratesByDir) {
    const manifest = manifestsByDir.get(dir)!;
    const ws = findWorkspaceManifest(dir);

    for (const [depKey, rawSpec] of manifest.dependencies) {
      let depPath = rawSpec.path;
      let depPathBaseDir = dir;
      let depPackage = rawSpec.package;

      if (rawSpec.workspace) {
        if (!ws) return undefined;
        const wsSpec = ws.manifest.workspaceDependencies.get(depKey);
        if (wsSpec) {
          if (depPath === undefined && wsSpec.path !== undefined) {
            depPath = wsSpec.path;
            depPathBaseDir = ws.dir;
          }
          if (depPackage === undefined && wsSpec.package !== undefined) {
            depPackage = wsSpec.package;
          }
        }
      }

      if (depPath !== undefined) {
        const targetDir = resolveRelativePath(depPathBaseDir, depPath);
        if (targetDir === undefined) return undefined;
        const targetCrate = cratesByDir.get(targetDir);
        if (!targetCrate) return undefined;

        const isRenamed = depPackage !== undefined && depKey !== depPackage;
        const importName = !isRenamed && depKey.replaceAll('-', '_') === targetCrate.packageName.replaceAll('-', '_')
          ? targetCrate.libName
          : depKey.replaceAll('-', '_');
        crate.pathDeps.set(importName, targetCrate);
      } else {
        crate.externalDeps.add(depKey.replaceAll('-', '_'));
      }
    }

    for (const [depKey, rawSpec] of manifest.buildDependencies) {
      let depPath = rawSpec.path;
      let depPathBaseDir = dir;
      if (rawSpec.workspace && ws) {
        const wsSpec = ws.manifest.workspaceDependencies.get(depKey);
        if (depPath === undefined && wsSpec?.path !== undefined) {
          depPath = wsSpec.path;
          depPathBaseDir = ws.dir;
        }
      }
      if (depPath !== undefined) {
        const targetDir = resolveRelativePath(depPathBaseDir, depPath);
        if (targetDir !== undefined) {
          crate.buildPathDepDirs.add(targetDir);
        }
      }
    }
  }

  // Support single-crate repos without Cargo.toml if src/lib.rs or src/main.rs exists at root.
  if (cratesByDir.size === 0 && (originEntries.has('src/lib.rs') || originEntries.has('src/main.rs'))) {
    cratesByDir.set('', {
      dir: '',
      packageName: 'root',
      libName: 'root',
      libPath: 'src/lib.rs',
      mainPath: 'src/main.rs',
      isProcMacro: false,
      pathDeps: new Map(),
      externalDeps: new Set(),
      buildPathDepDirs: new Set(),
    });
  }

  return { cratesByDir };
}

function findOwningCrate(filePath: string, cratesByDir: ReadonlyMap<string, CrateInfo>): CrateInfo | undefined {
  let cur = posixDirname(filePath);
  while (true) {
    const found = cratesByDir.get(cur);
    if (found) return found;
    if (!cur) return undefined;
    cur = posixDirname(cur);
  }
}

// ── Token-stream utilities ───────────────────────────────────────────────────

function findMatchingDelim(
  tokens: readonly RustToken[],
  openIdx: number,
  end: number,
  open: string,
  close: string,
): number {
  let depth = 0;
  for (let i = openIdx; i < end; i++) {
    const tok = tokens[i]!;
    if (tok.kind === 'punct') {
      if (tok.value === open) depth++;
      else if (tok.value === close) {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

/**
 * Scan tokens for forbidden global-effect attributes:
 * `#[macro_export]`, `#[proc_macro]`, `#[proc_macro_derive]`,
 * `#[proc_macro_attribute]`, `#[macro_use]`, `#![macro_use]`, `#[path = ...]`,
 * or any of them nested inside `#[cfg_attr(...)]`.
 *
 * Returns a failure reason string if found (or on malformed attribute brackets),
 * or `undefined` if clean.
 */
function scanForbiddenAttributes(
  tokens: readonly RustToken[],
  options: { checkMacroExportAndProcMacro: boolean },
): string | undefined {
  const checkAttrBody = (bodyStart: number, bodyEnd: number): string | undefined => {
    let pos = bodyStart;
    if (tokens[pos]?.kind === 'punct' && tokens[pos]?.value === '::') pos++;
    const pathSegs: string[] = [];
    while (pos < bodyEnd && isPlainIdent(tokens[pos])) {
      pathSegs.push(stripRawIdent(tokens[pos]!.value));
      pos++;
      if (pos < bodyEnd && tokens[pos]?.kind === 'punct' && tokens[pos]?.value === '::') {
        pos++;
        continue;
      }
      break;
    }
    if (pathSegs.length === 0) return undefined;
    const lastSeg = pathSegs[pathSegs.length - 1]!;
    if (lastSeg === 'macro_use') return 'forbidden-macro-use';
    if (options.checkMacroExportAndProcMacro && FORBIDDEN_GLOBAL_ATTRS.has(lastSeg)) {
      return `forbidden-${lastSeg}`;
    }
    if (lastSeg === 'path' && pos < bodyEnd && tokens[pos]?.kind === 'punct' && tokens[pos]?.value === '=') {
      return 'forbidden-path-attr';
    }
    if (lastSeg === 'cfg_attr' && pos < bodyEnd && tokens[pos]?.kind === 'punct' && tokens[pos]?.value === '(') {
      const closeParen = findMatchingDelim(tokens, pos, bodyEnd, '(', ')');
      if (closeParen < 0) return 'malformed-cfg-attr';
      // Scan every top-level comma-separated item after the condition in cfg_attr(cond, attr1, ...).
      let depth = 0;
      let commaSeen = false;
      let itemStart = pos + 1;
      for (let t = pos + 1; t <= closeParen; t++) {
        const tok = tokens[t]!;
        if (tok.kind === 'punct') {
          if (tok.value === '(' || tok.value === '[' || tok.value === '{') depth++;
          else if (tok.value === ')' || tok.value === ']' || tok.value === '}') {
            if (t === closeParen) {
              if (commaSeen) {
                const nested = checkAttrBody(itemStart, t);
                if (nested) return nested;
              }
            } else {
              depth--;
            }
          } else if (tok.value === ',' && depth === 0) {
            if (commaSeen) {
              const nested = checkAttrBody(itemStart, t);
              if (nested) return nested;
            }
            commaSeen = true;
            itemStart = t + 1;
          }
        }
      }
    }
    return undefined;
  };

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.kind !== 'punct' || tokens[i]?.value !== '#') continue;
    let bracketIdx = -1;
    if (tokens[i + 1]?.kind === 'punct' && tokens[i + 1]?.value === '[') {
      bracketIdx = i + 1;
    } else if (
      tokens[i + 1]?.kind === 'punct' && tokens[i + 1]?.value === '!' &&
      tokens[i + 2]?.kind === 'punct' && tokens[i + 2]?.value === '['
    ) {
      bracketIdx = i + 2;
    }
    if (bracketIdx < 0) continue;
    const closeBracket = findMatchingDelim(tokens, bracketIdx, tokens.length, '[', ']');
    if (closeBracket < 0) return 'malformed-attribute';
    const violation = checkAttrBody(bracketIdx + 1, closeBracket);
    if (violation) return violation;
  }
  return undefined;
}

function hasIncludeMacroInvocation(tokens: readonly RustToken[]): boolean {
  for (let i = 0; i + 2 < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!isPlainIdent(tok)) continue;
    if (tokens[i + 1]?.kind !== 'punct' || tokens[i + 1]?.value !== '!') continue;
    const after = tokens[i + 2]!;
    if (after.kind !== 'punct' || (after.value !== '(' && after.value !== '[' && after.value !== '{')) continue;
    if (INCLUDE_MACROS.has(stripRawIdent(tok.value))) return true;
  }
  return false;
}

function hasAssociatedTypeProjection(tokens: readonly RustToken[], start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (tokens[i]?.kind !== 'punct' || tokens[i]?.value !== '<') continue;
    let angleDepth = 1;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let sawAsAtDepth1 = false;
    for (let j = i + 1; j < end; j++) {
      const tok = tokens[j]!;
      if (tok.kind === 'punct') {
        if (tok.value === '(') parenDepth++;
        else if (tok.value === ')') {
          if (parenDepth === 0) break;
          parenDepth--;
        } else if (tok.value === '[') bracketDepth++;
        else if (tok.value === ']') {
          if (bracketDepth === 0) break;
          bracketDepth--;
        } else if (tok.value === '{') braceDepth++;
        else if (tok.value === '}') {
          if (braceDepth === 0) break;
          braceDepth--;
        } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
          if (tok.value === ';') break;
          if (tok.value === '<') angleDepth++;
          else if (tok.value === '>') {
            angleDepth--;
            if (angleDepth === 0) {
              if (sawAsAtDepth1 && tokens[j + 1]?.kind === 'punct' && tokens[j + 1]?.value === '::') {
                return true;
              }
              break;
            }
          } else if (tok.value === '>>') {
            angleDepth -= 2;
            if (angleDepth <= 0) {
              if (angleDepth === 0 && sawAsAtDepth1 && tokens[j + 1]?.kind === 'punct' && tokens[j + 1]?.value === '::') {
                return true;
              }
              break;
            }
          }
        }
      } else if (
        angleDepth === 1 && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 &&
        tok.kind === 'ident' && tok.value === 'as'
      ) {
        sawAsAtDepth1 = true;
      }
    }
  }
  return false;
}

// ── Use-tree parsing ─────────────────────────────────────────────────────────

interface ParsedUseEntry {
  segments: string[];
  leadingColons: boolean;
  alias: string;
  isPub: boolean;
  isGlob: boolean;
}

function parseUseTree(
  tokens: readonly RustToken[],
  start: number,
  end: number,
  isPub: boolean,
): ParsedUseEntry[] | undefined {
  const results: ParsedUseEntry[] = [];

  const parseSubtree = (
    pos: number,
    limit: number,
    prefix: string[],
    leadingColons: boolean,
  ): number | undefined => {
    let cur = pos;
    let isLeading = leadingColons;
    if (cur < limit && tokens[cur]?.kind === 'punct' && tokens[cur]?.value === '::') {
      if (prefix.length === 0) isLeading = true;
      cur++;
    }
    const segs = [...prefix];

    while (cur < limit) {
      const tok = tokens[cur]!;
      if (tok.kind === 'punct' && tok.value === '*') {
        results.push({
          segments: segs,
          leadingColons: isLeading,
          alias: '*',
          isPub,
          isGlob: true,
        });
        return cur + 1;
      }
      if (tok.kind === 'punct' && tok.value === '{') {
        const closeBrace = findMatchingDelim(tokens, cur, limit, '{', '}');
        if (closeBrace < 0) return undefined;
        let inner = cur + 1;
        while (inner < closeBrace) {
          const next = parseSubtree(inner, closeBrace, segs, isLeading);
          if (next === undefined) return undefined;
          inner = next;
          if (inner < closeBrace) {
            if (tokens[inner]?.kind !== 'punct' || tokens[inner]?.value !== ',') return undefined;
            inner++;
          }
        }
        return closeBrace + 1;
      }
      if (tok.kind === 'punct' && tok.value === '$' && tokens[cur + 1]?.kind === 'ident' && tokens[cur + 1]?.value === 'crate') {
        cur += 2;
        if (cur < limit && tokens[cur]?.kind === 'punct' && tokens[cur]?.value === '::') {
          segs.push('crate');
          cur++;
          continue;
        }
        return undefined;
      }
      if (!isPlainIdent(tok)) return undefined;
      const ident = stripRawIdent(tok.value);
      cur++;

      if (cur < limit && tokens[cur]?.kind === 'punct' && tokens[cur]?.value === '::') {
        segs.push(ident);
        cur++;
        continue;
      }

      if (ident !== 'self') {
        segs.push(ident);
      }

      let alias = segs[segs.length - 1] ?? '';
      if (cur < limit && tokens[cur]?.kind === 'ident' && tokens[cur]?.value === 'as') {
        cur++;
        if (cur >= limit || !isPlainIdent(tokens[cur])) return undefined;
        alias = stripRawIdent(tokens[cur]!.value);
        cur++;
      }

      if (segs.length === 0) return undefined;
      results.push({
        segments: segs,
        leadingColons: isLeading,
        alias,
        isPub,
        isGlob: false,
      });
      return cur;
    }
    return undefined;
  };

  const finalPos = parseSubtree(start, end, [], false);
  if (finalPos === undefined || finalPos !== end) return undefined;
  return results;
}

// ── Top-level Rust module parser ─────────────────────────────────────────────

interface TopLevelElement {
  start: number;
  end: number;
  kind:
    | 'inner-doc'
    | 'inner-attr'
    | 'ext-mod'
    | 'inline-mod'
    | 'use'
    | 'macro-rules'
    | 'named-item'
    | 'impl'
    | 'other';
  name?: string;
  isPub: boolean;
  hasOuterAttrs: boolean;
  useEntries?: ParsedUseEntry[];
  hasGlobUse?: boolean;
}

interface ParsedRustModule {
  filePath: string;
  rawTokens: RustToken[];
  prodTokens: RustToken[];
  hasForbiddenAttr: boolean;
  hasIncludeMacro: boolean;
  elements: TopLevelElement[];
  extMods: Map<string, TopLevelElement>;
  macroRules: Map<string, TopLevelElement>;
  namedItems: Map<string, TopLevelElement[]>;
  pubUses: Map<string, ParsedUseEntry[]>;
  localUses: Map<string, ParsedUseEntry[]>;
  hasPubGlobUse: boolean;
  impls: TopLevelElement[];
  topLevelMacroCalls: TopLevelElement[];
  declaredNames: Set<string>;
}

function skipVisibility(
  tokens: readonly RustToken[],
  pos: number,
  end: number,
): { next: number; isPub: boolean } | undefined {
  if (pos >= end) return { next: pos, isPub: false };
  if (tokens[pos]?.kind === 'ident' && tokens[pos]?.value === 'pub') {
    let next = pos + 1;
    if (tokens[next]?.kind === 'punct' && tokens[next]?.value === '(') {
      const closeParen = findMatchingDelim(tokens, next, end, '(', ')');
      if (closeParen < 0) return undefined;
      next = closeParen + 1;
    }
    return { next, isPub: true };
  }
  return { next: pos, isPub: false };
}

function skipItemModifiers(
  tokens: readonly RustToken[],
  pos: number,
  end: number,
): { next: number; sawConst: boolean } | undefined {
  let cur = pos;
  let sawConst = false;
  while (cur < end) {
    const tok = tokens[cur]!;
    if (tok.kind !== 'ident') break;
    if (tok.value === 'default' || tok.value === 'unsafe' || tok.value === 'async' || tok.value === 'auto') {
      cur++;
      continue;
    }
    if (tok.value === 'const') {
      sawConst = true;
      cur++;
      continue;
    }
    if (tok.value === 'extern') {
      cur++;
      if (cur < end && tokens[cur]?.kind === 'literal') cur++;
      continue;
    }
    break;
  }
  return { next: cur, sawConst };
}

function scanToItemEnd(
  tokens: readonly RustToken[],
  start: number,
  end: number,
): { endPos: number; terminatedBy: 'semi' | 'brace' } | undefined {
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = start; i < end; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== 'punct') continue;
    if (tok.value === '(') parenDepth++;
    else if (tok.value === ')') {
      if (parenDepth === 0) return undefined;
      parenDepth--;
    } else if (tok.value === '[') bracketDepth++;
    else if (tok.value === ']') {
      if (bracketDepth === 0) return undefined;
      bracketDepth--;
    } else if (parenDepth === 0 && bracketDepth === 0) {
      if (tok.value === ';') {
        return { endPos: i + 1, terminatedBy: 'semi' };
      }
      if (tok.value === '{') {
        const closeBrace = findMatchingDelim(tokens, i, end, '{', '}');
        if (closeBrace < 0) return undefined;
        return { endPos: closeBrace + 1, terminatedBy: 'brace' };
      }
    }
  }
  return undefined;
}

function scanToSemiSkippingBlocks(tokens: readonly RustToken[], start: number, end: number): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = start; i < end; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== 'punct') continue;
    if (tok.value === '(') parenDepth++;
    else if (tok.value === ')') parenDepth--;
    else if (tok.value === '[') bracketDepth++;
    else if (tok.value === ']') bracketDepth--;
    else if (tok.value === '{') braceDepth++;
    else if (tok.value === '}') braceDepth--;
    else if (tok.value === ';' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      return i;
    }
  }
  return -1;
}

function parseTopLevelElements(tokens: readonly RustToken[]): TopLevelElement[] | undefined {
  const elements: TopLevelElement[] = [];
  let i = 0;
  const len = tokens.length;

  while (i < len) {
    // Inner doc comment
    if (tokens[i]?.kind === 'inner-doc') {
      elements.push({ start: i, end: i + 1, kind: 'inner-doc', isPub: false, hasOuterAttrs: false });
      i++;
      continue;
    }

    // Inner attribute `#![...]`
    if (
      tokens[i]?.kind === 'punct' && tokens[i]?.value === '#' &&
      tokens[i + 1]?.kind === 'punct' && tokens[i + 1]?.value === '!' &&
      tokens[i + 2]?.kind === 'punct' && tokens[i + 2]?.value === '['
    ) {
      const closeBracket = findMatchingDelim(tokens, i + 2, len, '[', ']');
      if (closeBracket < 0) return undefined;
      elements.push({ start: i, end: closeBracket + 1, kind: 'inner-attr', isPub: false, hasOuterAttrs: false });
      i = closeBracket + 1;
      continue;
    }

    const itemStart = i;
    let cur = i;
    let hasOuterAttrs = false;

    // Leading outer doc comments and outer attributes `#[...]`
    while (cur < len) {
      if (tokens[cur]?.kind === 'outer-doc') {
        cur++;
        continue;
      }
      if (
        tokens[cur]?.kind === 'punct' && tokens[cur]?.value === '#' &&
        tokens[cur + 1]?.kind === 'punct' && tokens[cur + 1]?.value === '['
      ) {
        const closeBracket = findMatchingDelim(tokens, cur + 1, len, '[', ']');
        if (closeBracket < 0) return undefined;
        hasOuterAttrs = true;
        cur = closeBracket + 1;
        continue;
      }
      break;
    }
    if (cur >= len) return undefined;

    const vis = skipVisibility(tokens, cur, len);
    if (!vis) return undefined;
    const mods = skipItemModifiers(tokens, vis.next, len);
    if (!mods) return undefined;
    const k = mods.next;
    if (k >= len) return undefined;

    const kwTok = tokens[k]!;
    const kw = isPlainIdent(kwTok) ? kwTok.value : undefined;

    // `macro_rules! name { ... }` / `(...);` / `[...];`
    if (kw === 'macro_rules' && tokens[k + 1]?.kind === 'punct' && tokens[k + 1]?.value === '!') {
      const nameTok = tokens[k + 2];
      const delimTok = tokens[k + 3];
      if (!isPlainIdent(nameTok) || delimTok?.kind !== 'punct') return undefined;
      const open = delimTok.value;
      const close = open === '{' ? '}' : open === '(' ? ')' : open === '[' ? ']' : undefined;
      if (!close) return undefined;
      const closeIdx = findMatchingDelim(tokens, k + 3, len, open, close);
      if (closeIdx < 0) return undefined;
      let endPos = closeIdx + 1;
      if (open !== '{') {
        if (tokens[endPos]?.kind !== 'punct' || tokens[endPos]?.value !== ';') return undefined;
        endPos++;
      }
      elements.push({
        start: itemStart,
        end: endPos,
        kind: 'macro-rules',
        name: stripRawIdent(nameTok.value),
        isPub: vis.isPub,
        hasOuterAttrs,
      });
      i = endPos;
      continue;
    }

    // `use <tree>;`
    if (kw === 'use' && !mods.sawConst) {
      const semi = scanToSemiSkippingBlocks(tokens, k + 1, len);
      if (semi < 0) return undefined;
      const entries = parseUseTree(tokens, k + 1, semi, vis.isPub);
      if (!entries) return undefined;
      elements.push({
        start: itemStart,
        end: semi + 1,
        kind: 'use',
        isPub: vis.isPub,
        hasOuterAttrs,
        useEntries: entries,
        hasGlobUse: entries.some(e => e.isGlob),
      });
      i = semi + 1;
      continue;
    }

    // `mod <name>;` or `mod <name> { ... }`
    if (kw === 'mod' && !mods.sawConst && isPlainIdent(tokens[k + 1])) {
      const modName = stripRawIdent(tokens[k + 1]!.value);
      const afterName = tokens[k + 2];
      if (afterName?.kind === 'punct' && afterName.value === ';') {
        elements.push({
          start: itemStart,
          end: k + 3,
          kind: 'ext-mod',
          name: modName,
          isPub: vis.isPub,
          hasOuterAttrs,
        });
        i = k + 3;
        continue;
      }
      if (afterName?.kind === 'punct' && afterName.value === '{') {
        const closeBrace = findMatchingDelim(tokens, k + 2, len, '{', '}');
        if (closeBrace < 0) return undefined;
        elements.push({
          start: itemStart,
          end: closeBrace + 1,
          kind: 'inline-mod',
          name: modName,
          isPub: vis.isPub,
          hasOuterAttrs,
        });
        i = closeBrace + 1;
        continue;
      }
      return undefined;
    }

    // `const <name>: ... = ...;` (when not `const fn`)
    if (mods.sawConst && kw !== 'fn') {
      const semi = scanToSemiSkippingBlocks(tokens, k, len);
      if (semi < 0) return undefined;
      const name = isPlainIdent(tokens[k]) && tokens[k]!.value !== '_' ? stripRawIdent(tokens[k]!.value) : undefined;
      elements.push({
        start: itemStart,
        end: semi + 1,
        kind: name ? 'named-item' : 'other',
        name,
        isPub: vis.isPub,
        hasOuterAttrs,
      });
      i = semi + 1;
      continue;
    }

    // `static [mut] <name>: ... = ...;` or `type <name>... = ...;`
    if (kw === 'static' || kw === 'type') {
      const semi = scanToSemiSkippingBlocks(tokens, k + 1, len);
      if (semi < 0) return undefined;
      let nameIdx = k + 1;
      if (kw === 'static' && tokens[nameIdx]?.kind === 'ident' && tokens[nameIdx]?.value === 'mut') {
        nameIdx++;
      }
      const name = isPlainIdent(tokens[nameIdx]) ? stripRawIdent(tokens[nameIdx]!.value) : undefined;
      elements.push({
        start: itemStart,
        end: semi + 1,
        kind: name ? 'named-item' : 'other',
        name,
        isPub: vis.isPub,
        hasOuterAttrs,
      });
      i = semi + 1;
      continue;
    }

    // `fn`, `struct`, `enum`, `trait`, `union`
    if (
      (kw === 'fn' || kw === 'struct' || kw === 'enum' || kw === 'trait' || kw === 'union') &&
      isPlainIdent(tokens[k + 1])
    ) {
      const itemName = stripRawIdent(tokens[k + 1]!.value);
      const term = scanToItemEnd(tokens, k + 1, len);
      if (!term) return undefined;
      elements.push({
        start: itemStart,
        end: term.endPos,
        kind: 'named-item',
        name: itemName,
        isPub: vis.isPub,
        hasOuterAttrs,
      });
      i = term.endPos;
      continue;
    }

    // `impl ... { ... }`
    if (kw === 'impl') {
      const term = scanToItemEnd(tokens, k + 1, len);
      if (!term) return undefined;
      elements.push({
        start: itemStart,
        end: term.endPos,
        kind: 'impl',
        isPub: false,
        hasOuterAttrs,
      });
      i = term.endPos;
      continue;
    }

    // `extern "C" { ... }` (where `extern "C"` was consumed by skipItemModifiers)
    if (tokens[k]?.kind === 'punct' && tokens[k]?.value === '{') {
      const closeBrace = findMatchingDelim(tokens, k, len, '{', '}');
      if (closeBrace < 0) return undefined;
      elements.push({
        start: itemStart,
        end: closeBrace + 1,
        kind: 'other',
        isPub: vis.isPub,
        hasOuterAttrs,
      });
      i = closeBrace + 1;
      continue;
    }

    // Top-level macro invocation (`foo!(...);`, `foo![...];`, `foo! { ... }`, `a::b! { ... }`) or `extern crate ...;`
    const term = scanToItemEnd(tokens, k, len);
    if (!term) return undefined;
    elements.push({
      start: itemStart,
      end: term.endPos,
      kind: 'other',
      isPub: vis.isPub,
      hasOuterAttrs,
    });
    i = term.endPos;
  }

  return elements;
}

function isTopLevelMacroCall(tokens: readonly RustToken[], elem: TopLevelElement): boolean {
  if (elem.kind !== 'other') return false;
  let cur = elem.start;
  while (cur < elem.end) {
    if (tokens[cur]?.kind === 'outer-doc') { cur++; continue; }
    if (tokens[cur]?.kind === 'punct' && tokens[cur]?.value === '#' && tokens[cur + 1]?.value === '[') {
      const close = findMatchingDelim(tokens, cur + 1, elem.end, '[', ']');
      if (close < 0) return false;
      cur = close + 1;
      continue;
    }
    break;
  }
  if (tokens[cur]?.kind === 'punct' && tokens[cur]?.value === '::') cur++;
  while (cur < elem.end && isPlainIdent(tokens[cur])) {
    cur++;
    if (tokens[cur]?.kind === 'punct' && tokens[cur]?.value === '::') {
      cur++;
      continue;
    }
    break;
  }
  return (
    tokens[cur]?.kind === 'punct' && tokens[cur]?.value === '!' &&
    tokens[cur + 1]?.kind === 'punct' &&
    (tokens[cur + 1]?.value === '{' || tokens[cur + 1]?.value === '(' || tokens[cur + 1]?.value === '[')
  );
}

function parseRustModule(filePath: string, source: string): ParsedRustModule | undefined {
  const rawTokens = tokenizeRust(source);
  if (!rawTokens) return undefined;
  const prodTokens = normalizeRustProductionTokens(rawTokens);
  if (!prodTokens) return undefined;
  const elements = parseTopLevelElements(prodTokens);
  if (!elements) return undefined;

  const hasForbiddenAttr = scanForbiddenAttributes(rawTokens, { checkMacroExportAndProcMacro: false }) !== undefined;
  const hasIncludeMacro = hasIncludeMacroInvocation(rawTokens);

  const extMods = new Map<string, TopLevelElement>();
  const macroRules = new Map<string, TopLevelElement>();
  const namedItems = new Map<string, TopLevelElement[]>();
  const pubUses = new Map<string, ParsedUseEntry[]>();
  const localUses = new Map<string, ParsedUseEntry[]>();
  let hasPubGlobUse = false;
  const impls: TopLevelElement[] = [];
  const topLevelMacroCalls: TopLevelElement[] = [];
  const declaredNames = new Set<string>();

  for (const elem of elements) {
    if (elem.kind === 'ext-mod' && elem.name) {
      extMods.set(elem.name, elem);
      declaredNames.add(elem.name);
    } else if (elem.kind === 'macro-rules' && elem.name) {
      macroRules.set(elem.name, elem);
      const list = namedItems.get(elem.name) ?? [];
      list.push(elem);
      namedItems.set(elem.name, list);
      declaredNames.add(elem.name);
    } else if ((elem.kind === 'named-item' || elem.kind === 'inline-mod') && elem.name) {
      const list = namedItems.get(elem.name) ?? [];
      list.push(elem);
      namedItems.set(elem.name, list);
      declaredNames.add(elem.name);
    } else if (elem.kind === 'use' && elem.useEntries) {
      if (elem.isPub && elem.hasGlobUse) hasPubGlobUse = true;
      for (const entry of elem.useEntries) {
        if (entry.isGlob) continue;
        if (entry.alias && entry.alias !== '_') {
          declaredNames.add(entry.alias);
          const localList = localUses.get(entry.alias) ?? [];
          localList.push(entry);
          localUses.set(entry.alias, localList);
          if (entry.isPub) {
            const pubList = pubUses.get(entry.alias) ?? [];
            pubList.push(entry);
            pubUses.set(entry.alias, pubList);
          }
        }
      }
    } else if (elem.kind === 'impl') {
      impls.push(elem);
    } else if (isTopLevelMacroCall(prodTokens, elem)) {
      topLevelMacroCalls.push(elem);
    }
  }

  return {
    filePath,
    rawTokens,
    prodTokens,
    hasForbiddenAttr,
    hasIncludeMacro,
    elements,
    extMods,
    macroRules,
    namedItems,
    pubUses,
    localUses,
    hasPubGlobUse,
    impls,
    topLevelMacroCalls,
    declaredNames,
  };
}

// ── Associated-type impl guard ───────────────────────────────────────────────

function extractAssocTypeImplSignatures(
  tokens: readonly RustToken[],
  referencedIdents: ReadonlySet<string>,
): string[] {
  const sigs: string[] = [];
  const len = tokens.length;

  for (let i = 0; i < len; i++) {
    if (tokens[i]?.kind !== 'ident' || tokens[i]?.value !== 'impl') continue;
    // Scan impl header to `{`
    let angleDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceIdx = -1;
    let sawFor = false;
    let mentionsReferenced = false;

    for (let j = i + 1; j < len; j++) {
      const tok = tokens[j]!;
      if (tok.kind === 'punct') {
        if (tok.value === ';') break;
        if (tok.value === '<') angleDepth++;
        else if (tok.value === '>') angleDepth = Math.max(0, angleDepth - 1);
        else if (tok.value === '>>') angleDepth = Math.max(0, angleDepth - 2);
        else if (tok.value === '(') parenDepth++;
        else if (tok.value === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (tok.value === '[') bracketDepth++;
        else if (tok.value === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (tok.value === '{' && angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
          braceIdx = j;
          break;
        }
      } else if (isPlainIdent(tok)) {
        const name = stripRawIdent(tok.value);
        if (name === 'for' && angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
          sawFor = true;
        }
        if (referencedIdents.has(name)) {
          mentionsReferenced = true;
        }
      }
    }

    if (braceIdx < 0 || !sawFor || !mentionsReferenced) continue;
    const closeBrace = findMatchingDelim(tokens, braceIdx, len, '{', '}');
    if (closeBrace < 0) {
      sigs.push('__malformed_impl__');
      continue;
    }

    // Scan top-level members inside impl { ... } for associated `type <Name>... = ...;`
    const headerSig = tokens.slice(i, braceIdx).map(t => `${t.kind}:${t.value}`).join(' ');
    let depth = 0;
    for (let m = braceIdx + 1; m < closeBrace; m++) {
      const tok = tokens[m]!;
      if (tok.kind === 'punct') {
        if (tok.value === '{' || tok.value === '(' || tok.value === '[') depth++;
        else if (tok.value === '}' || tok.value === ')' || tok.value === ']') depth = Math.max(0, depth - 1);
        continue;
      }
      if (depth === 0 && tok.kind === 'ident' && tok.value === 'type' && isPlainIdent(tokens[m + 1])) {
        const semi = scanToSemiSkippingBlocks(tokens, m + 1, closeBrace);
        const memberEnd = semi >= 0 ? semi + 1 : closeBrace;
        const memberSig = tokens.slice(m, memberEnd).map(t => `${t.kind}:${t.value}`).join(' ');
        sigs.push(`${headerSig} => ${memberSig}`);
      }
    }
  }

  return sigs.sort();
}

// ── Barrel diff verification ─────────────────────────────────────────────────

function tokensEqual(a: readonly RustToken[], aStart: number, aEnd: number, b: readonly RustToken[], bStart: number, bEnd: number): boolean {
  if (aEnd - aStart !== bEnd - bStart) return false;
  for (let i = 0; i < aEnd - aStart; i++) {
    const ta = a[aStart + i]!;
    const tb = b[bStart + i]!;
    if (ta.kind !== tb.kind || ta.value !== tb.value) return false;
  }
  return true;
}

function parsePlainAddedModDecl(
  tokens: readonly RustToken[],
  elem: TopLevelElement,
): string | undefined {
  if (elem.kind !== 'ext-mod' || !elem.name) return undefined;
  if (elem.hasOuterAttrs) return undefined;
  // Double-check no `#` tokens anywhere inside the added element (no attributes of any kind).
  for (let i = elem.start; i < elem.end; i++) {
    if (tokens[i]?.kind === 'punct' && tokens[i]?.value === '#') return undefined;
  }
  return elem.name;
}

function isStrictlyAdditiveBarrelChange(
  beforeMod: ParsedRustModule,
  afterMod: ParsedRustModule,
  requiredMods: ReadonlySet<string>,
  requiredSymbols: ReadonlySet<string>,
  referencedIdents: ReadonlySet<string>,
): boolean {
  if (afterMod.hasForbiddenAttr || afterMod.hasIncludeMacro) return false;

  const beforeElems = beforeMod.elements;
  const afterElems = afterMod.elements;

  let bi = 0;
  let ai = 0;
  const addedModNames = new Set<string>();

  while (ai < afterElems.length) {
    const afterEl = afterElems[ai]!;
    if (
      bi < beforeElems.length &&
      tokensEqual(
        beforeMod.prodTokens,
        beforeElems[bi]!.start,
        beforeElems[bi]!.end,
        afterMod.prodTokens,
        afterEl.start,
        afterEl.end,
      )
    ) {
      bi++;
      ai++;
      continue;
    }

    const addedMod = parsePlainAddedModDecl(afterMod.prodTokens, afterEl);
    if (!addedMod) return false;
    if (
      referencedIdents.has(addedMod) ||
      requiredMods.has(addedMod) ||
      requiredSymbols.has(addedMod) ||
      beforeMod.declaredNames.has(addedMod) ||
      addedModNames.has(addedMod)
    ) {
      return false;
    }
    addedModNames.add(addedMod);
    ai++;
  }

  return bi === beforeElems.length;
}

// ── Main Rust compile-input closure prover ───────────────────────────────────

interface BarrelRequirement {
  requiredMods: Set<string>;
  requiredSymbols: Set<string>;
}

function isBarrelFile(filePath: string, crate: CrateInfo): boolean {
  if (filePath === crate.libPath || filePath === crate.mainPath) return true;
  return posixBasename(filePath) === 'mod.rs';
}

function childSearchDirForModule(filePath: string, crate: CrateInfo): string {
  if (filePath === crate.libPath || filePath === crate.mainPath || posixBasename(filePath) === 'mod.rs') {
    return posixDirname(filePath);
  }
  return filePath.endsWith('.rs') ? filePath.slice(0, -3) : filePath;
}

function resolveChildModuleFile(
  parentFile: string,
  childSeg: string,
  crate: CrateInfo,
  originEntries: ReadonlyMap<string, { mode: string; sha: string }>,
): string | undefined {
  const baseDir = childSearchDirForModule(parentFile, crate);
  const fileCandidate = baseDir ? `${baseDir}/${childSeg}.rs` : `${childSeg}.rs`;
  const dirModCandidate = baseDir ? `${baseDir}/${childSeg}/mod.rs` : `${childSeg}/mod.rs`;
  const hasFile = originEntries.has(fileCandidate);
  const hasDirMod = originEntries.has(dirModCandidate);
  // Fail closed if ambiguous (both exist) or missing (neither exists).
  if (hasFile === hasDirMod) return undefined;
  return hasFile ? fileCandidate : dirModCandidate;
}

function findParentCandidates(
  filePath: string,
  crate: CrateInfo,
  originEntries: ReadonlyMap<string, { mode: string; sha: string }>,
): { parentCandidates: string[]; segmentName: string } | undefined {
  if (filePath === crate.libPath || filePath === crate.mainPath) {
    return { parentCandidates: [], segmentName: '' };
  }

  const base = posixBasename(filePath);
  const dir = posixDirname(filePath);
  let segmentName: string;
  let parentDir: string;

  if (base === 'mod.rs') {
    if (!dir) return undefined;
    segmentName = posixBasename(dir);
    parentDir = posixDirname(dir);
  } else if (base.endsWith('.rs')) {
    segmentName = base.slice(0, -3);
    parentDir = dir;
  } else {
    return undefined;
  }

  const libDir = posixDirname(crate.libPath);
  const mainDir = posixDirname(crate.mainPath);

  // Direct child of crate root directory (e.g. `crates/engine/src`)
  if (parentDir === libDir || parentDir === mainDir) {
    const roots: string[] = [];
    if (parentDir === libDir && originEntries.has(crate.libPath)) roots.push(crate.libPath);
    if (parentDir === mainDir && crate.mainPath !== crate.libPath && originEntries.has(crate.mainPath)) {
      roots.push(crate.mainPath);
    }
    return roots.length > 0 ? { parentCandidates: roots, segmentName } : undefined;
  }

  // Otherwise parent must be unambiguously either `<parentDir>/mod.rs` or `<parentDir>.rs`
  const modRs = parentDir ? `${parentDir}/mod.rs` : 'mod.rs';
  const flatRs = `${parentDir}.rs`;
  const hasModRs = originEntries.has(modRs);
  const hasFlatRs = parentDir.length > 0 && originEntries.has(flatRs);
  if (hasModRs === hasFlatRs) return undefined;
  return { parentCandidates: [hasModRs ? modRs : flatRs], segmentName };
}

export async function proveLanguageUnwitnessedStubPreserved(
  options: LanguageUnwitnessedStubCheckOptions,
): Promise<LanguageUnwitnessedStubCheckResult> {
  if (options.targetLanguage.trim().toLowerCase() !== 'rust') {
    return { preserved: false, reason: 'unsupported-language' };
  }

  const [rawOriginEntries, rawCandidateEntries] = await Promise.all([
    options.treeReader.getTreeEntries(options.originTreeOid),
    options.treeReader.getTreeEntries(options.candidateTreeOid),
  ]);

  const originEntries = new Map<string, { mode: string; sha: string }>();
  for (const [p, entry] of rawOriginEntries) originEntries.set(normalizeRepoPath(p), entry);
  const candidateEntries = new Map<string, { mode: string; sha: string }>();
  for (const [p, entry] of rawCandidateEntries) candidateEntries.set(normalizeRepoPath(p), entry);

  const stubTargetFiles = [...new Set(options.stubTargetFiles.map(normalizeRepoPath))];
  const stubFacadeFiles = [...new Set((options.stubFacadeFiles ?? []).map(normalizeRepoPath))];
  const changedPaths = [...new Set(options.semanticProductionChanged.map(normalizeRepoPath))];
  const changedSet = new Set(changedPaths);

  // 1. Validate stub target files exist, are regular .rs files with identical mode, and are unchanged.
  if (stubTargetFiles.length === 0) {
    return { preserved: false, reason: 'no-stub-target-files' };
  }
  for (const f of stubTargetFiles) {
    if (!f.endsWith('.rs')) return { preserved: false, reason: 'non-rust-stub-target' };
    const orig = originEntries.get(f);
    const cand = candidateEntries.get(f);
    if (!orig || !cand || isSymlinkMode(orig.mode) || isSymlinkMode(cand.mode) || orig.mode !== cand.mode) {
      return { preserved: false, reason: 'stub-target-missing-or-mode-changed' };
    }
    if (changedSet.has(f)) {
      return { preserved: false, reason: 'stub-target-changed' };
    }
  }

  // Validate declared stub facade files (if any).
  for (const f of stubFacadeFiles) {
    if (!f.endsWith('.rs')) return { preserved: false, reason: 'non-rust-stub-facade' };
    const orig = originEntries.get(f);
    const cand = candidateEntries.get(f);
    if (orig && isSymlinkMode(orig.mode)) return { preserved: false, reason: 'stub-facade-symlink' };
    if (cand && isSymlinkMode(cand.mode)) return { preserved: false, reason: 'stub-facade-symlink' };
    if (orig && (!cand || orig.mode !== cand.mode)) {
      return { preserved: false, reason: 'stub-facade-deleted-or-mode-changed' };
    }
    if (!orig && changedSet.has(f)) {
      return { preserved: false, reason: 'stub-facade-created' };
    }
  }

  // 2. Manifest / non-Rust / build-script / symlink guard on every semantic production change.
  for (const p of changedPaths) {
    if (!p.endsWith('.rs')) return { preserved: false, reason: 'non-rust-production-change' };
    const base = posixBasename(p);
    if (base === 'build.rs' || isProtectedManifestFilename(base, options.customPacks)) {
      return { preserved: false, reason: 'build-script-or-manifest-changed' };
    }
    const orig = originEntries.get(p);
    const cand = candidateEntries.get(p);
    if ((orig && isSymlinkMode(orig.mode)) || (cand && isSymlinkMode(cand.mode))) {
      return { preserved: false, reason: 'symlink-changed' };
    }
  }

  // 3. Cargo workspace & crate graph discovery on originTreeOid.
  const discovered = await discoverCargoCrates(originEntries, options.treeReader);
  if (!discovered) return { preserved: false, reason: 'cargo-manifest-parse-error' };
  const { cratesByDir } = discovered;

  // Reject any changed .rs file belonging to a proc-macro crate.
  for (const p of changedPaths) {
    const owner = findOwningCrate(p, cratesByDir);
    if (owner?.isProcMacro) {
      return { preserved: false, reason: 'proc-macro-crate-changed' };
    }
  }

  // 4. Global crate-wide construct scan on every changed .rs file (both before & after).
  const changedTokens = new Map<string, { before?: RustToken[]; after?: RustToken[] }>();
  for (const p of changedPaths) {
    const orig = originEntries.get(p);
    const cand = candidateEntries.get(p);
    let beforeToks: RustToken[] | undefined;
    let afterToks: RustToken[] | undefined;

    if (orig) {
      const text = await options.treeReader.readBlobUtf8(orig.sha);
      if (text === undefined) return { preserved: false, reason: 'unreadable-changed-blob' };
      beforeToks = tokenizeRust(text);
      if (!beforeToks) return { preserved: false, reason: 'changed-file-lex-error' };
      const violation = scanForbiddenAttributes(beforeToks, { checkMacroExportAndProcMacro: true });
      if (violation) return { preserved: false, reason: violation };
    }
    if (cand) {
      const text = await options.treeReader.readBlobUtf8(cand.sha);
      if (text === undefined) return { preserved: false, reason: 'unreadable-changed-blob' };
      afterToks = tokenizeRust(text);
      if (!afterToks) return { preserved: false, reason: 'changed-file-lex-error' };
      const violation = scanForbiddenAttributes(afterToks, { checkMacroExportAndProcMacro: true });
      if (violation) return { preserved: false, reason: violation };
    }

    changedTokens.set(p, { before: beforeToks, after: afterToks });
  }

  // 5. Transitive Rust compile-input closure computation on originTreeOid.
  const moduleCache = new Map<string, ParsedRustModule>();
  const loadOriginModule = async (filePath: string): Promise<ParsedRustModule | undefined> => {
    const cached = moduleCache.get(filePath);
    if (cached) return cached;
    const entry = originEntries.get(filePath);
    if (!entry || isSymlinkMode(entry.mode)) return undefined;
    const text = await options.treeReader.readBlobUtf8(entry.sha);
    if (text === undefined) return undefined;
    const parsed = parseRustModule(filePath, text);
    if (!parsed) return undefined;
    moduleCache.set(filePath, parsed);
    return parsed;
  };

  const fullClosureFiles = new Set<string>();
  const stubTargetSet = new Set(stubTargetFiles);
  const inspectedFullFiles = new Set<string>();
  const fullFileQueue: string[] = [];
  const barrelRequirements = new Map<string, BarrelRequirement>();
  const referencedIdents = new Set<string>();
  const inspectedBarrelSymbols = new Set<string>();
  const resolvedPathKeys = new Set<string>();
  const closureCrates = new Set<CrateInfo>();
  let resolutionSteps = 0;

  const ensureBarrelReq = (filePath: string): BarrelRequirement => {
    let req = barrelRequirements.get(filePath);
    if (!req) {
      req = { requiredMods: new Set(), requiredSymbols: new Set() };
      barrelRequirements.set(filePath, req);
    }
    return req;
  };

  for (const f of stubFacadeFiles) {
    if (originEntries.has(f)) ensureBarrelReq(f);
  }

  const ancestorChains = new Map<string, string[]>();

  const ensureAncestorChain = async (filePath: string): Promise<string[] | undefined> => {
    const cached = ancestorChains.get(filePath);
    if (cached) return cached;

    const crate = findOwningCrate(filePath, cratesByDir);
    if (!crate) return undefined;
    closureCrates.add(crate);

    const chain: string[] = [];
    const visited = new Set<string>([filePath]);
    let cur = filePath;

    while (cur !== crate.libPath && cur !== crate.mainPath) {
      const parentInfo = findParentCandidates(cur, crate, originEntries);
      if (!parentInfo || parentInfo.parentCandidates.length === 0) return undefined;

      const matchingParents: string[] = [];
      for (const parentFile of parentInfo.parentCandidates) {
        const parentMod = await loadOriginModule(parentFile);
        if (!parentMod) return undefined;
        if (parentMod.hasForbiddenAttr || parentMod.hasIncludeMacro) return undefined;
        if (parentMod.extMods.has(parentInfo.segmentName)) {
          matchingParents.push(parentFile);
          ensureBarrelReq(parentFile).requiredMods.add(parentInfo.segmentName);
        }
      }
      if (matchingParents.length === 0) return undefined;
      // Primary parent for ancestor walk (when both lib.rs and main.rs declare the mod, record both in barrelRequirements and walk lib.rs)
      const primaryParent = matchingParents[0]!;
      if (visited.has(primaryParent)) return undefined;
      visited.add(primaryParent);
      chain.push(primaryParent);
      cur = primaryParent;
    }

    ancestorChains.set(filePath, chain);
    return chain;
  };

  const enqueueFullFile = async (filePath: string): Promise<boolean> => {
    if (fullClosureFiles.has(filePath)) return true;
    if (fullClosureFiles.size >= MAX_CLOSURE_FILES) return false;
    const mod = await loadOriginModule(filePath);
    if (!mod || mod.hasForbiddenAttr || mod.hasIncludeMacro) return false;
    const chain = await ensureAncestorChain(filePath);
    if (!chain) return false;
    fullClosureFiles.add(filePath);
    fullFileQueue.push(filePath);
    return true;
  };

  const addReferencedIdent = (name: string): void => {
    const clean = stripRawIdent(name);
    if (!clean || clean === '_' || RUST_KEYWORDS_AND_PRIMITIVES.has(clean)) return;
    referencedIdents.add(clean);
  };

  const inspectRange = async (
    filePath: string,
    tokens: readonly RustToken[],
    start: number,
    end: number,
    opts: {
      rejectAssocTypeProjections: boolean;
      isSelectiveBarrelItem: boolean;
      extraLocalUses?: ReadonlyMap<string, ParsedUseEntry[]>;
    },
  ): Promise<boolean> => {
    if (++resolutionSteps > MAX_RESOLUTION_STEPS) return false;

    const crate = findOwningCrate(filePath, cratesByDir);
    if (!crate) return false;
    const fileMod = await loadOriginModule(filePath);
    if (!fileMod) return false;

    if (opts.rejectAssocTypeProjections && hasAssociatedTypeProjection(tokens, start, end)) {
      return false;
    }

    // Build scope-local use bindings (file top-level uses + any inner `use` found in this range).
    const localBindings = new Map<string, ParsedUseEntry[]>();
    for (const [alias, entries] of fileMod.localUses) {
      localBindings.set(alias, [...entries]);
    }
    if (opts.extraLocalUses) {
      for (const [alias, entries] of opts.extraLocalUses) {
        localBindings.set(alias, [...(localBindings.get(alias) ?? []), ...entries]);
      }
    }

    // Pass 1: Find all `use ...;` statements in this range so their bindings are available to paths/macros.
    const useTokenRanges: Array<{ start: number; end: number }> = [];
    for (let i = start; i < end; i++) {
      const tok = tokens[i]!;
      if (tok.kind !== 'ident' || tok.value !== 'use') continue;
      const prev = i > start ? tokens[i - 1] : undefined;
      if (prev && prev.kind === 'punct' && (prev.value === '::' || prev.value === '.' || prev.value === '#')) {
        continue;
      }
      if (prev && prev.kind === 'ident' && prev.value !== 'pub') {
        continue;
      }
      if (tokens[i + 1]?.kind === 'punct' && tokens[i + 1]?.value === '<') {
        continue;
      }
      const semi = scanToSemiSkippingBlocks(tokens, i + 1, end);
      if (semi < 0) return false;
      const entries = parseUseTree(tokens, i + 1, semi, false);
      if (!entries) return false;
      useTokenRanges.push({ start: i, end: semi + 1 });
      for (const entry of entries) {
        if (entry.isGlob) return false;
        if (entry.alias && entry.alias !== '_') {
          addReferencedIdent(entry.alias);
          const list = localBindings.get(entry.alias) ?? [];
          list.push(entry);
          localBindings.set(entry.alias, list);
        }
        if (!await resolvePath(filePath, entry.segments, entry.leadingColons, localBindings)) {
          return false;
        }
      }
      i = semi;
    }

    const isInsideUseRange = (idx: number): boolean =>
      useTokenRanges.some(r => idx >= r.start && idx < r.end);

    // Pass 2: Collect referenced identifiers, check macros, check qualified paths, and trace selective barrel refs.
    for (let i = start; i < end; i++) {
      if (isInsideUseRange(i)) continue;
      const tok = tokens[i]!;

      if (isPlainIdent(tok)) {
        // Ignore macro metavariables `$ident`
        if (i > start && tokens[i - 1]?.kind === 'punct' && tokens[i - 1]?.value === '$') {
          if (tok.value === 'crate' && tokens[i + 1]?.kind === 'punct' && tokens[i + 1]?.value === '::') {
            // `$crate::...` inside macro_rules! — resolve as `crate::...` in this crate!
            const parsedPath = parseQualifiedPathAt(tokens, i, end);
            if (parsedPath && parsedPath.segments.length >= 2) {
              const nextTok = tokens[parsedPath.endIdx];
              const isMacro = nextTok?.kind === 'punct' && nextTok.value === '!' &&
                tokens[parsedPath.endIdx + 1]?.kind === 'punct' &&
                (tokens[parsedPath.endIdx + 1]?.value === '(' || tokens[parsedPath.endIdx + 1]?.value === '[' || tokens[parsedPath.endIdx + 1]?.value === '{');
              const resolvedSegs = ['crate', ...parsedPath.segments.slice(1)];
              if (isMacro) {
                if (!await resolveMacroPath(filePath, resolvedSegs, false, localBindings)) return false;
              } else {
                if (!await resolvePath(filePath, resolvedSegs, false, localBindings)) return false;
              }
            }
          }
          continue;
        }

        const cleanName = stripRawIdent(tok.value);
        addReferencedIdent(cleanName);

        // Selective barrel tracing: follow unqualified identifiers bound by top-level `use`, items, or child mods.
        if (opts.isSelectiveBarrelItem) {
          const boundUses = fileMod.localUses.get(cleanName);
          if (boundUses) {
            for (const entry of boundUses) {
              if (!await resolvePath(filePath, entry.segments, entry.leadingColons, localBindings)) {
                return false;
              }
            }
          }
          if (fileMod.namedItems.has(cleanName)) {
            if (!await inspectBarrelSymbol(filePath, cleanName)) return false;
          }
          if (fileMod.extMods.has(cleanName)) {
            ensureBarrelReq(filePath).requiredMods.add(cleanName);
          }
        }
      }

      // Check path or unqualified macro invocation starting at `i`.
      const startsWithLeadingColons =
        tok.kind === 'punct' && tok.value === '::' &&
        (i === start || (tokens[i - 1]?.kind !== 'ident' && tokens[i - 1]?.value !== '>'));
      const startsWithPathIdent =
        isPlainIdent(tok) &&
        !(i > start && tokens[i - 1]?.kind === 'punct' && (tokens[i - 1]?.value === '::' || tokens[i - 1]?.value === '.' || tokens[i - 1]?.value === '$'));

      if (!startsWithLeadingColons && !startsWithPathIdent) continue;

      // Skip `macro_rules! name` definition header
      if (startsWithPathIdent && tok.value === 'macro_rules' && tokens[i + 1]?.value === '!') {
        i += 2;
        continue;
      }

      const parsedPath = parseQualifiedPathAt(tokens, i, end);
      if (!parsedPath) continue;

      const afterTok = tokens[parsedPath.endIdx];
      const afterAfter = tokens[parsedPath.endIdx + 1];
      const isMacroCall =
        afterTok?.kind === 'punct' && afterTok.value === '!' &&
        afterAfter?.kind === 'punct' &&
        (afterAfter.value === '(' || afterAfter.value === '[' || afterAfter.value === '{');

      if (isMacroCall) {
        if (!await resolveMacroPath(filePath, parsedPath.segments, parsedPath.leadingColons, localBindings)) {
          return false;
        }
        continue;
      }

      if (parsedPath.segments.length >= 2 || parsedPath.leadingColons) {
        const first = parsedPath.segments[0]!;
        if (
          parsedPath.leadingColons ||
          first === 'crate' || first === 'super' || first === 'self' ||
          crate.pathDeps.has(first) ||
          first === crate.libName ||
          localBindings.has(first) ||
          fileMod.extMods.has(first)
        ) {
          if (!await resolvePath(filePath, parsedPath.segments, parsedPath.leadingColons, localBindings)) {
            return false;
          }
        } else if (!STD_CRATES.has(first) && !crate.externalDeps.has(first)) {
          // Could be a local type/enum/trait associated path (`Option::Some`, `Self::new`, `MyEnum::Variant`).
          if (opts.isSelectiveBarrelItem && fileMod.namedItems.has(first)) {
            if (!await inspectBarrelSymbol(filePath, first)) return false;
          }
        }
      }
    }

    return true;
  };

  const parseQualifiedPathAt = (
    tokens: readonly RustToken[],
    pos: number,
    end: number,
  ): { segments: string[]; leadingColons: boolean; endIdx: number } | undefined => {
    let cur = pos;
    let leadingColons = false;
    if (cur < end && tokens[cur]?.kind === 'punct' && tokens[cur]?.value === '::') {
      leadingColons = true;
      cur++;
    }
    if (cur >= end || !isPlainIdent(tokens[cur])) return undefined;
    const segments: string[] = [stripRawIdent(tokens[cur]!.value)];
    cur++;

    while (cur + 1 < end && tokens[cur]?.kind === 'punct' && tokens[cur]?.value === '::') {
      // Skip turbofish `::<...>`
      if (tokens[cur + 1]?.kind === 'punct' && tokens[cur + 1]?.value === '<') {
        let depth = 1;
        let scan = cur + 2;
        while (scan < end && depth > 0) {
          const t = tokens[scan]!;
          if (t.kind === 'punct') {
            if (t.value === '<') depth++;
            else if (t.value === '>') depth--;
            else if (t.value === '>>') depth -= 2;
          }
          scan++;
        }
        if (depth !== 0) break;
        cur = scan;
        continue;
      }
      if (!isPlainIdent(tokens[cur + 1])) break;
      segments.push(stripRawIdent(tokens[cur + 1]!.value));
      cur += 2;
    }

    return { segments, leadingColons, endIdx: cur };
  };

  const inspectBarrelSymbol = async (barrelFile: string, symbolName: string): Promise<boolean> => {
    const key = `${barrelFile}\0${symbolName}`;
    if (inspectedBarrelSymbols.has(key)) return true;
    inspectedBarrelSymbols.add(key);

    const mod = await loadOriginModule(barrelFile);
    if (!mod || mod.hasForbiddenAttr || mod.hasIncludeMacro) return false;
    ensureBarrelReq(barrelFile).requiredSymbols.add(symbolName);
    addReferencedIdent(symbolName);

    const items = mod.namedItems.get(symbolName) ?? [];
    for (const item of items) {
      if (!await inspectRange(barrelFile, mod.prodTokens, item.start, item.end, {
        rejectAssocTypeProjections: false,
        isSelectiveBarrelItem: true,
      })) {
        return false;
      }
    }

    // Also inspect any `impl` block in this barrel whose header mentions `symbolName`.
    for (const implEl of mod.impls) {
      let mentions = false;
      for (let t = implEl.start; t < implEl.end; t++) {
        if (mod.prodTokens[t]?.kind === 'punct' && mod.prodTokens[t]?.value === '{') break;
        if (isPlainIdent(mod.prodTokens[t]) && stripRawIdent(mod.prodTokens[t]!.value) === symbolName) {
          mentions = true;
          break;
        }
      }
      if (mentions) {
        if (!await inspectRange(barrelFile, mod.prodTokens, implEl.start, implEl.end, {
          rejectAssocTypeProjections: false,
          isSelectiveBarrelItem: true,
        })) {
          return false;
        }
      }
    }

    // Also inspect any top-level macro call in this barrel that mentions `symbolName` (e.g. `numeric_enum! { pub enum Foo ... }`).
    for (const macroEl of mod.topLevelMacroCalls) {
      let mentions = false;
      for (let t = macroEl.start; t < macroEl.end; t++) {
        if (isPlainIdent(mod.prodTokens[t]) && stripRawIdent(mod.prodTokens[t]!.value) === symbolName) {
          mentions = true;
          break;
        }
      }
      if (mentions) {
        if (!await inspectRange(barrelFile, mod.prodTokens, macroEl.start, macroEl.end, {
          rejectAssocTypeProjections: false,
          isSelectiveBarrelItem: true,
        })) {
          return false;
        }
      }
    }

    return true;
  };

  const resolveMacroPath = async (
    fromFile: string,
    segments: readonly string[],
    leadingColons: boolean,
    localBindings: ReadonlyMap<string, ParsedUseEntry[]>,
  ): Promise<boolean> => {
    if (segments.length === 0) return false;
    const leaf = segments[segments.length - 1]!;
    if (INCLUDE_MACROS.has(leaf)) return false;

    // Qualified macro call (`std::vec!`, `crate::pending!`, `sqlite_core::numeric_enum!`)
    if (segments.length > 1 || leadingColons) {
      const root = segments[0]!;
      if (STD_CRATES.has(root) && BUILTIN_RUST_MACROS.has(leaf)) return true;
      return resolvePath(fromFile, segments, leadingColons, localBindings, { allowMacro: true });
    }

    // Unqualified macro call (`pending!`, `numeric_enum!`, `unimplemented!`)
    if (BUILTIN_RUST_MACROS.has(leaf)) return true;

    const curMod = await loadOriginModule(fromFile);
    if (!curMod) return false;
    if (curMod.macroRules.has(leaf)) {
      if (isBarrelFile(fromFile, findOwningCrate(fromFile, cratesByDir)!)) {
        return inspectBarrelSymbol(fromFile, leaf);
      }
      return true;
    }

    const bound = localBindings.get(leaf);
    if (bound && bound.length > 0) {
      for (const entry of bound) {
        if (!await resolvePath(fromFile, entry.segments, entry.leadingColons, localBindings, { allowMacro: true })) {
          return false;
        }
      }
      return true;
    }

    // Walk ancestor chain for textual `macro_rules!` scoping (e.g. `pending!` in `crates/engine/src/lib.rs`, `numeric_enum!` in `crates/core/src/lib.rs`).
    const ancestors = await ensureAncestorChain(fromFile);
    if (!ancestors) return false;
    for (const anc of ancestors) {
      const ancMod = await loadOriginModule(anc);
      if (!ancMod) return false;
      if (ancMod.macroRules.has(leaf)) {
        return inspectBarrelSymbol(anc, leaf);
      }
    }

    return false;
  };

  const resolvePath = async (
    fromFile: string,
    segments: readonly string[],
    leadingColons: boolean,
    localBindings?: ReadonlyMap<string, ParsedUseEntry[]>,
    opts?: { allowMacro?: boolean },
  ): Promise<boolean> => {
    if (segments.length === 0) return false;
    if (++resolutionSteps > MAX_RESOLUTION_STEPS) return false;

    const cacheKey = `${fromFile}\0${leadingColons ? '::' : ''}${segments.join('::')}\0${opts?.allowMacro ? 'm' : 'p'}`;
    if (resolvedPathKeys.has(cacheKey)) return true;
    resolvedPathKeys.add(cacheKey);

    const fromCrate = findOwningCrate(fromFile, cratesByDir);
    if (!fromCrate) return false;
    const fromMod = await loadOriginModule(fromFile);
    if (!fromMod) return false;

    let currentFile: string;
    let currentCrate: CrateInfo = fromCrate;
    let segIdx = 0;
    const first = segments[0]!;

    if (leadingColons) {
      if (STD_CRATES.has(first)) return true;
      const targetCrate = fromCrate.pathDeps.get(first);
      if (targetCrate) {
        currentCrate = targetCrate;
        closureCrates.add(targetCrate);
        if (!originEntries.has(targetCrate.libPath)) return false;
        currentFile = targetCrate.libPath;
        segIdx = 1;
      } else if (first === fromCrate.libName && originEntries.has(fromCrate.libPath)) {
        currentFile = fromCrate.libPath;
        segIdx = 1;
      } else if (fromCrate.externalDeps.has(first)) {
        return true;
      } else {
        return false;
      }
    } else if (first === 'crate') {
      const rootFile = originEntries.has(fromCrate.libPath)
        ? fromCrate.libPath
        : originEntries.has(fromCrate.mainPath)
          ? fromCrate.mainPath
          : undefined;
      if (!rootFile) return false;
      currentFile = rootFile;
      segIdx = 1;
    } else if (first === 'self') {
      currentFile = fromFile;
      segIdx = 1;
    } else if (first === 'super') {
      let cur = fromFile;
      let idx = 0;
      while (idx < segments.length && segments[idx] === 'super') {
        const chain = await ensureAncestorChain(cur);
        if (!chain || chain.length === 0) return false;
        cur = chain[0]!;
        idx++;
      }
      currentFile = cur;
      segIdx = idx;
    } else if (fromCrate.pathDeps.has(first)) {
      const targetCrate = fromCrate.pathDeps.get(first)!;
      currentCrate = targetCrate;
      closureCrates.add(targetCrate);
      if (!originEntries.has(targetCrate.libPath)) return false;
      currentFile = targetCrate.libPath;
      segIdx = 1;
    } else if (STD_CRATES.has(first)) {
      return true;
    } else if (fromMod.extMods.has(first)) {
      currentFile = fromFile;
      segIdx = 0;
    } else if (first === fromCrate.libName && originEntries.has(fromCrate.libPath)) {
      currentFile = fromCrate.libPath;
      segIdx = 1;
    } else if (localBindings?.has(first)) {
      const boundEntries = localBindings.get(first)!;
      for (const entry of boundEntries) {
        const expanded = [...entry.segments, ...segments.slice(1)];
        if (!await resolvePath(fromFile, expanded, entry.leadingColons, undefined, opts)) {
          return false;
        }
      }
      return true;
    } else if (fromCrate.externalDeps.has(first)) {
      return true;
    } else {
      return false;
    }

    // If path ended right at a crate root or module file (e.g. `use sqlite_core;` or `use super;`)
    if (segIdx >= segments.length) {
      if (isBarrelFile(currentFile, currentCrate)) {
        ensureBarrelReq(currentFile);
        return true;
      }
      return enqueueFullFile(currentFile);
    }

    // Walk remaining segments from `currentFile`.
    while (segIdx < segments.length) {
      const seg = segments[segIdx]!;
      addReferencedIdent(seg);
      const curMod = await loadOriginModule(currentFile);
      if (!curMod || curMod.hasForbiddenAttr || curMod.hasIncludeMacro) return false;
      const curIsBarrel = isBarrelFile(currentFile, currentCrate);

      // 1. Child external module `mod <seg>;`
      if (curMod.extMods.has(seg)) {
        ensureBarrelReq(currentFile).requiredMods.add(seg);
        const childFile = resolveChildModuleFile(currentFile, seg, currentCrate, originEntries);
        if (!childFile) return false;
        currentFile = childFile;
        segIdx++;
        if (segIdx >= segments.length) {
          if (isBarrelFile(currentFile, currentCrate)) {
            ensureBarrelReq(currentFile);
            return true;
          }
          return enqueueFullFile(currentFile);
        }
        continue;
      }

      // 2. Re-export `pub use ... as <seg>;`
      const reexports = curMod.pubUses.get(seg);
      if (reexports && reexports.length > 0) {
        if (curIsBarrel) {
          ensureBarrelReq(currentFile).requiredSymbols.add(seg);
        } else if (!await enqueueFullFile(currentFile)) {
          return false;
        }
        const remaining = segments.slice(segIdx + 1);
        for (const entry of reexports) {
          const expanded = [...entry.segments, ...remaining];
          if (!await resolvePath(currentFile, expanded, entry.leadingColons, curMod.localUses, opts)) {
            return false;
          }
        }
        return true;
      }

      // 3. Direct item (or macro_rules! or inline mod) defined in `currentFile`
      const isDirectItem = curMod.namedItems.has(seg) || (opts?.allowMacro && curMod.macroRules.has(seg));
      const isMacroGeneratedItem = !isDirectItem && curMod.topLevelMacroCalls.some(macroEl => {
        for (let t = macroEl.start; t < macroEl.end; t++) {
          if (isPlainIdent(curMod.prodTokens[t]) && stripRawIdent(curMod.prodTokens[t]!.value) === seg) {
            return true;
          }
        }
        return false;
      });

      if (isDirectItem || isMacroGeneratedItem) {
        if (curIsBarrel) {
          return inspectBarrelSymbol(currentFile, seg);
        }
        return enqueueFullFile(currentFile);
      }

      // 4. Unresolved segment (could be hidden behind a glob `pub use` or missing): fail closed!
      return false;
    }

    return true;
  };

  // Seed worklist with all stub target files.
  for (const stubFile of stubTargetFiles) {
    if (!await enqueueFullFile(stubFile)) {
      return { preserved: false, reason: 'stub-closure-seed-failed' };
    }
  }

  // Drain worklist transitively.
  while (fullFileQueue.length > 0) {
    const file = fullFileQueue.shift()!;
    if (inspectedFullFiles.has(file)) continue;
    inspectedFullFiles.add(file);

    const mod = await loadOriginModule(file);
    if (!mod || mod.hasForbiddenAttr || mod.hasIncludeMacro) {
      return { preserved: false, reason: 'closure-file-unsafe' };
    }

    const ok = await inspectRange(file, mod.prodTokens, 0, mod.prodTokens.length, {
      rejectAssocTypeProjections: stubTargetSet.has(file),
      isSelectiveBarrelItem: false,
    });
    if (!ok) {
      return { preserved: false, reason: 'closure-resolution-failed' };
    }
  }

  // Also reject changes to `[build-dependencies]` path crates of any closure crate that has a `build.rs`.
  for (const crate of closureCrates) {
    const buildRs = crate.dir ? `${crate.dir}/build.rs` : 'build.rs';
    if (!originEntries.has(buildRs)) continue;
    for (const p of changedPaths) {
      const owner = findOwningCrate(p, cratesByDir);
      if (owner && crate.buildPathDepDirs.has(owner.dir)) {
        return { preserved: false, reason: 'build-dependency-crate-changed' };
      }
    }
  }

  // 6. Verify closure invariance between originTreeOid and candidateTreeOid.
  // 6a. No file in fullClosureFiles may appear in semanticProductionChanged.
  for (const f of fullClosureFiles) {
    if (changedSet.has(f)) {
      return { preserved: false, reason: 'closure-file-changed' };
    }
  }

  // 6b. Every barrel / facade file in barrelRequirements that changed must be strictly additive `mod <new_ident>;`.
  for (const [barrelFile, req] of barrelRequirements) {
    if (!changedSet.has(barrelFile)) continue;
    const beforeMod = await loadOriginModule(barrelFile);
    if (!beforeMod) return { preserved: false, reason: 'barrel-before-unreadable' };
    const candEntry = candidateEntries.get(barrelFile);
    if (!candEntry || isSymlinkMode(candEntry.mode)) {
      return { preserved: false, reason: 'barrel-deleted-or-symlink' };
    }
    const afterText = await options.treeReader.readBlobUtf8(candEntry.sha);
    if (afterText === undefined) return { preserved: false, reason: 'barrel-after-unreadable' };
    const afterMod = parseRustModule(barrelFile, afterText);
    if (!afterMod) return { preserved: false, reason: 'barrel-after-parse-error' };

    if (!isStrictlyAdditiveBarrelChange(beforeMod, afterMod, req.requiredMods, req.requiredSymbols, referencedIdents)) {
      return { preserved: false, reason: 'barrel-non-additive-change' };
    }
  }

  // 6c. Associated-type impl guard on all semanticProductionChanged files.
  for (const p of changedPaths) {
    const pair = changedTokens.get(p);
    if (!pair) return { preserved: false, reason: 'missing-changed-tokens' };
    const beforeProd = pair.before ? normalizeRustProductionTokens(pair.before) : [];
    const afterProd = pair.after ? normalizeRustProductionTokens(pair.after) : [];
    if (!beforeProd || !afterProd) return { preserved: false, reason: 'changed-file-normalize-error' };
    const beforeSigs = extractAssocTypeImplSignatures(beforeProd, referencedIdents);
    const afterSigs = extractAssocTypeImplSignatures(afterProd, referencedIdents);
    if (beforeSigs.length !== afterSigs.length || beforeSigs.some((s, idx) => s !== afterSigs[idx])) {
      return { preserved: false, reason: 'associated-type-impl-changed' };
    }
  }

  return { preserved: true, reason: 'rust-compile-input-disjoint' };
}
