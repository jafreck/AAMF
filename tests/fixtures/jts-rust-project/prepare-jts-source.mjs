#!/usr/bin/env node
/**
 * Prepare upstream locationtech/jts for AAMF Phase 0 `scip-java` indexing and oracle runs.
 *
 * 1. Verifies JDK (`java`), Maven (`mvn`), and `scip-java` are available.
 * 2. Compiles `modules/core` and `modules/tests` (including `XMLTestRunner`) via Maven.
 * 3. Exports the resolved Java reference classpath to `.lore-compdb/jts-oracle-classpath.txt`
 *    so `verify-jts-rust.mjs` can execute JTS's unmodified XML conformance suite directly.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with status ${result.status ?? 'unknown'}`);
  }
}

function checkTool(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    throw new Error(`Required tool "${command}" is not available on PATH`);
  }
}

function isWithin(root, candidate) {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === '' || (
    !isAbsolute(pathFromRoot) &&
    pathFromRoot !== '..' &&
    !pathFromRoot.startsWith(`..${sep}`)
  );
}

const fixtureRoot = realpathSync(dirname(fileURLToPath(import.meta.url)));
const sourceRoot = realpathSync(resolve(fixtureRoot, 'jts-src', 'jts'));
if (sourceRoot === fixtureRoot || !isWithin(fixtureRoot, sourceRoot)) {
  throw new Error(`Refusing to prepare a JTS checkout outside the fixture: ${sourceRoot}`);
}

checkTool('java', ['-version']);
checkTool('mvn', ['-version']);
checkTool('scip-java', ['--version']);

const workDir = resolve(sourceRoot, '.lore-compdb');
await mkdir(workDir, { recursive: true });

// Compile JTS core + XML test harness without running the full Maven test suite.
run('mvn', [
  '-B',
  '-DskipTests',
  '-pl', 'modules/core,modules/tests',
  '-am',
  'test-compile',
  'package',
], sourceRoot);

const depsFile = join(workDir, 'jts-deps-classpath.txt');
run('mvn', [
  '-B',
  '-pl', 'modules/tests',
  'dependency:build-classpath',
  '-DincludeScope=test',
  `-Dmdep.outputFile=${depsFile}`,
], sourceRoot);

const classpathEntries = [
  join(sourceRoot, 'modules', 'core', 'target', 'classes'),
  join(sourceRoot, 'modules', 'tests', 'target', 'classes'),
  join(sourceRoot, 'modules', 'tests', 'target', 'test-classes'),
];
const depsRaw = (await readFile(depsFile, 'utf8')).trim();
if (depsRaw) {
  classpathEntries.push(...depsRaw.split(delimiter).filter(Boolean));
}

const oracleClasspathFile = join(workDir, 'jts-oracle-classpath.txt');
await writeFile(oracleClasspathFile, `${classpathEntries.join(delimiter)}\n`);

console.log(
  `Prepared JTS fixture: compiled modules/core and modules/tests; wrote oracle classpath to ${oracleClasspathFile}`,
);
