#!/usr/bin/env node
/**
 * Prepare upstream MikePopoloski/slang for AAMF Phase 0 SCIP indexing and oracle runs.
 *
 * 1. Configures an out-of-tree CMake build in `.lore-compdb` with
 *    `-DCMAKE_EXPORT_COMPILE_COMMANDS=ON` and `-DSLANG_INCLUDE_TOOLS=ON`.
 * 2. Builds the reference C++ `slang` library and `slang` CLI driver.
 * 3. Publishes CMake-generated syntax/diagnostic/token headers and sources into
 *    `generated/` inside the checkout root so Lore indexes them cleanly alongside `source/`.
 * 4. Emits a filtered `compile_commands.json` at the checkout root covering all
 *    in-scope `source/`, `tools/driver/`, and `generated/` translation units and
 *    validates it with `@jafreck/lore`.
 */

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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

async function walkFiles(dir, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'CMakeFiles') continue;
      await walkFiles(full, out);
    } else if (entry.isFile() && /\.(?:cpp|cc|cxx|h|hpp)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const fixtureRoot = realpathSync(dirname(fileURLToPath(import.meta.url)));
const sourceRoot = realpathSync(resolve(fixtureRoot, 'slang-src', 'slang'));
if (sourceRoot === fixtureRoot || !isWithin(fixtureRoot, sourceRoot)) {
  throw new Error(`Refusing to prepare a Slang checkout outside the fixture: ${sourceRoot}`);
}

const buildDir = resolve(sourceRoot, '.lore-compdb');
const generatedDir = resolve(sourceRoot, 'generated');
const rootCompdbPath = resolve(sourceRoot, 'compile_commands.json');

await rm(rootCompdbPath, { force: true });
await rm(generatedDir, { recursive: true, force: true });
await mkdir(buildDir, { recursive: true });
await mkdir(generatedDir, { recursive: true });

run('cmake', [
  '-S', sourceRoot,
  '-B', buildDir,
  '-DCMAKE_BUILD_TYPE=RelWithDebInfo',
  '-DCMAKE_EXPORT_COMPILE_COMMANDS=ON',
  '-DCMAKE_CXX_COMPILER=clang++',
  '-DCMAKE_C_COMPILER=clang',
  '-DSLANG_INCLUDE_TOOLS=ON',
  '-DSLANG_INCLUDE_TESTS=OFF',
  '-DSLANG_INCLUDE_PYLIB=OFF',
  '-DSLANG_INCLUDE_DOCS=OFF',
], sourceRoot);

const jobs = String(Math.max(1, cpus().length));
run('cmake', [
  '--build', buildDir,
  '--parallel', jobs,
  '--target', 'slang_slang', 'slang_driver',
], sourceRoot);

// Mirror CMake-generated C++ headers/sources from `.lore-compdb/source` into `generated/`.
const generatedSourceMap = new Map();
const generatedFiles = await walkFiles(join(buildDir, 'source'));
for (const srcPath of generatedFiles) {
  const rel = relative(join(buildDir, 'source'), srcPath);
  const dstPath = join(generatedDir, rel);
  await mkdir(dirname(dstPath), { recursive: true });
  const raw = await readFile(srcPath, 'utf8');
  const cleaned = raw.replace(/^#line\b[^\r\n]*$/gm, '/* stripped #line */');
  await writeFile(dstPath, cleaned);
  generatedSourceMap.set(srcPath, dstPath);
}

const rawCompdb = JSON.parse(await readFile(join(buildDir, 'compile_commands.json'), 'utf8'));
const macosSysroot = process.platform === 'darwin'
  ? capture('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], sourceRoot).trim()
  : undefined;

const filtered = [];
const seenFiles = new Set();

for (const entry of rawCompdb) {
  if (!entry || typeof entry.file !== 'string') continue;
  let absFile = resolve(entry.directory || buildDir, entry.file);
  let command = entry.command;

  if (generatedSourceMap.has(absFile)) {
    const mapped = generatedSourceMap.get(absFile);
    if (typeof command === 'string') {
      command = command.replaceAll(absFile, mapped);
    }
    absFile = mapped;
  }

  if (!isWithin(sourceRoot, absFile)) continue;
  const relFile = relative(sourceRoot, absFile).split(sep).join('/');
  if (
    !(relFile.startsWith('source/') || relFile.startsWith('tools/driver/') || relFile.startsWith('generated/')) ||
    !/\.(?:cpp|cc|cxx|c)$/.test(relFile)
  ) {
    continue;
  }
  if (seenFiles.has(absFile)) continue;
  seenFiles.add(absFile);

  if (typeof command === 'string' && macosSysroot && !command.includes('-isysroot')) {
    command = `${command} -isysroot ${JSON.stringify(macosSysroot)}`;
  }

  filtered.push({
    ...entry,
    file: absFile,
    ...(typeof command === 'string' ? { command } : {}),
  });
}

if (filtered.length === 0) {
  throw new Error('No in-scope Slang translation units were extracted from CMake compile_commands.json');
}

await writeFile(rootCompdbPath, `${JSON.stringify(filtered, null, 2)}\n`);

const discovered = discoverCompilationDatabase(sourceRoot);
if (!discovered) {
  throw new Error(`Lore could not discover compile_commands.json at ${sourceRoot}`);
}
const loaded = loadCompilationDatabase(discovered.path);
console.log(
  `Prepared Slang fixture: ${loaded.entries.length} translation units (${generatedSourceMap.size} generated files mirrored) validated via @jafreck/lore`,
);
