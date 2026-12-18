import { BUILT_IN_LANGUAGE_METADATA } from './metadata.js';
import type { LanguagePackMetadata, SourceDirectiveAnalyzer } from './types.js';

export function sourceDirectiveAnalyzers(pack: Pick<LanguagePackMetadata, 'sourceDirectiveAnalyzer'>): readonly SourceDirectiveAnalyzer[] {
  const analyzers = new Map<string, SourceDirectiveAnalyzer>();
  for (const { sourceDirectiveAnalyzer } of [...BUILT_IN_LANGUAGE_METADATA, pack]) {
    if (sourceDirectiveAnalyzer) analyzers.set(sourceDirectiveAnalyzer.id, sourceDirectiveAnalyzer);
  }
  return [...analyzers.values()];
}
