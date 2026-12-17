/**
 * Built-in target repository scaffolders registered on Language Packs.
 *
 * All scaffolders are idempotent: existing files are never overwritten.
 *
 * @module languages/scaffolders
 */

import { basename, dirname, join, posix, relative, resolve } from 'node:path';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { CompilationUnitSpec } from '../spec/contracts.js';
import type { Logger } from '../logging/logger.js';
import { isPathInsideRoot } from '../util/fs.js';
import { resolveLanguageMetadata } from './metadata.js';
import type { LanguageScaffoldFn, ScaffoldOptions, ScaffoldResult } from './types.js';

const BASE_TS_COMPILER_OPTIONS = {
  target: 'ES2022',
  module: 'node16',
  moduleResolution: 'node16',
  declaration: true,
  strict: true,
  esModuleInterop: true,
  skipLibCheck: true,
} as const;

/** Root-only state reserved for scaffold hooks; never promote it to target Git snapshots. */
export function isScaffoldStatePath(path: string): boolean {
  const normalized = path.replaceAll('\\', '/').replace(/^\.\//, '');
  return normalized === '.aamf' || normalized.startsWith('.aamf/');
}

/** Prefer a configured command; unconfigured built-ins (or generic fallback) retain their idempotent behavior. */
export function withScaffoldCommand(command: string | undefined, fallback: LanguageScaffoldFn): LanguageScaffoldFn {
  if (command === undefined) {
    return (options, result, logger) => {
      const override = options.customPacks && resolveLanguageMetadata(options.targetLanguage, options.customPacks).scaffoldCommand;
      return override === undefined ? fallback(options, result, logger) : withScaffoldCommand(override, fallback)(options, result, logger);
    };
  }
  return async (options, result, logger) => {
    if (!command.trim()) throw new Error('Language Pack scaffoldCommand must not be blank');
    if (!options.sandbox) throw new Error('Language Pack scaffoldCommand requires a host sandbox');
    validateScaffoldCommand(command);
    const output = await realpath(options.outputPath);
    const stateDir = join(output, '.aamf');
    const unitsFile = options.compilationUnitsFile
      ? resolve(output, options.compilationUnitsFile)
      : join(stateDir, 'compilation-units.json');
    if (!isPathInsideRoot(output, unitsFile)) throw new Error(`Scaffold compilation units outside the target worktree: ${unitsFile}`);
    await ensureScaffoldParent(output, dirname(unitsFile));
    await scaffoldFileStat(output, unitsFile);
    const key = createHash('sha256').update(JSON.stringify([
      command, options.targetLanguage, options.targetFramework, options.projectName, options.compilationUnits,
      relative(output, unitsFile).replaceAll('\\', '/'),
    ])).digest('hex');
    const marker = join(stateDir, `scaffold-${key}`);
    await ensureScaffoldParent(output, stateDir);
    await mkdir(dirname(unitsFile), { recursive: true });
    const unitsJson = `${JSON.stringify(options.compilationUnits, null, 2)}\n`;
    await writeScaffoldFile(output, unitsFile, unitsJson, false);
    if (await scaffoldFileStat(output, marker)) {
      result.filesSkipped++;
      return;
    }

    const before = await scaffoldTree(output);
    const values: Record<string, string> = {
      compilationUnitsFile: unitsFile,
      compilationUnits: unitsFile,
      unitsFile,
      units: unitsFile,
      outputPath: output,
      projectName: options.projectName,
      targetLanguage: options.targetLanguage,
      targetFramework: options.targetFramework ?? '',
    };
    const env = {
      ...options.env,
      ...(options.resolvedPath !== undefined ? { PATH: options.resolvedPath } : {}),
      AAMF_COMPILATION_UNITS_FILE: unitsFile,
      AAMF_OUTPUT_PATH: output,
      AAMF_PROJECT_NAME: options.projectName,
      AAMF_TARGET_LANGUAGE: options.targetLanguage,
      ...(options.targetFramework ? { AAMF_TARGET_FRAMEWORK: options.targetFramework } : {}),
    };
    const expanded = expandScaffoldCommand(command, values);
    const res = await options.sandbox.exec({
      command: options.compilationUnitsFile && expanded === command && !command.includes('AAMF_COMPILATION_UNITS_FILE')
        ? `${expanded} '${unitsFile.replaceAll("'", "'\\''")}'`
        : expanded,
      shell: true,
      cwd: output,
      profile: 'offline-verify',
      env,
      writableRoots: [output, ...(options.writableRoots ?? [])],
      timeoutMs: options.commandTimeoutMs,
      signal: options.signal,
    });
    if (res.timedOut || res.cancelled || res.exitCode !== 0) {
      const reason = res.timedOut ? `timed out (${res.durationMs}ms)` : res.cancelled ? 'cancelled' : `exited ${res.exitCode}`;
      throw new Error(`Language Pack scaffoldCommand ${reason}: ${[res.stderr.trim(), res.stdout.trim()].filter(Boolean).join('\n')}`);
    }
    const after = await scaffoldTree(output);
    before.delete(unitsFile);
    after.delete(unitsFile);
    for (const [path, kind] of after) {
      if (before.has(path)) continue;
      if (kind === 'file') result.filesCreated++;
      else result.dirsCreated++;
    }
    await ensureScaffoldParent(output, stateDir);
    await scaffoldFileStat(output, marker);
    await mkdir(stateDir, { recursive: true });
    await writeScaffoldFile(output, marker, `${key}\n`, true);
    logger.debug(`Executed Language Pack scaffoldCommand for ${options.targetLanguage}`);
  };
}

function validateScaffoldCommand(command: string): void {
  let quote: '\'' | '"' | null = null;
  let tokenStart = true;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === '\0') throw new Error('Language Pack scaffoldCommand contains a NUL character');
    if (ch === '\\' && quote !== '\'') {
      if (i + 1 === command.length) throw new Error('Language Pack scaffoldCommand ends with an unfinished escape');
      i++;
      tokenStart = false;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '\'' || ch === '"') {
      quote = ch;
      tokenStart = false;
    } else if (ch === '#' && tokenStart) {
      const end = command.indexOf('\n', i);
      if (end < 0) break;
      i = end;
      tokenStart = true;
    } else tokenStart = /\s/.test(ch) || /[;|&()]/.test(ch);
  }
  if (quote) throw new Error('Language Pack scaffoldCommand contains an unterminated quote');
}

