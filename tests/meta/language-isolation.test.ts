import { readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listBuiltInLanguageIds } from '../../src/languages/index.js';

const src = resolve(import.meta.dirname, '../../src');

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const full = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(full) : entry.name.endsWith('.ts') ? [full] : [];
  }));
  return files.flat().sort();
}

function stripComments(source: string): string {
  let out = '';
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < len) {
          out += source[i]! + source[i + 1]!;
          i += 2;
        } else {
          out += source[i]!;
          i++;
        }
      }
      if (i < len) {
        out += source[i]!;
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

describe('language pack isolation boundaries', () => {
  it('keeps src/pipeline/ and src/policy/ free of hardcoded language-ID comparisons', async () => {
    // Include canonical built-in IDs longer than 1 char plus common aliases (single-char IDs like 'c'/'r' are matched only on pack/language identifiers below)
    const langNames = [
      ...listBuiltInLanguageIds().filter((id) => id.length > 1),
      'golang',
      'objc',
      'c++',
      'c#',
    ].map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const langAlternation = langNames.join('|');
    const allLangAlternation = [
      ...listBuiltInLanguageIds(),
      'golang',
      'objc',
      'c++',
      'c#',
    ]
      .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|');

    const forbiddenPatterns: readonly { readonly label: string; readonly re: RegExp }[] = [
      {
        label: 'direct language-ID equality/switch/membership check',
        re: new RegExp(
          `(?:===|!==|case\\s+|\\.includes\\(\\s*|\\.has\\(\\s*)['"](?:${langAlternation})['"]`,
          'g',
        ),
      },
      {
        label: 'reverse language-ID equality check',
        re: new RegExp(`['"](?:${langAlternation})['"]\\s*(?:===|!==)`, 'g'),
      },
      {
        label: 'language-ID collection literal (Set/Array)',
        re: new RegExp(
          `(?:new\\s+Set\\s*\\(\\s*)?\\[\\s*['"](?:${langAlternation})['"](?:\\s*,\\s*['"](?:${langAlternation})['"])+\\s*\\]`,
          'g',
        ),
      },
      {
        label: 'pack.id / languagePack.id / languageId comparison against literal',
        re: new RegExp(
          `\\b(?:(?:language)?[Pp]ack\\.id|languageId|target\\.language)\\s*(?:===|!==)\\s*['"](?:${allLangAlternation})['"]`,
          'g',
        ),
      },
      {
        label: 'hardcoded language-keyed lookup table',
        re: new RegExp(
          `\\b(?:typescript|javascript|python|rust|csharp|golang)\\s*:\\s*\\[\\s*['"]`,
          'g',
        ),
      },
    ];

    const files = (
      await Promise.all(['pipeline', 'policy'].map((dir) => sourceFiles(join(src, dir))))
    ).flat();

    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(src, file);
      const code = stripComments(await readFile(file, 'utf8'));
      for (const { label, re } of forbiddenPatterns) {
        re.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = re.exec(code)) !== null) {
          const line = code.slice(0, match.index).split('\n').length;
          violations.push(`${rel}:${line} (${label}): ${match[0]}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('keeps every file in src/languages/ strictly under 650 lines', async () => {
    const files = await sourceFiles(join(src, 'languages'));
    const oversized: string[] = [];
    for (const file of files) {
      const rel = relative(src, file);
      const lineCount = (await readFile(file, 'utf8')).split('\n').length;
      if (lineCount >= 650) {
        oversized.push(`${rel}: ${lineCount} lines`);
      }
    }
    expect(oversized).toEqual([]);
  });
});
