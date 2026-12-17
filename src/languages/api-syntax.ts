import type { LanguageApiSyntax } from './types.js';

export const preprocessorDirective = /^\s*#\s*(?:if|ifdef|ifndef|elif|define|undef)\b/;

export const rustApiSyntax: LanguageApiSyntax = {
  declaration: /^\s*pub(?:\s*\(\s*(?:crate|super|in\s+[^)]+)\s*\))?\s+(?:(?:async|unsafe|const)\s+)*(?:extern\s+"[^"]+"\s+)?(?:fn|struct|enum|trait|type|const|static|mod|use)\b/,
  lineComment: '//',
  apostropheIdentifiers: true,
  packageInternal: /^\s*pub\s*\(\s*(?:crate|super|in\s+[^)]+)\s*\)/,
  testModule: /^\s*#\[\s*cfg\s*\(\s*test\s*\)\s*\]/,
  annotation: /^\s*#\[/,
  returnTypeContinuation: '->',
};

export const jsApiSyntax: LanguageApiSyntax = {
  declaration: /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let)\b/,
  lineComment: '//',
  backtickStrings: true,
};

export const goApiSyntax: LanguageApiSyntax = {
  declaration: /^\s*(?:func\s+(?:\([^)]*\)\s+)?[A-Z][A-Za-z0-9_]*\b|type\s+[A-Z][A-Za-z0-9_]*\s+(?:struct|interface)\b)/,
  lineComment: '//',
  backtickStrings: true,
};

export const pythonApiSyntax: LanguageApiSyntax = {
  declaration: /^\s*(?:async\s+)?(?:def|class)\s+[A-Za-z][A-Za-z0-9_]*\b/,
  lineComment: '#',
};

export const managedApiSyntax: LanguageApiSyntax = {
  declaration: /^\s*(?:public|protected)\s+(?:static\s+|abstract\s+|final\s+|sealed\s+|async\s+|readonly\s+|virtual\s+|override\s+)*(?:class|interface|struct|enum|record|void|[A-Za-z_][A-Za-z0-9_<>,?[\]\s]*\s+[A-Za-z_][A-Za-z0-9_]*\s*\()/,
  lineComment: '//',
};

function isQuoteStart(line: string, index: number, syntax: LanguageApiSyntax): boolean {
  const ch = line[index];
  // An apostrophe-prefixed identifier is not a character literal.
  return ch === '"' || (ch === '`' && syntax.backtickStrings === true)
    || (ch === "'" && (!syntax.apostropheIdentifiers || line[index + 2] === "'" || line[index + 1] === '\\'));
}

function scanLine(line: string, syntax: LanguageApiSyntax): {
  readonly code: string;
  readonly parenDelta: number;
  readonly braceDelta: number;
  readonly hasOpenBrace: boolean;
} {
  let quote: string | undefined;
  let endOfCode = line.length;
  let parenDelta = 0;
  let braceDelta = 0;
  let hasOpenBrace = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = undefined;
    } else if (isQuoteStart(line, i, syntax)) {
      quote = ch;
    } else if (syntax.lineComment && line.startsWith(syntax.lineComment, i)) {
      endOfCode = i;
      break;
    } else if (syntax.lineComment === '//' && ch === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
    } else if (ch === '(') {
      parenDelta += 1;
    } else if (ch === ')') {
      parenDelta -= 1;
    } else if (ch === '{') {
      hasOpenBrace = true;
      braceDelta += 1;
    } else if (ch === '}') {
      braceDelta -= 1;
    }
  }
  return { code: line.slice(0, endOfCode).trim(), parenDelta, braceDelta, hasOpenBrace };
}

export function scanApiDeclarations(content: string, syntax: LanguageApiSyntax, includeInternal: boolean): string[] {
  const lines = content.split(/\r?\n/);
  const declarations: string[] = [];
  let testModulePending = false;
  let testModuleDepth = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (testModuleDepth > 0) {
      testModuleDepth = Math.max(0, testModuleDepth + scanLine(raw, syntax).braceDelta);
      continue;
    }
    if (syntax.testModule?.test(raw)) {
      testModulePending = true;
      continue;
    }
    if (testModulePending) {
      const { code, hasOpenBrace, braceDelta } = scanLine(raw, syntax);
      if (!code || syntax.annotation?.test(raw)) continue;
      if (hasOpenBrace) {
        testModulePending = false;
        testModuleDepth = Math.max(0, braceDelta);
      } else if (code.endsWith(';')) {
        testModulePending = false;
      }
      continue;
    }
    if (!syntax.declaration.test(raw) || (!includeInternal && syntax.packageInternal?.test(raw))) continue;
    const first = scanLine(raw, syntax);
    let joined = first.code;
    let parenDelta = first.parenDelta;
    let extra = 0;
    while (parenDelta > 0 && extra < 8 && i + 1 < lines.length && !joined.endsWith('{') && !joined.endsWith(';')) {
      i += 1;
      extra += 1;
      const next = scanLine(lines[i]!, syntax);
      if (!next.code) continue;
      joined = `${joined} ${next.code}`;
      parenDelta += next.parenDelta;
    }
    if (syntax.returnTypeContinuation && i + 1 < lines.length && !joined.endsWith('{') && !joined.endsWith(';')) {
      const next = scanLine(lines[i + 1]!, syntax).code;
      if (next.startsWith(syntax.returnTypeContinuation)) {
        i += 1;
        joined = `${joined} ${next}`;
      }
    }
    const cleaned = joined.replace(/\s*\{\s*$/, '').trim();
    if (cleaned) declarations.push(cleaned);
  }
  return declarations;
}
