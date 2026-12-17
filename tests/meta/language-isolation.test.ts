import { parse } from '@babel/parser';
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
  const { comments } = parse(source, { sourceType: 'unambiguous', plugins: ['typescript'] });
  let cursor = 0;
  const parts: string[] = [];
  for (const comment of comments ?? []) {
    if (comment.start == null || comment.end == null) continue;
    parts.push(source.slice(cursor, comment.start), source.slice(comment.start, comment.end).replace(/[^\n]/g, ' '));
    cursor = comment.end;
  }
  parts.push(source.slice(cursor));
  return parts.join('');
}

describe('language pack isolation boundaries', () => {
  it('keeps migration consumers free of language-ID checks and toolchain conventions', async () => {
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
      {
        label: 'toolchain manifests, lockfiles, commands, or source syntax',
        re: /\b(?:cargo(?:\\?\.toml|\\?\.lock|\s+(?:build|test|clippy|check))|package-lock\\?\.json|package\\?\.json|pnpm-lock\\?\.yaml|pyproject\\?\.toml|tsconfig\\?\.json|go\\?\.(?:mod|sum)|node_modules|__pycache__|pytest|dotnet\s+(?:build|test)|eslint-disable|cdylib)\b|\bpub\(crate\)|\b(?:lib|mod|main)\\?\.rs\b|\b__init__\\?\.py\b/gi,
      },
      {
        label: 'direct import of a pack implementation',
        re: /['"][^'"]*\/languages\/(?:packs\/|wiring\/|api-syntax\.js|manifest-formats\.js|symbol-patterns\.js|test-reporters\.js|rust-module-sync\.js)/g,
      },
    ];

    const files = (
      await Promise.all(['analysis', 'agents', 'pipeline', 'policy', 'spec', 'verification', 'workspace']
        .map((dir) => sourceFiles(join(src, dir))))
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
