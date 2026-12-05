#!/usr/bin/env node
/**
 * Prepare upstream sqlite/sqlite for AAMF Phase 0 SCIP indexing and oracle runs.
 *
 * 1. Configures an out-of-tree modular build (`--disable-amalgamation`) in `.lore-compdb`.
 * 2. Builds the reference C `libsqlite3.a` / shared library, `sqlite3` CLI, `tclsqlite3`,
 *    and generated sources (`parse.c`, `opcodes.c`, `ctime.c`, `fts5.c`, headers).
 * 3. Publishes the generated C/H files into `generated/` inside the checkout root so
 *    Lore indexes them cleanly alongside `src/` and `ext/`.
 * 4. Emits a clang-compatible `compile_commands.json` at the checkout root covering
 *    every modular library translation unit and validates it with `@jafreck/lore`.
 */

import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { cpus } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverCompilationDatabase, loadCompilationDatabase } from '@jafreck/lore';

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with status ${result.status ?? 'unknown'}`);
  }
}

function capture(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} exited with status ${result.status ?? 'unknown'}: ${result.stderr}`);
  }
  return result.stdout;
}

function isWithin(root, candidate) {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === '' || (
    !isAbsolute(pathFromRoot) &&
    pathFromRoot !== '..' &&
    !pathFromRoot.startsWith(`..${sep}`)
  );
}

