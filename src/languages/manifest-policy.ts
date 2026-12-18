import { posix } from 'node:path';
import { generatedLockfileNames, resolveManifestFormat } from './metadata.js';
import { goWorkspaceManifest, mavenManifest, msbuildManifest } from './manifest-formats.js';
import type { LanguagePackMetadata, ManifestDependencyEvidence } from './types.js';

const msbuildProjects = new Set(['.csproj', '.fsproj', '.vbproj']);

/** Resolve a declared local dependency relative to its manifest without consulting the host filesystem. */
export function resolveLocalManifestDependency(path: string, localPath: string): string | undefined {
  const declared = localPath.replaceAll('\\', '/');
  if (!declared.trim() || posix.isAbsolute(declared) || /^(?:~|[A-Za-z]:)/.test(declared)
    || Array.from(declared).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return undefined;
  const resolved = posix.join(posix.dirname(path.replaceAll('\\', '/')), declared);
  return resolved === '..' || resolved.startsWith('../') || posix.isAbsolute(resolved) ? undefined : resolved;
}

export function readManifestDependencyEvidence(
  path: string, content: string, pack?: Pick<LanguagePackMetadata, 'manifestFormats'>,
): ManifestDependencyEvidence {
  const base = posix.basename(path.replaceAll('\\', '/')).toLowerCase();
  const extension = posix.extname(base);
  const format = resolveManifestFormat(path, pack)
    ?? (base === 'pom.xml' ? mavenManifest : undefined)
    ?? (base === 'go.work' ? goWorkspaceManifest : undefined)
    ?? (msbuildProjects.has(extension) ? msbuildManifest : undefined);
  if (format?.dependencyEvidence) return format.dependencyEvidence(content);
  if (base === 'tsconfig.json' || extension === '.sln' || base === 'go.work.sum'
    || generatedLockfileNames(pack).some((name) => name.toLowerCase() === base)) {
    return { status: 'not-applicable' };
  }
  return { status: 'unavailable', reason: `no dependency parser for '${format?.name ?? base}'` };
}
