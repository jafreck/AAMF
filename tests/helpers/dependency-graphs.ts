import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parse as parseToml } from '@iarna/toml';
import { readManifestDependencyEvidence, resolveLocalManifestDependency } from '../../src/languages/manifest-policy.js';
import type { SandboxExecRequest, SandboxExecResult } from '../../src/spec/contracts.js';

export const replayDependencyGraphCommand = 'fixture-resolved-dependency-graph';

/** Machine output from replay fixtures that intentionally model only workspace-local Rust packages. */
export async function replayWorkspaceDependencyGraph(
  request: SandboxExecRequest, units: readonly string[],
): Promise<SandboxExecResult | undefined> {
  if (request.command !== replayDependencyGraphCommand) return undefined;
  const projectManifests = [...new Set(units.map(unit => unit === '.' ? 'Cargo.toml' : `${unit}/Cargo.toml`))];
  const manifests = [...new Set(['Cargo.toml', ...projectManifests])];
  const packages = await Promise.all(projectManifests.map(async manifestPath => {
    const text = await readFile(join(request.cwd, manifestPath), 'utf8');
    const manifest = parseToml(text) as { package?: { name?: string; version?: string } };
    const evidence = readManifestDependencyEvidence(manifestPath, text);
    if (evidence.status !== 'available') throw new Error(`Invalid replay manifest: ${manifestPath}`);
    const dependencies = evidence.dependencies.map(dep => {
      const path = dep.source === 'local' ? resolveLocalManifestDependency(manifestPath, dep.localPath) : undefined;
      const target = path && (path === '.' ? 'Cargo.toml' : `${path}/Cargo.toml`);
      if (!target || !projectManifests.includes(target)) {
        throw new Error(`Replay graph has no fixture for '${dep.name}' from ${manifestPath}`);
      }
      return target;
    });
    return {
      id: manifestPath, name: manifest.package?.name ?? basename(manifestPath.split('/Cargo.toml')[0]!),
      version: manifest.package?.version ?? '0.0.0', manifestPath, dependencies,
    };
  }));
  if (!projectManifests.includes('Cargo.toml')) packages.push({
    id: 'Cargo.toml', name: 'replay-workspace', version: '0.0.0', manifestPath: 'Cargo.toml', dependencies: [],
  });
  const stdout = JSON.stringify({
    schemaVersion: 1, complete: true, roots: manifests, manifests, packages,
    treeOid: request.env?.['AAMF_DEPENDENCY_TREE_OID'],
    profileId: request.env?.['AAMF_DEPENDENCY_PROFILE_ID'],
    lockDigest: request.env?.['AAMF_DEPENDENCY_LOCK_DIGEST'],
  });
  return { exitCode: 0, stdout, stderr: '', durationMs: 1, timedOut: false };
}
