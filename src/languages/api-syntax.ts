import type { LanguageApiSyntax } from './types.js';

export const rustApiSyntax: LanguageApiSyntax = {
  declaration: /^\s*pub(?:\s*\(\s*(?:crate|super|in\s+[^)]+)\s*\))?\s+(?:(?:async|unsafe|const)\s+)*(?:extern\s+"[^"]+"\s+)?(?:fn|struct|enum|trait|type|const|static|mod|use)\b/,
  packageInternal: /^\s*pub\s*\(\s*(?:crate|super|in\s+[^)]+)\s*\)/,
  testModule: /^\s*#\[\s*cfg\s*\(\s*test\s*\)\s*\]/,
  annotation: /^\s*#\[/,
  returnTypeContinuation: '->',
};

export const jsApiSyntax: LanguageApiSyntax = {
  declaration: /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let)\b/,
};

export const goApiSyntax: LanguageApiSyntax = {
  declaration: /^\s*(?:func\s+(?:\([^)]*\)\s+)?[A-Z][A-Za-z0-9_]*\b|type\s+[A-Z][A-Za-z0-9_]*\s+(?:struct|interface)\b)/,
};

export const pythonApiSyntax: LanguageApiSyntax = {
  declaration: /^\s*(?:async\s+)?(?:def|class)\s+[A-Za-z][A-Za-z0-9_]*\b/,
};

export const managedApiSyntax: LanguageApiSyntax = {
  declaration: /^\s*(?:public|protected)\s+(?:static\s+|abstract\s+|final\s+|sealed\s+|async\s+|readonly\s+|virtual\s+|override\s+)*(?:class|interface|struct|enum|record|void|[A-Za-z_][A-Za-z0-9_<>,?[\]\s]*\s+[A-Za-z_][A-Za-z0-9_]*\s*\()/,
};

function isQuoteStart(line: string, index: number): boolean {
  const ch = line[index];
  // An apostrophe-prefixed identifier is not a character literal.
  return ch === '"' || (ch === "'" && (line[index + 2] === "'" || line[index + 1] === '\\'));
}

function stripInlineLineComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = undefined;
    } else if (isQuoteStart(line, i)) {
      quote = ch;
    } else if (ch === '/' && line[i + 1] === '/') {
      return line.slice(0, i);
    }
  }
  return line;
}

function countCodeBraces(code: string): { readonly hasOpenBrace: boolean; readonly delta: number } {
  let quote: string | undefined;
  let hasOpenBrace = false;
  let delta = 0;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = undefined;
    } else if (isQuoteStart(code, i)) {
      quote = ch;
    } else if (ch === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
    } else if (ch === '{') {
      hasOpenBrace = true;
      delta += 1;
    } else if (ch === '}') {
      delta -= 1;
    }
  }
  return { hasOpenBrace, delta };
}

export function scanApiDeclarations(content: string, syntax: LanguageApiSyntax, includeInternal: boolean): string[] {
  const lines = content.split(/\r?\n/);
  const declarations: string[] = [];
  let testModulePending = false;
  let testModuleDepth = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (testModuleDepth > 0) {
      testModuleDepth = Math.max(0, testModuleDepth + countCodeBraces(stripInlineLineComment(raw)).delta);
      continue;
    }
    if (syntax.testModule?.test(raw)) {
      testModulePending = true;
      continue;
    }
    if (testModulePending) {
      const code = stripInlineLineComment(raw).trim();
      if (!code || syntax.annotation?.test(raw)) continue;
      const braces = countCodeBraces(code);
      if (braces.hasOpenBrace) {
        testModulePending = false;
        testModuleDepth = Math.max(0, braces.delta);
      } else if (code.endsWith(';')) {
        testModulePending = false;
      }
      continue;
    }
    if (!syntax.declaration.test(raw) || (!includeInternal && syntax.packageInternal?.test(raw))) continue;
    let joined = stripInlineLineComment(raw).trim();
    let parenDelta = (joined.match(/\(/g)?.length ?? 0) - (joined.match(/\)/g)?.length ?? 0);
    let extra = 0;
    while (parenDelta > 0 && extra < 8 && i + 1 < lines.length && !joined.endsWith('{') && !joined.endsWith(';')) {
      i += 1;
      extra += 1;
      const next = stripInlineLineComment(lines[i]!).trim();
      if (!next) continue;
      joined = `${joined} ${next}`;
      parenDelta += (next.match(/\(/g)?.length ?? 0) - (next.match(/\)/g)?.length ?? 0);
    }
    if (syntax.returnTypeContinuation && i + 1 < lines.length && !joined.endsWith('{') && !joined.endsWith(';')) {
      const next = stripInlineLineComment(lines[i + 1]!).trim();
      if (next.startsWith(syntax.returnTypeContinuation)) {
        i += 1;
        joined = `${joined} ${next}`;
      }
    }
    const cleaned = joined.replace(/\s*\{\s*$/, '').replace(/\s+/g, ' ').trim();
    if (cleaned) declarations.push(cleaned);
  }
  return declarations;
}
