/**
 * Target-repo scaffold generator.
 *
 * Reads compilation-units.json produced by the migration-planner and creates
 * the target repository skeleton: directory tree and build manifests (Cargo.toml,
 * package.json, tsconfig.json, .csproj, go.mod, etc.).
 *
 * The scaffold establishes structure and modern build defaults without leaving
 * orphan placeholder stub files behind for parity checks to flag.
 *
 * @module core/scaffold
 */

import { join, basename, relative, posix } from 'node:path';
import { writeFile, mkdir } from 'node:fs/promises';
import type { CompilationUnit } from '../agents/types.js';
import type { Logger } from '../logging/logger.js';
import { fileExists } from '../util/fs.js';
import { validateCompilationUnitGraph } from './task-projector.js';

// ─── Public API ──────────────────────────────────────────────────────────────

export interface ScaffoldOptions {
  /** Absolute path to the target output root. */
  outputPath: string;
  /** Target language (e.g. "rust", "csharp", "go", "typescript"). */
  targetLanguage: string;
  /** Target framework hint, if any. */
  targetFramework?: string;
  /** Project name for root-level manifests. */
  projectName: string;
  /** The compilation units to scaffold. */
  compilationUnits: CompilationUnit[];
  /** Optional build command — if set the scaffold can be verified by running it. */
  buildCommand?: string;
}

export interface ScaffoldResult {
  /** Total files created. */
  filesCreated: number;
  /** Total directories created. */
  dirsCreated: number;
  /** Files that were skipped because they already exist. */
  filesSkipped: number;
}

/**
 * Generate the target-repo scaffold from compilation units.
 *
 * Idempotent: existing files are never overwritten, so re-running after a
 * partial scaffold (or after code-migrator has already written files) is safe.
 */
export async function generateScaffold(
  options: ScaffoldOptions,
  logger: Logger,
): Promise<ScaffoldResult> {
  const { outputPath, targetLanguage, compilationUnits } = options;
  const lang = targetLanguage.toLowerCase();

  const result: ScaffoldResult = { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 };

  if (compilationUnits.length === 0) {
    logger.info('No compilation units — skipping scaffold');
    return result;
  }

  validateCompilationUnitGraph(compilationUnits);

  // 1. Create root output directory
  await mkdirSafe(outputPath, result);

  // 2. Generate language-specific scaffolding
  switch (lang) {
    case 'rust':
      await scaffoldRust(options, result, logger);
      break;
    case 'csharp':
    case 'c#':
      await scaffoldCSharp(options, result, logger);
      break;
    case 'go':
    case 'golang':
      await scaffoldGo(options, result, logger);
      break;
    case 'typescript':
    case 'javascript':
      await scaffoldTypeScript(options, result, logger);
      break;
    default:
      // For unknown languages, just create directory structure
      await scaffoldGeneric(options, result, logger);
      break;
  }

  logger.info(
    `Scaffold complete: ${result.filesCreated} files created, ` +
    `${result.dirsCreated} dirs created, ${result.filesSkipped} files skipped (already exist)`,
  );
  return result;
}

// ─── Language-Specific Scaffolders ───────────────────────────────────────────

const BASE_TS_COMPILER_OPTIONS = {
  target: 'ES2022',
  module: 'node16',
  moduleResolution: 'node16',
  declaration: true,
  strict: true,
  esModuleInterop: true,
  skipLibCheck: true,
} as const;

