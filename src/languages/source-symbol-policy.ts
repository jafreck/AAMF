import { getSourceFilePacks, isPackSourceFile, resolveLanguageMetadata } from './metadata.js';
import type { LanguagePackMetadata, LanguagePackOverrides } from './types.js';

export function createSourceConcurrencyMatcher(
  configuredLanguages: readonly string[], overrides?: LanguagePackOverrides,
): (text: string, path: string | null | undefined, indexedLanguage: string | undefined) => boolean {
  const configuredPacks = configuredLanguages.map((language) => resolveLanguageMetadata(language, overrides));
  const patternsByPack = new Map<string, readonly RegExp[]>();
  const patternsForPack = (pack: LanguagePackMetadata): readonly RegExp[] => {
    let patterns = patternsByPack.get(pack.id);
    if (!patterns) {
      patterns = (pack.policyPatterns?.sourceConcurrencyPatterns ?? []).map((pattern) => new RegExp(pattern));
      patternsByPack.set(pack.id, patterns);
    }
    return patterns;
  };
  const patternsByFile = new Map<string, readonly RegExp[]>();
  return (text, path, indexedLanguage) => {
    if (!indexedLanguage && !path) return false;
    const key = indexedLanguage ? `language:${indexedLanguage}` : `path:${path}`;
    let patterns = patternsByFile.get(key);
    if (!patterns) {
      const packs = indexedLanguage
        ? [resolveLanguageMetadata(indexedLanguage, overrides)]
        : configuredPacks.filter((pack) => isPackSourceFile(pack, path ?? ''));
      patterns = (packs.length ? packs : getSourceFilePacks(path ?? '')
        .map((pack) => resolveLanguageMetadata(pack.id, overrides))).flatMap(patternsForPack);
      patternsByFile.set(key, patterns);
    }
    return patterns.some((pattern) => pattern.test(text));
  };
}
