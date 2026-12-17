/**
 * Built-in target repository scaffolders registered on Language Packs.
 *
 * All scaffolders are idempotent: existing files are never overwritten.
 *
 * @module languages/scaffolders
 */

import { basename, join, posix, relative } from 'node:path';
import { NODE_TEST_REPORTER, NODE_TEST_REPORTER_PATH } from './node-test-reporter.js';
import { mkdir, writeFile } from 'node:fs/promises';
import type { CompilationUnitSpec } from '../spec/contracts.js';
import type { Logger } from '../logging/logger.js';
import { fileExists } from '../util/fs.js';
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
    await mkdirSafe(join(outputPath, 'src'), result);

    const rootPkgName = packageNames.get(unit.id) ?? resolveRustPackageName(unit, projectName);
    const rootCargo = `[package]
name = "${rootPkgName}"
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
    await mkdirSafe(join(outputPath, 'src'), result);
    await writeFileSafe(join(outputPath, 'src', 'lib.rs'), `//! ${rootUnit.name}\n`, result);
  }

  await writeFileSafe(join(outputPath, 'Cargo.toml'), rootCargo, result);

  for (const unit of subUnits) {
    const normalizedPath = normalizeTargetPath(unit.targetPath);
    const cratePath = join(outputPath, normalizedPath);
    await mkdirSafe(cratePath, result);
    await mkdirSafe(join(cratePath, 'src'), result);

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
    await writeFileSafe(join(cratePath, 'Cargo.toml'), crateCargo, result);
    await writeFileSafe(join(cratePath, 'src', 'lib.rs'), `//! ${unit.name}\n`, result);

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

export async function scaffoldGo(
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
): Promise<void> {
  const { outputPath, compilationUnits, projectName } = options;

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
    await mkdirSafe(join(outputPath, 'src'), result);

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
  await writeFileSafe(join(outputPath, 'package.json'), rootPkg, result);

  const hasRootUnit = rootUnits.length > 0;
  if (hasRootUnit) {
    await mkdirSafe(join(outputPath, 'src'), result);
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
  await writeFileSafe(join(outputPath, 'tsconfig.json'), rootTsConfig, result);

  for (const unit of subUnits) {
    const normalizedPath = normalizeTargetPath(unit.targetPath);
    const pkgPath = join(outputPath, normalizedPath);
    await mkdirSafe(pkgPath, result);
    await mkdirSafe(join(pkgPath, 'src'), result);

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

async function scaffoldJavaScript(
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
): Promise<void> {
  const { outputPath, compilationUnits, projectName } = options;
  const names = buildNpmPackageNameMap(compilationUnits, projectName);
  const rootUnit = compilationUnits.find(u => isRootTargetPath(u.targetPath));
  const subUnits = compilationUnits.filter(u => !isRootTargetPath(u.targetPath));
  if (!rootUnit && subUnits.length === 0) return;

  const workspaces = [...new Set(subUnits.map(u => normalizeTargetPath(u.targetPath)))];
  const entrypoint = { main: 'src/index.js', exports: './src/index.js' };
  const checkEntry = 'node --check src/index.js';
  const reporterPath = join(outputPath, NODE_TEST_REPORTER_PATH);
  const testCommand = (dir: string) => `node --test --test-reporter=./${relative(dir, reporterPath).replaceAll('\\', '/')}`;
  const workspaceBuild = 'npm run build --workspaces --if-present';
  const build = [rootUnit ? checkEntry : '', workspaces.length ? workspaceBuild : ''].filter(Boolean).join(' && ');
  const workspaceLint = 'npm run lint --workspaces --if-present';
  const lint = [rootUnit ? checkEntry : '', workspaces.length ? workspaceLint : ''].filter(Boolean).join(' && ');
  const writePackage = async (dir: string, pkg: object): Promise<void> => {
    await writeFileSafe(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, result);
  };
  const writeEntry = async (dir: string): Promise<void> => {
    await mkdirSafe(join(dir, 'src'), result);
    await writeFileSafe(join(dir, 'src', 'index.js'), '', result);
  };
  const defaults = { version: '0.1.0', type: 'module' };
  await writeFileSafe(reporterPath, NODE_TEST_REPORTER, result);
  await writePackage(outputPath, {
    name: (rootUnit && names.get(rootUnit.id)) || sanitizeNpmNameSegment(projectName, 'project'),
    ...defaults,
    private: true,
    ...(rootUnit ? entrypoint : {}),
    ...(workspaces.length ? { workspaces } : {}),
    scripts: { build, lint, test: testCommand(outputPath) },
  });
  if (rootUnit) await writeEntry(outputPath);

  for (const unit of subUnits) {
    const path = normalizeTargetPath(unit.targetPath);
    const dir = join(outputPath, path);
    await writeEntry(dir);
    const dependencies = Object.fromEntries(unit.dependsOn
      .map(id => subUnits.find(dep => dep.id === id && dep.id !== unit.id))
      .filter((dep): dep is CompilationUnitSpec => dep !== undefined)
      .map(dep => [names.get(dep.id) ?? resolveNpmPackageName(dep, projectName), '*']));
    await writePackage(dir, {
      name: names.get(unit.id) ?? resolveNpmPackageName(unit, projectName),
      ...defaults,
      ...entrypoint,
      scripts: { build: checkEntry, lint: checkEntry, test: testCommand(dir) },
      dependencies,
    });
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
  await writeFileSafe(join(outputPath, 'pyproject.toml'), pyproject, result);
  await mkdirSafe(join(outputPath, 'tests'), result);

  for (const unit of compilationUnits) {
    const normalizedPath = normalizeTargetPath(unit.targetPath);
    const unitPath = normalizedPath === '.' ? outputPath : join(outputPath, normalizedPath);
    await mkdirSafe(unitPath, result);
    if (normalizedPath !== '.') {
      await writeFileSafe(join(unitPath, '__init__.py'), `"""${unit.name}."""\n`, result);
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
