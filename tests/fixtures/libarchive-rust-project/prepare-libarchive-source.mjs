#!/usr/bin/env node
/**
 * Prepare upstream libarchive/libarchive for AAMF Phase 0 SCIP indexing and oracle runs.
 *
 * 1. Configures an out-of-tree CMake build in `.lore-compdb` with
 *    `-DCMAKE_EXPORT_COMPILE_COMMANDS=ON` and `-DENABLE_TEST=ON`.
 * 2. Builds the reference C `libarchive`, `bsdtar`, and `libarchive_test` targets.
 * 3. Emits a filtered, clang-compatible `compile_commands.json` at the checkout root
 *    covering all in-scope `libarchive/`, `libarchive_fe/`, and `tar/` translation units
 *    and validates it with `@jafreck/lore`.
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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

const EXCLUDED_REL_FILES = new Set([
  'libarchive/archive_windows.c',
  'libarchive/archive_entry_copy_bhfi.c',
  'libarchive/archive_read_disk_windows.c',
  'libarchive/archive_write_disk_windows.c',
  'libarchive/filter_fork_windows.c',
  'libarchive/archive_disk_acl_freebsd.c',
  'libarchive/archive_disk_acl_sunos.c',
  'libarchive/archive_read_support_filter_grzip.c',
  'libarchive/archive_read_support_filter_lrzip.c',
  'libarchive/archive_read_support_filter_lzop.c',
  'libarchive/archive_read_support_filter_program.c',
  'libarchive/archive_write_add_filter_grzip.c',
  'libarchive/archive_write_add_filter_lrzip.c',
  'libarchive/archive_write_add_filter_lzop.c',
  'libarchive/archive_write_add_filter_program.c',
  'tar/bsdtar_windows.c',
]);

const fixtureRoot = realpathSync(dirname(fileURLToPath(import.meta.url)));
const sourceRoot = realpathSync(resolve(fixtureRoot, 'libarchive-src', 'libarchive'));
if (sourceRoot === fixtureRoot || !isWithin(fixtureRoot, sourceRoot)) {
  throw new Error(`Refusing to prepare a libarchive checkout outside the fixture: ${sourceRoot}`);
}

const buildDir = resolve(sourceRoot, '.lore-compdb');
const rootCompdbPath = resolve(sourceRoot, 'compile_commands.json');

await rm(rootCompdbPath, { force: true });
await mkdir(buildDir, { recursive: true });

run('cmake', [
  '-S', sourceRoot,
  '-B', buildDir,
  '-DCMAKE_BUILD_TYPE=RelWithDebInfo',
  '-DCMAKE_EXPORT_COMPILE_COMMANDS=ON',
  '-DCMAKE_C_COMPILER=clang',
  '-DENABLE_TAR=ON',
  '-DENABLE_TEST=ON',
  '-DENABLE_CPIO=OFF',
  '-DENABLE_CAT=OFF',
  '-DENABLE_UNZIP=OFF',
  '-DENABLE_WERROR=OFF',
], sourceRoot);

const jobs = String(Math.max(1, cpus().length));
run('cmake', [
  '--build', buildDir,
  '--parallel', jobs,
  '--target', 'archive', 'archive_static', 'bsdtar', 'libarchive_test',
], sourceRoot);

const rawCompdb = JSON.parse(await readFile(join(buildDir, 'compile_commands.json'), 'utf8'));
const macosSysroot = process.platform === 'darwin'
  ? capture('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], sourceRoot).trim()
  : undefined;

const filtered = [];
const seenFiles = new Set();

for (const entry of rawCompdb) {
  if (!entry || typeof entry.file !== 'string') continue;
  const absFile = resolve(entry.directory || buildDir, entry.file);
  if (!isWithin(sourceRoot, absFile)) continue;
  const relFile = relative(sourceRoot, absFile).split(sep).join('/');
  if (
    !(relFile.startsWith('libarchive/') || relFile.startsWith('libarchive_fe/') || relFile.startsWith('tar/')) ||
    relFile.startsWith('libarchive/test/') ||
    relFile.startsWith('tar/test/') ||
    EXCLUDED_REL_FILES.has(relFile) ||
    !relFile.endsWith('.c')
  ) {
    continue;
  }
  if (seenFiles.has(absFile)) continue;
  seenFiles.add(absFile);

  let command = entry.command;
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
  throw new Error('No in-scope libarchive translation units were extracted from CMake compile_commands.json');
}

await writeFile(rootCompdbPath, `${JSON.stringify(filtered, null, 2)}\n`);

const discovered = discoverCompilationDatabase(sourceRoot);
if (!discovered) {
  throw new Error(`Lore could not discover compile_commands.json at ${sourceRoot}`);
}
const loaded = loadCompilationDatabase(discovered.path);
console.log(
  `Prepared libarchive fixture: ${loaded.entries.length} translation units validated via @jafreck/lore (${rootCompdbPath})`,
);
