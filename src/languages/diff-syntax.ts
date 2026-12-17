import { BUILT_IN_LANGUAGE_METADATA, getSourceFilePacks, isPackSourceFile, type SourceFilePack } from './metadata.js';
import type { LanguagePackMetadata } from './types.js';

export type DiffSyntaxPack = Pick<LanguagePackMetadata, 'testPathPatterns' | 'lintSuppression'> & SourceFilePack;

const conventionalTestPath = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[^/]+$/i;

export function isTestFilePath(path: string, extra?: readonly RegExp[], pack?: DiffSyntaxPack): boolean {
  if (!path || path === '/dev/null') return false;
  return conventionalTestPath.test(path) || (extra?.some((pattern) => pattern.test(path)) ?? false)
    || (pack?.testPathPatterns?.some((pattern) => pattern.test(path)) ?? false)
    || BUILT_IN_LANGUAGE_METADATA.some((candidate) => candidate.testPathPatterns?.some((pattern) => pattern.test(path)));
}

export function isLintSuppression(line: string, path: string, pack?: DiffSyntaxPack): boolean {
  const builtIns = getSourceFilePacks(path);
  const useSupplied = pack && (!pack.sourceExtension || !builtIns.length || isPackSourceFile(pack, path));
  return (useSupplied && pack.lintSuppression?.test(line) === true)
    || (builtIns.length ? builtIns : pack ? [] : BUILT_IN_LANGUAGE_METADATA)
      .some((candidate) => candidate.lintSuppression?.test(line));
}

export const unambiguousLineComment =
  /^\s*(?:\/\/(?!.*(?:\/\*|\*\/))|#(?![![])(?!(?:include|define|if|ifdef|ifndef|else|elif|endif|pragma|error|undef|line|warning)\b))/;
export const ambiguousMultilineSyntax = /\/\*|\*\/|"""|'''|`|r#*"|<!--|-->|\\$/;

export function isCommentOnlyLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('//')) return true;
  if (trimmed.startsWith('/*')) {
    const closeIdx = trimmed.indexOf('*/', 2);
    return closeIdx === -1 || trimmed.slice(closeIdx + 2).trim().length === 0;
  }
  if (trimmed === '*' || trimmed.startsWith('* ') || trimmed.startsWith('*\t') || trimmed === '*/') return true;
  return trimmed.startsWith('#') && !/^#(?:!|\[|[A-Za-z])/.test(trimmed);
}

export type DeclarationSymbolPack = SourceFilePack & Pick<LanguagePackMetadata, 'extractDeclarationSymbol'>;

export function declarationSymbolExtractor(path: string, pack?: DeclarationSymbolPack): DeclarationSymbolPack['extractDeclarationSymbol'] {
  if (pack && isPackSourceFile(pack, path)) return pack.extractDeclarationSymbol;
  const extractors = new Set(getSourceFilePacks(path).flatMap((candidate) =>
    candidate.extractDeclarationSymbol ? [candidate.extractDeclarationSymbol] : [],
  ));
  // Shared suffixes are usable only when the packs agree on the parser.
  return extractors.size === 1 ? extractors.values().next().value : undefined;
}
