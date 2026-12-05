/**
 * Language-specific `.gitignore` templates for AAMF-generated output repos.
 *
 * Thin facade over the authoritative Language Pack metadata registry
 * (`src/languages/metadata.ts`).
 */

import { renderGitignoreForLanguage } from '../languages/metadata.js';
import type { LanguagePackOverrides } from '../languages/types.js';

/**
 * Returns a `.gitignore` body for the given target language.
 * Falls back to the common OS/editor rules when the language is unknown.
 */
export function gitignoreForLanguage(
  language: string,
  customPacks?: LanguagePackOverrides,
): string {
  return renderGitignoreForLanguage(language, customPacks);
}
