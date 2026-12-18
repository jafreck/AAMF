import { posix } from 'node:path';
import type { LanguageBarrelWiringMergeFn, ModulePathCandidates } from '../types.js';

export function appendLines(existingContent: string, linesToAppend: readonly string[]): string {
  if (linesToAppend.length === 0) return existingContent;
  const sep = existingContent.length > 0 && !existingContent.endsWith('\n') ? '\n' : '';
  return `${existingContent}${sep}${linesToAppend.join('\n')}\n`;
}

export function normalizeGenericLine(line: string): string {
  return line.trim().replace(/\s+/g, ' ');
}

export const mergeGenericBarrelWiring: LanguageBarrelWiringMergeFn = ({ existingContent, modules, exports }) => {
  const seen = new Set(existingContent.split(/\r?\n/).map(normalizeGenericLine));
  const lines: string[] = [];
  for (const entry of exports) {
    const normalized = normalizeGenericLine(entry);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    lines.push(entry.trim());
  }
  return {
    content: appendLines(existingContent, lines),
    changed: lines.length > 0,
    warnings: modules.length > 0 ? [`Module declarations are unsupported: ${modules.join(', ')}`] : [],
  };
};

export function normalizeCandidatePath(p: string): string {
  return posix.normalize(p.replaceAll('\\', '/')).replace(/^\.\//, '').replace(/\/+$/, '');
}

export function splitAtDepthZero(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | undefined;
  let current = '';

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < input.length) {
        current += input[i + 1]!;
        i++;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      // Avoid confusing Rust lifetimes ('a) inside splitAtDepthZero: only treat ' as quote when it closes a char/string literal
      if (ch === "'") {
        const next = input[i + 1];
        if (next === '\\') {
          quote = "'";
          current += ch;
          continue;
        }
        const cp = input.codePointAt(i + 1);
        const step = cp !== undefined && cp > 0xffff ? 2 : 1;
        if (cp !== undefined && input[i + 1 + step] === "'") {
          current += input.slice(i, i + 2 + step);
          i += 1 + step;
          continue;
        }
        // Check if this looks like a TS/Py single-quoted string literal (contains matching ' before newline)
        const closingSingle = input.indexOf("'", i + 1);
        const nextNl = input.indexOf('\n', i + 1);
        if (closingSingle > i && (nextNl === -1 || closingSingle < nextNl) && !/^[A-Za-z_][A-Za-z0-9_]*[\s,>)\]:;+]/.test(input.slice(i + 1))) {
          quote = "'";
          current += ch;
          continue;
        }
        current += ch;
        continue;
      }
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);

    if (ch === delimiter && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

/**
 * Generic fallback resolver mapping a raw `wiringDelta.modules` reference to
 * candidate file and directory paths under `prefixBases` for languages without
 * a custom `LanguagePack.resolveModuleCandidates` hook.
 */
export function resolveGenericModuleCandidates(
  sourceExtension: string,
  rawModule: string,
  prefixBases: readonly string[],
): ModulePathCandidates | undefined {
  const extRe = new RegExp(`${sourceExtension.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  const cleaned = rawModule
    .trim()
    .replace(/^from\s+\.\s+import\s+/, '')
    .replace(/^import\s+/, '')
    .replaceAll('\\', '/')
    .replace(/^\.+\/?/, '')
    .replace(extRe, '')
    .trim();
  if (!cleaned) return undefined;
  const relMod = cleaned.replaceAll('::', '/').replaceAll('.', '/');
  const exact: string[] = [];
  const dirs: string[] = [];
  for (const base of prefixBases) {
    const joinBase = (sub: string) => (base ? `${base}/${sub}` : sub);
    exact.push(normalizeCandidatePath(joinBase(`${relMod}${sourceExtension}`)));
    dirs.push(normalizeCandidatePath(joinBase(relMod)));
  }
  return { exact, dirs };
}