async function scaffoldRust(
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
): Promise<void> {
  const { outputPath, compilationUnits, projectName } = options;

  const rootUnits = compilationUnits.filter(u => isRootTargetPath(u.targetPath));
  const subUnits = compilationUnits.filter(u => !isRootTargetPath(u.targetPath));

  if (subUnits.length === 0) {
    const unit = rootUnits[0];
    if (!unit) return;
    await mkdirSafe(join(outputPath, 'src'), result);

    const rootCargo = `[package]
name = "${projectName}"
version = "0.1.0"
edition = "2021"

[dependencies]
`;
    await writeFileSafe(join(outputPath, 'Cargo.toml'), rootCargo, result);
    await writeFileSafe(join(outputPath, 'src', 'lib.rs'), `//! ${unit.name}\n`, result);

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
    const rootDeps = formatRustDependencies(rootUnit, outputPath, outputPath, compilationUnits, projectName);
    rootCargo += `
[package]
name = "${projectName}"
version = "0.1.0"
edition.workspace = true

[dependencies]
${rootDeps ? `${rootDeps}\n` : ''}`;
    await mkdirSafe(join(outputPath, 'src'), result);
    await writeFileSafe(join(outputPath, 'src', 'lib.rs'), `//! ${rootUnit.name}\n`, result);
  }

  await writeFileSafe(join(outputPath, 'Cargo.toml'), rootCargo, result);

  // Per-unit crate scaffolding
  for (const unit of subUnits) {
    const normalizedPath = normalizeTargetPath(unit.targetPath);
    const cratePath = join(outputPath, normalizedPath);
    await mkdirSafe(cratePath, result);
    await mkdirSafe(join(cratePath, 'src'), result);

    const deps = formatRustDependencies(unit, cratePath, outputPath, compilationUnits, projectName);
    const crateName = basename(normalizedPath);
    const crateCargo = `[package]
name = "${crateName}"
version = "0.1.0"
edition.workspace = true

[dependencies]
${deps ? `${deps}\n` : ''}`;
    await writeFileSafe(join(cratePath, 'Cargo.toml'), crateCargo, result);
    await writeFileSafe(join(cratePath, 'src', 'lib.rs'), `//! ${unit.name}\n`, result);

    logger.debug(`Scaffolded Rust crate: ${normalizedPath} (${unit.name})`);
  }
}

function formatRustDependencies(
  unit: CompilationUnit,
  cratePath: string,
  outputPath: string,
  compilationUnits: CompilationUnit[],
  projectName: string,
): string {
  return unit.dependsOn
    .map(depId => {
      const dep = compilationUnits.find(u => u.id === depId);
      if (!dep || dep.id === unit.id) return '';
      const depNormalized = normalizeTargetPath(dep.targetPath);
      const depCrateName = resolveUnitName(dep.targetPath, projectName);
      const relPath = toPosixPath(relative(cratePath, join(outputPath, depNormalized)));
      return `${depCrateName} = { path = "${relPath || '.'}" }`;
    })
    .filter(Boolean)
    .join('\n');
}

async function scaffoldCSharp(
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
    // Root solution file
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
    await writeFileSafe(join(outputPath, `${projectName}.sln`), sln, result);
  }

  for (const unit of compilationUnits) {
    const normalizedPath = normalizeTargetPath(unit.targetPath);
    const projPath = normalizedPath === '.' ? outputPath : join(outputPath, normalizedPath);
    await mkdirSafe(projPath, result);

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
    await writeFileSafe(join(projPath, `${projName}.csproj`), csproj, result);

    logger.debug(`Scaffolded C# project: ${normalizedPath} (${unit.name})`);
  }
}

async function scaffoldGo(
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
): Promise<void> {
  const { outputPath, compilationUnits, projectName } = options;

  // Root go.mod
  const goMod = `module ${projectName}

go 1.23
`;
  await writeFileSafe(join(outputPath, 'go.mod'), goMod, result);

  for (const unit of compilationUnits) {
    const normalizedPath = normalizeTargetPath(unit.targetPath);
    if (normalizedPath !== '.') {
      const pkgPath = join(outputPath, normalizedPath);
      await mkdirSafe(pkgPath, result);
    }

    logger.debug(`Scaffolded Go package directory: ${normalizedPath} (${unit.name})`);
  }
}

