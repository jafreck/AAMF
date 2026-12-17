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

const declarationSymbol =
  /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:async|unsafe|const|default|export|static|extern\s+"[^"]+")\s+)*(?:fn|function|func|def|struct|enum|trait|interface|class|type|mod)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const constOrStaticSymbol =
  /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:const|static)\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::|=)/;
const implementationSymbol =
  /^\s*(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:<>]+?\s+for\s+)?(?:[A-Za-z_][A-Za-z0-9_]*::)*([A-Za-z_][A-Za-z0-9_]*)\b/;
const ignoredWords = new Set([
  'fn', 'mut', 'pub', 'const', 'static', 'type', 'struct', 'enum', 'trait', 'impl',
  'mod', 'use', 'let', 'var', 'def', 'class', 'func', 'function', 'interface', 'unsafe',
  'async', 'extern', 'return', 'if', 'else', 'for', 'while', 'match', 'self', 'Self',
  'crate', 'super', 'std', 'core', 'alloc',
  'of', 'in', 'as', 'is', 'to', 'by', 'the', 'and', 'or', 'new',
]);

export function extractDeclarationSymbol(line: string): string | undefined {
  if (isCommentOnlyLine(line)) return undefined;
  const content = line.replace(/^\s*\/\*[\s\S]*?\*\/\s*/, '');
  const symbol = (declarationSymbol.exec(content) ?? constOrStaticSymbol.exec(content) ?? implementationSymbol.exec(content))?.[1];
  return symbol && symbol.length >= 2 && !ignoredWords.has(symbol) ? symbol : undefined;
}
