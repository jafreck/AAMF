import { access, readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listBuiltInLanguageIds } from '../../src/languages/index.js';

const repoRoot = resolve(import.meta.dirname, '../..');
const srcRoot = join(repoRoot, 'src');
const visualizerSrcRoot = join(repoRoot, 'visualizer', 'src');

async function listTsFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) return listTsFiles(full);
      return entry.name.endsWith('.ts') ? [full] : [];
    }),
  );
  return nested.flat().sort();
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  return text.split('\n').length;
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

describe('code quality anti-slop guardrails', () => {
  it('enforces production module size ceiling (< 900 lines) across src/ and visualizer/src/', async () => {
    const files = [
      ...(await listTsFiles(srcRoot)),
      ...(await listTsFiles(visualizerSrcRoot)),
    ];
    const oversized: string[] = [];
    for (const file of files) {
      const text = await readFile(file, 'utf8');
      const lines = countLines(text);
      if (lines >= 900) {
        oversized.push(`${relative(repoRoot, file)}: ${lines} lines`);
      }
    }
    expect(oversized).toEqual([]);
  });

  it('keeps visualizer client loader small (< 150 lines) with zero embedded JS serialization hacks', async () => {
    const clientPath = join(srcRoot, 'observability', 'visualizer-ui', 'client.ts');
    const text = await readFile(clientPath, 'utf8');
    const code = stripComments(text);

    expect(countLines(text)).toBeLessThan(150);
    expect(code).not.toContain('serializeConvergenceFunctions');
    expect(code).not.toMatch(/\.\s*toString\s*\(\s*\)/);
  });

  it('forbids unchecked parseJson<T> helpers and JSON.parse(...) as casts in src/workspace/', async () => {
    const files = await listTsFiles(join(srcRoot, 'workspace'));
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(repoRoot, file);
      const code = stripComments(await readFile(file, 'utf8'));
      if (/\bfunction\s+parseJson\s*</.test(code)) {
        violations.push(`${rel}: defines unchecked function parseJson<T>`);
      }
      const castRe = /JSON\.parse\s*\([\s\S]{0,160}?\)\s+as\s+[A-Za-z0-9_<{[(]/g;
      for (const match of code.matchAll(castRe)) {
        const line = code.slice(0, match.index ?? 0).split('\n').length;
        violations.push(`${rel}:${line}: unchecked JSON.parse(...) as cast`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('forbids silent .catch(() => ...) swallowing on materializeTreeToDir and candidate.restore in src/pipeline/', async () => {
    const files = await listTsFiles(join(srcRoot, 'pipeline'));
    const violations: string[] = [];
    const silentRestoreRe = /(?:materializeTreeToDir|candidate\.restore)\s*\([^;]*?\)\s*\.catch\s*\(\s*\(\s*\)\s*=>/g;
    for (const file of files) {
      const rel = relative(repoRoot, file);
      const code = stripComments(await readFile(file, 'utf8'));
      for (const match of code.matchAll(silentRestoreRe)) {
        const line = code.slice(0, match.index ?? 0).split('\n').length;
        violations.push(`${rel}:${line}: silent catch on workspace restore`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('forbids hardcoded target language-ID checks in src/pipeline/ and src/policy/', async () => {
    const langIds = [...listBuiltInLanguageIds(), 'golang', 'objc', 'c++', 'c#']
      .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const langAlt = langIds.join('|');
    const targetLangCheckRe = new RegExp(
      `\\b(?:target\\.language|languagePack\\.id|pack\\.id|languageId)\\s*(?:===|!==)\\s*['"](?:${langAlt})['"]`,
      'g',
    );
    const files = [
      ...(await listTsFiles(join(srcRoot, 'pipeline'))),
      ...(await listTsFiles(join(srcRoot, 'policy'))),
    ];
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(repoRoot, file);
      const code = stripComments(await readFile(file, 'utf8'));
      for (const match of code.matchAll(targetLangCheckRe)) {
        const line = code.slice(0, match.index ?? 0).split('\n').length;
        violations.push(`${rel}:${line}: ${match[0]}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('forbids Pick<PipelineContext, ...> anywhere in src/pipeline/', async () => {
    const files = await listTsFiles(join(srcRoot, 'pipeline'));
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(repoRoot, file);
      const code = stripComments(await readFile(file, 'utf8'));
      if (/\bPick\s*<\s*PipelineContext\s*,/.test(code)) {
        violations.push(`${rel}: uses Pick<PipelineContext, ...>`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('ensures every relative markdown file link in docs/architecture.md resolves on disk', async () => {
    const docPath = join(repoRoot, 'docs', 'architecture.md');
    const docDir = dirname(docPath);
    const markdown = await readFile(docPath, 'utf8');
    // Strip fenced code blocks before scanning markdown links.
    const withoutFences = markdown.replace(/```[\s\S]*?```/g, '');
    const linkRe = /\[[^\]]+\]\(([^)\s]+)\)/g;
    const broken: string[] = [];
    let checked = 0;

    for (const match of withoutFences.matchAll(linkRe)) {
      const rawTarget = match[1]!;
      if (/^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
      const targetPath = rawTarget.split('#')[0]!;
      if (!targetPath) continue;
      checked += 1;
      const resolved = resolve(docDir, targetPath);
      try {
        await access(resolved);
      } catch {
        broken.push(`${rawTarget} -> ${relative(repoRoot, resolved)}`);
      }
    }

    expect(checked).toBeGreaterThan(0);
    expect(broken).toEqual([]);
  });
});