async function scaffoldTypeScript(
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
): Promise<void> {
  const { outputPath, compilationUnits, projectName } = options;

  const rootUnits = compilationUnits.filter(u => isRootTargetPath(u.targetPath));
  const subUnits = compilationUnits.filter(u => !isRootTargetPath(u.targetPath));

  if (subUnits.length === 0) {
    const rootUnit = rootUnits[0];
    if (!rootUnit) return;
    // Single-unit TypeScript project at repository root
    await mkdirSafe(join(outputPath, 'src'), result);

    const rootPkg = JSON.stringify({
      name: projectName,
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
    await writeFileSafe(join(outputPath, 'package.json'), rootPkg, result);

    const rootTsConfig = JSON.stringify({
      compilerOptions: {
        ...BASE_TS_COMPILER_OPTIONS,
        rootDir: 'src',
        outDir: 'dist',
      },
      include: ['src'],
    }, null, 2) + '\n';
    await writeFileSafe(join(outputPath, 'tsconfig.json'), rootTsConfig, result);

    logger.debug(`Scaffolded single-unit TypeScript package at root (${rootUnit.name})`);
    return;
  }

  const workspacePaths = [...new Set(subUnits.map(u => normalizeTargetPath(u.targetPath)))];

  // Root package.json (workspace)
  const rootPkg = JSON.stringify({
    name: projectName,
    private: true,
    type: 'module',
    workspaces: workspacePaths,
    scripts: {
      build: 'tsc -b',
      test: 'vitest run',
    },
  }, null, 2) + '\n';
  await writeFileSafe(join(outputPath, 'package.json'), rootPkg, result);

  const hasRootUnit = rootUnits.length > 0;
  if (hasRootUnit) {
    await mkdirSafe(join(outputPath, 'src'), result);
  }

  // Root tsconfig.json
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
  await writeFileSafe(join(outputPath, 'tsconfig.json'), rootTsConfig, result);

  for (const unit of subUnits) {
    const normalizedPath = normalizeTargetPath(unit.targetPath);
    const pkgPath = join(outputPath, normalizedPath);
    await mkdirSafe(pkgPath, result);
    await mkdirSafe(join(pkgPath, 'src'), result);

    const pkgName = basename(normalizedPath);
    const resolvedDeps = unit.dependsOn
      .map(depId => compilationUnits.find(u => u.id === depId))
      .filter((dep): dep is CompilationUnit =>
        dep !== undefined && dep.id !== unit.id && !isRootTargetPath(dep.targetPath),
      );

    const dependencies = Object.fromEntries(
      resolvedDeps.map(dep => [
        `@${projectName}/${basename(normalizeTargetPath(dep.targetPath))}`,
        'workspace:*',
      ]),
    );

    const pkg = JSON.stringify({
      name: `@${projectName}/${pkgName}`,
      version: '0.1.0',
      type: 'module',
      main: 'dist/index.js',
      types: 'dist/index.d.ts',
      scripts: {
        build: 'tsc -b',
      },
      dependencies,
    }, null, 2) + '\n';
    await writeFileSafe(join(pkgPath, 'package.json'), pkg, result);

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
    await writeFileSafe(join(pkgPath, 'tsconfig.json'), pkgTsConfig, result);

    logger.debug(`Scaffolded TypeScript package: ${normalizedPath} (${unit.name})`);
  }
}

async function scaffoldGeneric(
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
): Promise<void> {
  const { outputPath, compilationUnits } = options;

  for (const unit of compilationUnits) {
    const normalizedPath = normalizeTargetPath(unit.targetPath);
    const unitPath = normalizedPath === '.' ? outputPath : join(outputPath, normalizedPath);
    await mkdirSafe(unitPath, result);

    const readme = `# ${unit.name}

Compilation unit \`${unit.id}\`.

## Dependencies

${unit.dependsOn.length > 0 ? unit.dependsOn.map(d => `- ${d}`).join('\n') : 'None'}

## Source Files

${unit.sourceFiles.length} source file(s) assigned to this unit.
`;
    await writeFileSafe(join(unitPath, 'README.md'), readme, result);

    logger.debug(`Scaffolded generic unit: ${normalizedPath} (${unit.name})`);
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function normalizeTargetPath(targetPath: string): string {
  const cleaned = targetPath.replace(/\\/g, '/').trim();
  const normalized = posix.normalize(cleaned).replace(/\/+$/, '');
  return normalized === '' ? '.' : normalized;
}

function isRootTargetPath(targetPath: string): boolean {
  return normalizeTargetPath(targetPath) === '.';
}

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

function resolveUnitName(targetPath: string, projectName: string): string {
  const normalized = normalizeTargetPath(targetPath);
  return normalized === '.' ? projectName : basename(normalized);
}

async function writeFileSafe(
  filePath: string,
  content: string,
  result: ScaffoldResult,
): Promise<void> {
  if (await fileExists(filePath)) {
    result.filesSkipped++;
    return;
  }
  await writeFile(filePath, content, 'utf-8');
  result.filesCreated++;
}

async function mkdirSafe(dirPath: string, result: ScaffoldResult): Promise<void> {
  if (await fileExists(dirPath)) return;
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
