import { extname } from 'node:path';
import { parse, type ParserPlugin } from '@babel/parser';
import type { SourceDirectiveAnalyzer, SourceDirectiveFinding } from '../types.js';

const TYPESCRIPT = new Set(['.ts', '.tsx', '.cts', '.mts']);
const JAVASCRIPT = new Set(['.js', '.jsx', '.cjs', '.mjs']);
const DIRECTIVES = new Set([
  'eslint-disable', 'eslint-disable-line', 'eslint-disable-next-line',
  '@ts-ignore', '@ts-expect-error', '@ts-nocheck',
]);

/** Covers directive tokens in parsed JS/TS comments, never source strings or unresolved syntax. */
export const javascriptSourceDirectives: SourceDirectiveAnalyzer = {
  id: 'babel-eslint-typescript-directives-v1',
  async check(files, readBlob) {
    const coveredPaths: string[] = [];
    const findings: SourceDirectiveFinding[] = [];
    for (const file of files) {
      const ext = extname(file.path);
      if ((!JAVASCRIPT.has(ext) && !TYPESCRIPT.has(ext)) || !['100644', '100755'].includes(file.mode)) continue;
      try {
        const source = new TextDecoder('utf-8', { fatal: true }).decode(await readBlob(file.oid));
        const plugins: ParserPlugin[] = [];
        if (TYPESCRIPT.has(ext)) plugins.push(['typescript', { dts: file.path.includes('.d.'), disallowAmbiguousJSXLike: ext === '.mts' || ext === '.cts' }]);
        if (ext === '.js' || ext === '.jsx' || ext === '.tsx') plugins.push('jsx');
        const ast = parse(source, { sourceType: 'unambiguous', sourceFilename: file.path, plugins });
        const hits = (ast.comments ?? []).flatMap((comment): SourceDirectiveFinding[] => {
          const directive = comment.value.trimStart().split(/\s/u, 1)[0]!;
          return DIRECTIVES.has(directive)
            ? [{
              id: `${file.path}:${comment.loc?.start.line ?? comment.start}:${comment.loc?.start.column ?? 0}:${directive}`,
              path: file.path, line: comment.loc?.start.line, message: `Inline lint directive '${directive}' is forbidden in '${file.path}'`,
            }]
            : [];
        });
        coveredPaths.push(file.path);
        findings.push(...hits);
      } catch {
        // Unsupported syntax/encoding or unreadable source belongs to the required operator analyzer.
      }
    }
    return { coveredPaths, findings };
  },
};
