import { resolveManifestFormat } from './metadata.js';
import type { LanguagePackMetadata } from './types.js';

export function findManifestDependencyLine(
  path: string, content: string, name: string, pack?: Pick<LanguagePackMetadata, 'manifestFormats'>,
): number | undefined {
  const format = resolveManifestFormat(path, pack);
  if (format?.declaresDependency?.(content, name) === false) return undefined;

  // Unknown or malformed manifest formats retain a conservative token scan.
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:^|[\\s("',:>])${escaped}(?:[\\s)"',;=<>!~/@]|$)`, 'i');
  for (const [index, raw] of content.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line && !line.startsWith('#') && !line.startsWith('//') && pattern.test(line)) return index + 1;
  }
  return undefined;
}