function shellSplit(line) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let escape = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== '\'') {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

async function detectTclFlag() {
  if (process.env.SQLITE_TCL_DIR) {
    return `--with-tcl=${process.env.SQLITE_TCL_DIR}`;
  }
  if (process.platform === 'darwin') {
    const sdk = capture('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], process.cwd()).trim();
    const frameworkDir = join(sdk, 'System', 'Library', 'Frameworks', 'Tcl.framework');
    try {
      const s = await stat(join(frameworkDir, 'tclConfig.sh'));
      if (s.isFile()) return `--with-tcl=${frameworkDir}`;
    } catch {
      // Fall through to auto-detection.
    }
  }
  return undefined;
}

const fixtureRoot = realpathSync(dirname(fileURLToPath(import.meta.url)));
const sourceRoot = realpathSync(resolve(fixtureRoot, 'sqlite-src', 'sqlite'));
if (sourceRoot === fixtureRoot || !isWithin(fixtureRoot, sourceRoot)) {
  throw new Error(`Refusing to prepare a SQLite checkout outside the fixture: ${sourceRoot}`);
}

const buildDir = resolve(sourceRoot, '.lore-compdb');
const generatedDir = resolve(sourceRoot, 'generated');
const rootCompdbPath = resolve(sourceRoot, 'compile_commands.json');

await rm(rootCompdbPath, { force: true });
await rm(generatedDir, { recursive: true, force: true });
await mkdir(buildDir, { recursive: true });
await mkdir(generatedDir, { recursive: true });

const tclFlag = await detectTclFlag();
const configureArgs = [
  '--disable-amalgamation',
  '--enable-fts3',
  '--enable-fts4',
  '--enable-fts5',
  '--enable-rtree',
  '--enable-session',
  '--enable-math',
  ...(tclFlag ? [tclFlag] : []),
];

run(join(sourceRoot, 'configure'), configureArgs, buildDir);

const sharedLibTarget = process.platform === 'darwin' ? 'libsqlite3.dylib' : 'libsqlite3.so';
const jobs = String(Math.max(1, cpus().length));
run('make', ['-j', jobs, 'libsqlite3.a', sharedLibTarget, 'sqlite3', 'tclsqlite3'], buildDir);

// Copy generated C sources and headers into `generated/` so Lore indexes them inside sourceRoot.
// Strip `#line` directives emitted by Lemon/mksqlite3c so scip-clang records accurate
// spans inside `generated/*.c` instead of pointing back to `.y`/source templates.
const GENERATED_FILES = [
  'ctime.c',
  'fts5.c',
  'fts5.h',
  'keywordhash.h',
  'opcodes.c',
  'opcodes.h',
  'parse.c',
  'parse.h',
  'sqlite3.h',
  'sqlite_cfg.h',
];
const generatedFileMap = new Map();
for (const filename of GENERATED_FILES) {
  const srcPath = join(buildDir, filename);
  const dstPath = join(generatedDir, filename);
  const raw = await readFile(srcPath, 'utf8');
  const cleaned = raw.replace(/^#line\b[^\r\n]*$/gm, '/* stripped #line */');
  await writeFile(dstPath, cleaned);
  generatedFileMap.set(filename, dstPath);
}

const macosSysroot = process.platform === 'darwin'
  ? capture('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], sourceRoot).trim()
  : undefined;

const EXCLUDED_REL_FILES = new Set([
  'src/os_win.c',
  'src/os_kv.c',
  'src/mutex_w32.c',
  'src/mem0.c',
  'src/mem2.c',
  'src/mem3.c',
  'src/mem5.c',
  'src/carray.c',
  'src/dbpage.c',
  'src/dbstat.c',
  'src/notify.c',
  'src/treeview.c',
  'src/vdbevtab.c',
  'ext/fts3/fts3_icu.c',
  'ext/misc/stmt.c',
  'ext/rbu/sqlite3rbu.c',
]);

const dryRun = capture('make', ['-n', '-B', 'libsqlite3.a'], buildDir);
const entries = [];
const seenFiles = new Set();

for (const rawLine of dryRun.split(/\r?\n/)) {
  const line = rawLine.trim();
  if (!line) continue;
  const tokens = shellSplit(line);
  if (tokens.length < 4) continue;
  const compiler = tokens[0];
  if (!/(?:^|\/)(?:cc|clang|gcc)$/.test(compiler)) continue;
  const cFlagIdx = tokens.indexOf('-c');
  if (cFlagIdx === -1) continue;

  // Locate the single .c input argument.
  let sourceArgIdx = -1;
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i].endsWith('.c') && tokens[i - 1] !== '-o') {
      sourceArgIdx = i;
    }
  }
  if (sourceArgIdx === -1) continue;

  const rawSourceArg = tokens[sourceArgIdx];
  const baseName = rawSourceArg.split('/').pop();
  let resolvedSource;
  if (!rawSourceArg.includes('/') && generatedFileMap.has(baseName)) {
    resolvedSource = generatedFileMap.get(baseName);
  } else {
    resolvedSource = realpathSync(resolve(buildDir, rawSourceArg));
  }

  // Skip build-time helper tools and non-Unix / disabled-feature translation units.
  const relFromRoot = relative(sourceRoot, resolvedSource).replace(/\\/g, '/');
  if (
    relFromRoot.startsWith('tool/') ||
    relFromRoot.startsWith('autosetup/') ||
    relFromRoot.startsWith('.lore-compdb/') ||
    relFromRoot.startsWith('ext/icu/') ||
    EXCLUDED_REL_FILES.has(relFromRoot) ||
    !isWithin(sourceRoot, resolvedSource)
  ) {
    continue;
  }
  if (seenFiles.has(resolvedSource)) continue;
  seenFiles.add(resolvedSource);

  // Normalize compiler invocation for clang/scip-clang:
  // - replace `-I.` with `-I<generatedDir>` and `-I<buildDir>`
  // - add macOS SDK `-isysroot` when on darwin
  // - replace source path with the canonical file path
  const normalizedArgs = ['clang'];
  if (macosSysroot) {
    normalizedArgs.push('-isysroot', macosSysroot);
  }
  for (let i = 1; i < tokens.length; i++) {
    if (i === sourceArgIdx) {
      normalizedArgs.push(resolvedSource);
      continue;
    }
    const tok = tokens[i];
    if (tok === '-I.') {
      normalizedArgs.push(`-I${generatedDir}`, `-I${buildDir}`);
      continue;
    }
    if (tok === '-dynamic') {
      // Apple-cc flag not needed by clang frontend when using -c
      continue;
    }
    normalizedArgs.push(tok);
  }

  entries.push({
    directory: buildDir,
    file: resolvedSource,
    arguments: normalizedArgs,
  });
}

if (entries.length === 0) {
  throw new Error('Failed to extract any compilation commands from SQLite Makefile');
}

entries.sort((a, b) => a.file.localeCompare(b.file));
await writeFile(rootCompdbPath, `${JSON.stringify(entries, null, 2)}\n`);

// Verify Lore accepts the generated compilation database.
const loadedCompdb = loadCompilationDatabase(rootCompdbPath, undefined, sourceRoot).database;
if (!loadedCompdb?.validation.valid) {
  throw new Error(`Lore rejected SQLite compile_commands.json: ${JSON.stringify(loadedCompdb?.validation)}`);
}

for (const requiredRel of [
  'src/main.c',
  'src/vdbe.c',
  'src/btree.c',
  'src/pager.c',
  'src/select.c',
  'generated/parse.c',
  'generated/opcodes.c',
]) {
  const requiredFile = realpathSync(join(sourceRoot, requiredRel));
  if (!seenFiles.has(requiredFile)) {
    throw new Error(`Compilation database does not cover required file ${requiredRel}`);
  }
}

const discovered = discoverCompilationDatabase(sourceRoot);
if (!discovered.database?.validation.valid || discovered.database.path !== rootCompdbPath) {
  throw new Error(`Lore failed to discover compile_commands.json: ${JSON.stringify(discovered.candidates)}`);
}

const version = (await readFile(join(sourceRoot, 'VERSION'), 'utf8')).trim();
console.log(JSON.stringify({
  sqliteVersion: version,
  sourceRoot,
  buildDir,
  generatedDir,
  compdbPath: rootCompdbPath,
  entries: entries.length,
  macosSysroot: macosSysroot ?? null,
  validation: discovered.database.validation,
}, null, 2));
