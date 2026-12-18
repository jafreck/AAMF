import { realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { parse as parseToml } from '@iarna/toml';
import { z } from 'zod';
import { findCargoSubcommand, parseSimpleShellCommand } from '../lint-policy.js';
import type { LanguageDependencyGraphProvider, ResolvedDependencyNode } from '../types.js';

const nonempty = z.string().trim().min(1);
const identity = z.object({ name: nonempty, version: nonempty });
const cargoMetadata = z.object({
  version: z.literal(1),
  workspace_root: nonempty,
  workspace_members: z.array(nonempty).nonempty(),
  packages: z.array(identity.extend({ id: nonempty, source: nonempty.nullable(), manifest_path: nonempty })).nonempty(),
  resolve: z.object({
    nodes: z.array(z.object({
      id: nonempty,
      dependencies: z.array(nonempty),
      deps: z.array(z.object({ pkg: nonempty })),
    })).nonempty(),
  }),
});

const cargoLock = z.object({
  version: z.union([z.literal(3), z.literal(4)]),
  package: z.array(identity.extend({ source: nonempty.optional() })).nonempty(),
});

const sameSet = (left: ReadonlySet<string>, right: ReadonlySet<string>) =>
  left.size === right.size && [...left].every((item) => right.has(item));

function requireGraph(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

function cargoCommand(commands: readonly string[]): string {
  const toolchains = new Set<string>();
  for (const command of commands) {
    // The full-feature, unfiltered graph covers package/feature/target selections, not wrappers or alternate resolution inputs.
    const tokens = parseSimpleShellCommand(command);
    const invocation = tokens && ['build', 'check', 'clippy', 'test'].map(kind => findCargoSubcommand(tokens, kind)).find(Boolean);
    const useAnalyzer = 'the command profile uses a nonstandard Cargo invocation; configure a dependency graph analyzer';
    requireGraph(tokens && invocation && invocation.cargoIndex === 0 && tokens[0]?.value === 'cargo'
      && tokens.every(token => /^[\w.,=:+/@% -]+$/.test(token.value)), useAnalyzer);
    const cargoArgs = tokens.slice(invocation.subcommandIndex + 1, invocation.dashDashIndex < 0 ? undefined : invocation.dashDashIndex);
    requireGraph(!cargoArgs.some(arg => /^(?:--(?:manifest-path|lockfile-path|config)(?:=|$)|-[CZ])/.test(arg.value)), useAnalyzer);
    toolchains.add(invocation.subcommandIndex === 2 ? tokens[1]!.value : '');
  }
  requireGraph(toolchains.size <= 1, 'profile commands select different Cargo toolchains; configure a dependency graph analyzer');
  const toolchain = [...toolchains][0];
  return `cargo${toolchain ? ` ${toolchain}` : ''} metadata --locked --offline --format-version 1 --all-features`;
}

const packageKey = (pkg: { name: string; version: string; source?: string | null }) =>
  JSON.stringify([pkg.name, pkg.version, pkg.source ?? null]);

export const cargoDependencyGraph: LanguageDependencyGraphProvider = {
  id: 'cargo-metadata',
  async prepare({ worktreeRoot, commands, lockPaths, hasTrackedFile, readTrackedFile }) {
    const lock = await readTrackedFile('Cargo.lock');
    requireGraph(hasTrackedFile('Cargo.toml') && lock !== undefined,
      'the candidate needs tracked root Cargo.toml and Cargo.lock for locked Cargo metadata');
    requireGraph(lockPaths.every(path => path === 'Cargo.lock'),
      'the candidate has additional lockfiles; configure a dependency graph analyzer for additional build roots');
    const command = cargoCommand(commands);
    const locked = cargoLock.parse(parseToml(lock));
    const lockIds = new Set(locked.package.map(packageKey));
    return {
      command,
      async read(output) {
        const report = cargoMetadata.parse(output);
        requireGraph(isAbsolute(report.workspace_root) && await realpath(report.workspace_root) === worktreeRoot,
          'Cargo metadata belongs to a different workspace');
        // Corroborate full package identities against the immutable lock, not just tool exit status or direct manifest names.
        const packageIds = new Set(report.packages.map(packageKey));
        requireGraph(lockIds.size === locked.package.length && packageIds.size === report.packages.length && sameSet(lockIds, packageIds),
          'Cargo metadata package identities disagree with the candidate Cargo.lock');
        const edges = new Map(report.resolve.nodes.map(item => [item.id, item]));
        requireGraph(edges.size === report.resolve.nodes.length && report.packages.length === edges.size,
          'Cargo metadata has incomplete or duplicate resolution nodes');
        const manifests = new Set<string>(['Cargo.toml']);
        const packages: ResolvedDependencyNode[] = [];
        for (const pkg of report.packages) {
          const resolved = edges.get(pkg.id);
          requireGraph(resolved && sameSet(new Set(resolved.dependencies), new Set(resolved.deps.map(dep => dep.pkg))),
            `Cargo metadata has missing or inconsistent edges for '${pkg.name}'`);
          const base = { name: pkg.name, version: pkg.version, id: pkg.id, dependencies: resolved.dependencies };
          if (pkg.source !== null) {
            packages.push({ ...base, source: pkg.source });
            continue;
          }
          requireGraph(isAbsolute(pkg.manifest_path), 'Cargo metadata contains a nonabsolute local manifest path');
          const manifestPath = relative(worktreeRoot, await realpath(pkg.manifest_path)).split(sep).join('/');
          requireGraph(basename(manifestPath) === 'Cargo.toml' && hasTrackedFile(manifestPath),
            `Cargo path dependency '${pkg.name}' is not bound to a tracked candidate manifest`);
          manifests.add(manifestPath);
          packages.push({ ...base, manifestPath });
        }
        return { roots: report.workspace_members, packages, manifests: [...manifests] };
      },
    };
  },
};