function expandScaffoldCommand(command: string, values: Readonly<Record<string, string>>): string {
  let quote: '\'' | '"' | null = null;
  let result = '';
  for (let i = 0; i < command.length;) {
    const ch = command[i]!;
    if (ch === '\\' && quote !== '\'' && i + 1 < command.length) {
      result += command.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (quote === '\'' && ch === '\'') { quote = null; result += ch; i++; continue; }
    if (quote === '"' && ch === '"') { quote = null; result += ch; i++; continue; }
    if (!quote && (ch === '\'' || ch === '"')) { quote = ch; result += ch; i++; continue; }
    if (ch === '{') {
      const end = command.indexOf('}', i + 1);
      const value = end >= 0 ? values[command.slice(i + 1, end)] : undefined;
      if (value !== undefined) {
        if (quote === '"') result += value.replace(/["\\$`]/g, '\\$&');
        else if (quote === '\'') result += value.replaceAll("'", "'\\''");
        else result += `'${value.replaceAll("'", "'\\''")}'`;
        i = end + 1;
        continue;
      }
    }
    result += ch;
    i++;
  }
  return result;
}

async function ensureScaffoldParent(root: string, dir: string): Promise<void> {
  const rootAbs = resolve(root);
  const dirAbs = resolve(dir);
  if (!isPathInsideRoot(rootAbs, dirAbs)) throw new Error(`Scaffold path outside the target worktree: ${dir}`);
  let current = dirAbs;
  let found = false;
  while (isPathInsideRoot(rootAbs, current)) {
    try {
      const info = await lstat(current);
      if (current !== rootAbs && info.isSymbolicLink()) throw new Error(`Unsafe scaffold symlink: ${current}`);
      if (info.isDirectory() || (current === rootAbs && info.isSymbolicLink())) {
        if (!found) {
          const canonical = await realpath(current);
          const canonicalRoot = current === rootAbs ? canonical : join(canonical, relative(current, rootAbs));
          const canonicalDir = current === dirAbs ? canonical : join(canonical, relative(current, dirAbs));
          if (!isPathInsideRoot(canonicalRoot, canonicalDir)) throw new Error(`Scaffold path outside the target worktree: ${dir}`);
          found = true;
        }
      } else throw new Error(`Unsafe scaffold parent: ${current}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (current === rootAbs) break;
    current = dirname(current);
  }
}

async function scaffoldFileStat(root: string, file: string): Promise<BigIntStats | undefined> {
  if (!isPathInsideRoot(root, file)) throw new Error(`Scaffold path outside the target worktree: ${file}`);
  await ensureScaffoldParent(root, dirname(file));
  try {
    const info = await lstat(file, { bigint: true });
    if (info.isSymbolicLink()) throw new Error(`Unsafe scaffold symlink: ${file}`);
    if (!info.isFile() || info.nlink !== 1n) throw new Error(`Unsafe scaffold destination (expected a single regular inode): ${file}`);
    return info;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function assertPinnedScaffoldFile(root: string, file: string, handle: FileHandle): Promise<void> {
  await ensureScaffoldParent(root, dirname(file));
  const pinned = await handle.stat({ bigint: true });
  const current = await scaffoldFileStat(root, file);
  if (!pinned.isFile() || pinned.nlink !== 1n || !current || pinned.dev !== current.dev || pinned.ino !== current.ino) {
    throw new Error(`Unsafe scaffold destination: ${file}`);
  }
}

async function writePinnedScaffoldContent(handle: FileHandle, content: string): Promise<void> {
  const bytes = Buffer.from(content, 'utf-8');
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
    if (bytesWritten === 0) throw new Error('Scaffold destination write made no progress');
    offset += bytesWritten;
  }
}

async function writeScaffoldFile(root: string, file: string, content: string, exclusive: boolean): Promise<boolean> {
  const existing = await scaffoldFileStat(root, file);
  if (existing && exclusive) return false;
  if (existing) {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      await assertPinnedScaffoldFile(root, file, handle);
      if (await handle.readFile('utf-8') === content) return false;
    } finally { await handle.close(); }
    const writable = await open(file, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      await assertPinnedScaffoldFile(root, file, writable);
      const pinned = await writable.stat({ bigint: true });
      if (pinned.dev !== existing.dev || pinned.ino !== existing.ino) throw new Error(`Unsafe scaffold destination: ${file}`);
      await assertPinnedScaffoldFile(root, file, writable);
      await writable.truncate(0);
      await writePinnedScaffoldContent(writable, content);
    } finally { await writable.close(); }
    return true;
  }
  try {
    const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o666);
    try {
      await assertPinnedScaffoldFile(root, file, handle);
      await writePinnedScaffoldContent(handle, content);
    } finally { await handle.close(); }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    await scaffoldFileStat(root, file);
    return exclusive ? false : writeScaffoldFile(root, file, content, exclusive);
  }
}

async function scaffoldTree(root: string): Promise<Map<string, 'file' | 'dir'>> {
  const tree = new Map<string, 'file' | 'dir'>();
  const visit = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || (dir === root && entry.name === '.aamf')) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        tree.set(path, 'dir');
        await visit(path);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        tree.set(path, 'file');
      }
    }
  };
  await visit(root);
  return tree;
}

export async function scaffoldRust(
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
): Promise<void> {
  const { outputPath, compilationUnits, projectName } = options;
  const packageNames = buildRustPackageNameMap(compilationUnits, projectName);

  const rootUnits = compilationUnits.filter(u => isRootTargetPath(u.targetPath));
  const subUnits = compilationUnits.filter(u => !isRootTargetPath(u.targetPath));

  if (subUnits.length === 0) {
    const unit = rootUnits[0];
    if (!unit) return;
    await mkdirSafe(join(outputPath, 'src'), result, outputPath);

    const rootPkgName = packageNames.get(unit.id) ?? resolveRustPackageName(unit, projectName);
    const rootCargo = `[package]
name = "${rootPkgName}"
version = "0.1.0"
edition = "2021"

[dependencies]
`;
    await writeFileSafe(join(outputPath, 'Cargo.toml'), rootCargo, result, outputPath);
    await writeFileSafe(join(outputPath, 'src', 'lib.rs'), `//! ${unit.name}\n`, result, outputPath);

    logger.debug(`Scaffolded single-unit Rust crate at root (${unit.name})`);
    return;
  }

  const memberPaths = [...new Set(subUnits.map(u => normalizeTargetPath(u.targetPath)))];
  const workspaceMembers = memberPaths
    .map(p => `  "${p}"`)
    .join(',\n');

  const rootUnit = rootUnits[0];
  let rootCargo = `[workspace]
resolver = "2"
members = [
${workspaceMembers},
]

[workspace.package]
edition = "2021"
`;

  if (rootUnit) {
    const rootDeps = formatRustDependencies(
      rootUnit,
      outputPath,
      outputPath,
      compilationUnits,
      projectName,
      packageNames,
    );
    const rootPkgName = packageNames.get(rootUnit.id) ?? resolveRustPackageName(rootUnit, projectName);
    rootCargo += `
[package]
name = "${rootPkgName}"
version = "0.1.0"
edition.workspace = true

[dependencies]
${rootDeps ? `${rootDeps}\n` : ''}`;
    await mkdirSafe(join(outputPath, 'src'), result, outputPath);
    await writeFileSafe(join(outputPath, 'src', 'lib.rs'), `//! ${rootUnit.name}\n`, result, outputPath);
  }

  await writeFileSafe(join(outputPath, 'Cargo.toml'), rootCargo, result, outputPath);

  for (const unit of subUnits) {
    const normalizedPath = normalizeTargetPath(unit.targetPath);
    const cratePath = join(outputPath, normalizedPath);
    await mkdirSafe(cratePath, result, outputPath);
    await mkdirSafe(join(cratePath, 'src'), result, outputPath);

    const deps = formatRustDependencies(
      unit,
      cratePath,
      outputPath,
      compilationUnits,
      projectName,
      packageNames,
    );
    const crateName = packageNames.get(unit.id) ?? resolveRustPackageName(unit, projectName);
    const crateCargo = `[package]
name = "${crateName}"
version = "0.1.0"
edition.workspace = true

[dependencies]
${deps ? `${deps}\n` : ''}`;
    await writeFileSafe(join(cratePath, 'Cargo.toml'), crateCargo, result, outputPath);
    await writeFileSafe(join(cratePath, 'src', 'lib.rs'), `//! ${unit.name}\n`, result, outputPath);

    logger.debug(`Scaffolded Rust crate: ${normalizedPath} (${unit.name})`);
  }
}

function formatRustDependencies(
  unit: CompilationUnitSpec,
  cratePath: string,
  outputPath: string,
  compilationUnits: CompilationUnitSpec[],
  projectName: string,
  packageNames: ReadonlyMap<string, string>,
): string {
  return unit.dependsOn
    .map(depId => {
      const dep = compilationUnits.find(u => u.id === depId);
      if (!dep || dep.id === unit.id) return '';
      const depNormalized = normalizeTargetPath(dep.targetPath);
      const depCrateName = packageNames.get(dep.id) ?? resolveRustPackageName(dep, projectName);
      const relPath = toPosixPath(relative(cratePath, join(outputPath, depNormalized)));
      return `${depCrateName} = { path = "${relPath || '.'}" }`;
    })
    .filter(Boolean)
    .join('\n');
}

export async function scaffoldCSharp(
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
): Promise<void> {
  const { outputPath, compilationUnits, projectName } = options;
  const fw = options.targetFramework ?? 'net8.0';

  const firstUnit = compilationUnits[0];
  const isSingleRootUnit =
    compilationUnits.length === 1 && firstUnit !== undefined && isRootTargetPath(firstUnit.targetPath);

  if (!isSingleRootUnit) {
    const slnProjects = compilationUnits
      .map(u => {
        const normalizedPath = normalizeTargetPath(u.targetPath);
        const projName = resolveUnitName(u.targetPath, projectName);
        const csprojRelPath = normalizedPath === '.'
          ? `${projName}.csproj`
          : `${normalizedPath}/${projName}.csproj`;
        return `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "${projName}", "${csprojRelPath}", "{${pseudoGuid(u.id)}}"
EndProject`;
      })
      .join('\n');

    const sln = `Microsoft Visual Studio Solution File, Format Version 12.00
${slnProjects}
Global
EndGlobal
`;
    await writeFileSafe(join(outputPath, `${projectName}.sln`), sln, result, outputPath);
  }

  for (const unit of compilationUnits) {
    const normalizedPath = normalizeTargetPath(unit.targetPath);
    const projPath = normalizedPath === '.' ? outputPath : join(outputPath, normalizedPath);
    await mkdirSafe(projPath, result, outputPath);

    const projName = resolveUnitName(unit.targetPath, projectName);
    const projRefs = unit.dependsOn
      .map(depId => {
        const dep = compilationUnits.find(u => u.id === depId);
        if (!dep || dep.id === unit.id) return '';
        const depNormalized = normalizeTargetPath(dep.targetPath);
        const depProjName = resolveUnitName(dep.targetPath, projectName);
        const relPath = toPosixPath(relative(projPath, join(outputPath, depNormalized)));
        const includePath = relPath === ''
          ? `${depProjName}.csproj`
          : `${relPath}/${depProjName}.csproj`;
        return `    <ProjectReference Include="${includePath}" />`;
      })
      .filter(Boolean)
      .join('\n');

    const csproj = `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>${fw}</TargetFramework>
    <ImplicitUsings>enable</ImplicitUsings>
    <Nullable>enable</Nullable>
  </PropertyGroup>
${projRefs ? `  <ItemGroup>\n${projRefs}\n  </ItemGroup>\n` : ''}</Project>
`;
    await writeFileSafe(join(projPath, `${projName}.csproj`), csproj, result, outputPath);

    logger.debug(`Scaffolded C# project: ${normalizedPath} (${unit.name})`);
  }
}

export async function scaffoldGo(
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
): Promise<void> {
  const { outputPath, compilationUnits, projectName } = options;

  const goMod = `module ${projectName}

go 1.23
`;
  await writeFileSafe(join(outputPath, 'go.mod'), goMod, result, outputPath);

  for (const unit of compilationUnits) {
    const normalizedPath = normalizeTargetPath(unit.targetPath);
    if (normalizedPath !== '.') {
      const pkgPath = join(outputPath, normalizedPath);
      await mkdirSafe(pkgPath, result, outputPath);
    }

    logger.debug(`Scaffolded Go package directory: ${normalizedPath} (${unit.name})`);
  }
}

export async function scaffoldTypeScript(
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
): Promise<void> {
  const { outputPath, compilationUnits, projectName } = options;
  const packageNames = buildNpmPackageNameMap(compilationUnits, projectName);
  const rootPkgName = sanitizeNpmNameSegment(projectName, 'project');

  const rootUnits = compilationUnits.filter(u => isRootTargetPath(u.targetPath));
  const subUnits = compilationUnits.filter(u => !isRootTargetPath(u.targetPath));

  if (subUnits.length === 0) {
    const rootUnit = rootUnits[0];
    if (!rootUnit) return;
    await mkdirSafe(join(outputPath, 'src'), result, outputPath);

    const rootPkg = JSON.stringify({
      name: packageNames.get(rootUnit.id) ?? rootPkgName,
      version: '0.1.0',
      private: true,
      type: 'module',
      main: 'dist/index.js',
      types: 'dist/index.d.ts',
      scripts: {
        build: 'tsc',
        test: 'vitest run',
      },
    }, null, 2) + '\n';
    await writeFileSafe(join(outputPath, 'package.json'), rootPkg, result, outputPath);

    const rootTsConfig = JSON.stringify({
      compilerOptions: {
        ...BASE_TS_COMPILER_OPTIONS,
        rootDir: 'src',
        outDir: 'dist',
      },
      include: ['src'],
    }, null, 2) + '\n';
    await writeFileSafe(join(outputPath, 'tsconfig.json'), rootTsConfig, result, outputPath);

    logger.debug(`Scaffolded single-unit TypeScript package at root (${rootUnit.name})`);
    return;
  }

  const workspacePaths = [...new Set(subUnits.map(u => normalizeTargetPath(u.targetPath)))];

  const rootPkg = JSON.stringify({
    name: rootPkgName,
    private: true,
    type: 'module',
    workspaces: workspacePaths,
    scripts: {
      build: 'tsc -b',
      test: 'vitest run',
    },
  }, null, 2) + '\n';
  await writeFileSafe(join(outputPath, 'package.json'), rootPkg, result, outputPath);

  const hasRootUnit = rootUnits.length > 0;
  if (hasRootUnit) {
    await mkdirSafe(join(outputPath, 'src'), result, outputPath);
  }

  const rootTsConfig = JSON.stringify(
    hasRootUnit
      ? {
          compilerOptions: {
            ...BASE_TS_COMPILER_OPTIONS,
            rootDir: 'src',
            outDir: 'dist',
          },
          include: ['src'],
          references: workspacePaths.map(p => ({ path: p })),
        }
      : {
          files: [],
          compilerOptions: {
            ...BASE_TS_COMPILER_OPTIONS,
            outDir: 'dist',
          },
          references: workspacePaths.map(p => ({ path: p })),
        },
    null,
    2,
  ) + '\n';
  await writeFileSafe(join(outputPath, 'tsconfig.json'), rootTsConfig, result, outputPath);

  for (const unit of subUnits) {
    const normalizedPath = normalizeTargetPath(unit.targetPath);
    const pkgPath = join(outputPath, normalizedPath);
    await mkdirSafe(pkgPath, result, outputPath);
    await mkdirSafe(join(pkgPath, 'src'), result, outputPath);

    const pkgName = packageNames.get(unit.id) ?? resolveNpmPackageName(unit, projectName);
    const resolvedDeps = unit.dependsOn
      .map(depId => compilationUnits.find(u => u.id === depId))
      .filter((dep): dep is CompilationUnitSpec =>
        dep !== undefined && dep.id !== unit.id && !isRootTargetPath(dep.targetPath),
      );

    const dependencies = Object.fromEntries(
      resolvedDeps.map(dep => [
        packageNames.get(dep.id) ?? resolveNpmPackageName(dep, projectName),
        'workspace:*',
      ]),
    );

    const pkg = JSON.stringify({
      name: pkgName,
      version: '0.1.0',
      type: 'module',
      main: 'dist/index.js',
      types: 'dist/index.d.ts',
      scripts: {
        build: 'tsc -b',
      },
      dependencies,
    }, null, 2) + '\n';
    await writeFileSafe(join(pkgPath, 'package.json'), pkg, result, outputPath);

    const pkgRefs = resolvedDeps.map(dep => ({
      path: toPosixPath(relative(pkgPath, join(outputPath, normalizeTargetPath(dep.targetPath)))),
    }));

    const pkgTsConfig = JSON.stringify({
      compilerOptions: {
        ...BASE_TS_COMPILER_OPTIONS,
        composite: true,
        rootDir: 'src',
        outDir: 'dist',
      },
      include: ['src'],
      ...(pkgRefs.length > 0 ? { references: pkgRefs } : {}),
    }, null, 2) + '\n';
    await writeFileSafe(join(pkgPath, 'tsconfig.json'), pkgTsConfig, result, outputPath);

    logger.debug(`Scaffolded TypeScript package: ${normalizedPath} (${unit.name})`);
  }
}

export async function scaffoldJavaScript(
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
): Promise<void> {
  const { outputPath, compilationUnits, projectName } = options;
  const names = buildNpmPackageNameMap(compilationUnits, projectName);
  const rootUnits = compilationUnits.filter(u => isRootTargetPath(u.targetPath));
  const subUnits = compilationUnits.filter(u => !isRootTargetPath(u.targetPath));
  if (subUnits.length === 0 && rootUnits.length === 0) return;
  const workspaces = [...new Set(subUnits.map(u => normalizeTargetPath(u.targetPath)))];
  const rootUnit = rootUnits[0];
  const workspaceBuild = 'npm run build --workspaces --if-present';
  const rootPkg = {
    name: rootUnit ? names.get(rootUnit.id) ?? sanitizeNpmNameSegment(projectName, 'project') : sanitizeNpmNameSegment(projectName, 'project'),
    version: '0.1.0',
    private: true,
    type: 'module',
    ...(rootUnit ? { main: 'src/index.js', exports: './src/index.js' } : {}),
    ...(workspaces.length ? { workspaces } : {}),
    scripts: {
      build: rootUnit ? `node --check src/index.js${workspaces.length ? ` && ${workspaceBuild}` : ''}` : workspaceBuild,
      test: 'node --test',
    },
  };
  await writeFileSafe(join(outputPath, 'package.json'), `${JSON.stringify(rootPkg, null, 2)}\n`, result, outputPath);
  if (rootUnit) {
    await mkdirSafe(join(outputPath, 'src'), result, outputPath);
    await writeFileSafe(join(outputPath, 'src', 'index.js'), '', result, outputPath);
  }
  for (const unit of subUnits) {
    const path = normalizeTargetPath(unit.targetPath);
    const pkgPath = join(outputPath, path);
    await mkdirSafe(pkgPath, result, outputPath);
    await mkdirSafe(join(pkgPath, 'src'), result, outputPath);
    const dependencies = Object.fromEntries(unit.dependsOn
      .map(id => compilationUnits.find(dep => dep.id === id))
      .filter((dep): dep is CompilationUnitSpec => dep !== undefined && dep.id !== unit.id && !isRootTargetPath(dep.targetPath))
      .map(dep => [names.get(dep.id) ?? resolveNpmPackageName(dep, projectName), '*']));
    const pkg = {
      name: names.get(unit.id) ?? resolveNpmPackageName(unit, projectName),
      version: '0.1.0',
      type: 'module',
      main: 'src/index.js',
      exports: './src/index.js',
      scripts: { build: 'node --check src/index.js', test: 'node --test' },
      dependencies,
    };
    await writeFileSafe(join(pkgPath, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, result, outputPath);
    await writeFileSafe(join(pkgPath, 'src', 'index.js'), '', result, outputPath);
    logger.debug(`Scaffolded JavaScript package: ${path} (${unit.name})`);
  }
}

export async function scaffoldPython(
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
): Promise<void> {
  const { outputPath, compilationUnits, projectName } = options;

  const pyproject = `[build-system]
requires = ["setuptools>=68"]
build-backend = "setuptools.build_meta"

[project]
name = "${projectName}"
version = "0.1.0"
requires-python = ">=3.11"
dependencies = []

[tool.pytest.ini_options]
testpaths = ["tests"]
`;
  await writeFileSafe(join(outputPath, 'pyproject.toml'), pyproject, result, outputPath);
  await mkdirSafe(join(outputPath, 'tests'), result, outputPath);

  for (const unit of compilationUnits) {
    const normalizedPath = normalizeTargetPath(unit.targetPath);
    const unitPath = normalizedPath === '.' ? outputPath : join(outputPath, normalizedPath);
    await mkdirSafe(unitPath, result, outputPath);
    if (normalizedPath !== '.') {
      await writeFileSafe(join(unitPath, '__init__.py'), `"""${unit.name}."""\n`, result, outputPath);
    }
    logger.debug(`Scaffolded Python package: ${normalizedPath} (${unit.name})`);
  }
}

export async function scaffoldGeneric(
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
): Promise<void> {
  const { outputPath, compilationUnits } = options;

  for (const unit of compilationUnits) {
    const normalizedPath = normalizeTargetPath(unit.targetPath);
    const unitPath = normalizedPath === '.' ? outputPath : join(outputPath, normalizedPath);
    await mkdirSafe(unitPath, result, outputPath);

    const readme = `# ${unit.name}

Compilation unit \`${unit.id}\`.

## Dependencies

${unit.dependsOn.length > 0 ? unit.dependsOn.map(d => `- ${d}`).join('\n') : 'None'}

## Source Files

${unit.sourceFiles.length} source file(s) assigned to this unit.
`;
    await writeFileSafe(join(unitPath, 'README.md'), readme, result, outputPath);

    logger.debug(`Scaffolded generic unit: ${normalizedPath} (${unit.name})`);
  }
}

export const BUILT_IN_SCAFFOLDERS: Readonly<Record<string, LanguageScaffoldFn>> = {
  rust: scaffoldRust,
  csharp: scaffoldCSharp,
  go: scaffoldGo,
  typescript: scaffoldTypeScript,
  javascript: scaffoldJavaScript,
  python: scaffoldPython,
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

function normalizeTargetPath(targetPath: string): string {
  const cleaned = targetPath.replace(/\\/g, '/').trim();
  const normalized = posix.normalize(cleaned).replace(/\/+$/, '');
  if (posix.isAbsolute(normalized) || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Scaffold target path outside the target worktree: ${targetPath}`);
  }
  return normalized === '' ? '.' : normalized;
}

function isRootTargetPath(targetPath: string): boolean {
  return normalizeTargetPath(targetPath) === '.';
}

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

const RUST_PACKAGE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;

function sanitizeRustPackageName(raw: string): string {
  if (RUST_PACKAGE_NAME_RE.test(raw)) return raw;
  const cleaned = raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!cleaned) return 'crate_pkg';
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `crate-${cleaned}`;
}

function resolveRustPackageName(unit: CompilationUnitSpec, projectName: string): string {
  return isRootTargetPath(unit.targetPath)
    ? sanitizeRustPackageName(projectName)
    : sanitizeRustPackageName(unit.id);
}

function normalizeCargoPackageKey(name: string): string {
  return name.replace(/-/g, '_').toLowerCase();
}

function buildRustPackageNameMap(
  compilationUnits: readonly CompilationUnitSpec[],
  projectName: string,
): Map<string, string> {
  const used = new Set<string>();
  const names = new Map<string, string>();
  const ordered = [
    ...compilationUnits.filter(u => isRootTargetPath(u.targetPath)),
    ...compilationUnits.filter(u => !isRootTargetPath(u.targetPath)),
  ];
  for (const unit of ordered) {
    const base = resolveRustPackageName(unit, projectName);
    let candidate = base;
    let suffix = 2;
    while (used.has(normalizeCargoPackageKey(candidate))) {
      candidate = `${base}-${suffix}`;
      suffix++;
    }
    used.add(normalizeCargoPackageKey(candidate));
    names.set(unit.id, candidate);
  }
  return names;
}

const NPM_NAME_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]*$/;

function sanitizeNpmNameSegment(raw: string, fallback = 'pkg'): string {
  const lowered = raw.toLowerCase();
  if (NPM_NAME_SEGMENT_RE.test(lowered) && !lowered.includes('..')) {
    return lowered;
  }
  const cleaned = lowered
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  return cleaned || fallback;
}

function resolveNpmPackageName(unit: CompilationUnitSpec, projectName: string): string {
  const scope = sanitizeNpmNameSegment(projectName, 'project');
  return isRootTargetPath(unit.targetPath)
    ? scope
    : `@${scope}/${sanitizeNpmNameSegment(unit.id, 'pkg')}`;
}

function buildNpmPackageNameMap(
  compilationUnits: readonly CompilationUnitSpec[],
  projectName: string,
): Map<string, string> {
  const used = new Set<string>();
  const names = new Map<string, string>();
  const ordered = [
    ...compilationUnits.filter(u => isRootTargetPath(u.targetPath)),
    ...compilationUnits.filter(u => !isRootTargetPath(u.targetPath)),
  ];
  for (const unit of ordered) {
    const base = resolveNpmPackageName(unit, projectName);
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix++;
    }
    used.add(candidate);
    names.set(unit.id, candidate);
  }
  return names;
}

function resolveUnitName(targetPath: string, projectName: string): string {
  const normalized = normalizeTargetPath(targetPath);
  return normalized === '.' ? projectName : basename(normalized);
}

async function writeFileSafe(
  filePath: string,
  content: string,
  result: ScaffoldResult,
  root: string,
): Promise<void> {
  if (await scaffoldFileStat(root, filePath)) {
    result.filesSkipped++;
    return;
  }
  if (await writeScaffoldFile(root, filePath, content, true)) result.filesCreated++;
  else result.filesSkipped++;
}

async function mkdirSafe(dirPath: string, result: ScaffoldResult, root: string): Promise<void> {
  await ensureScaffoldParent(root, dirPath);
  try {
    const info = await lstat(dirPath);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Unsafe scaffold directory: ${dirPath}`);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await mkdir(dirPath, { recursive: true });
  result.dirsCreated++;
}

/** Produce a deterministic pseudo-GUID from a string (for .sln files). */
function pseudoGuid(input: string): string {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = ((hash << 5) - hash + input.charCodeAt(i)) | 0;
  }
  const hex = Math.abs(hash).toString(16).padStart(8, '0');
  return `${hex.slice(0, 8)}-0000-0000-0000-${hex.padEnd(12, '0').slice(0, 12)}`.toUpperCase();
}
