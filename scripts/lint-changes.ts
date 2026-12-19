import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import ts from 'typescript';

interface Finding {
  line: number;
  message: string;
  text: string;
}

function literal(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => `?${span.literal.text}`).join('');
  if (ts.isParenthesizedExpression(node)) return literal(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return (literal(node.left) ?? '?') + (literal(node.right) ?? '?');
  }
  return undefined;
}

const sqlStart = /^(?:select\s+.+?\s+from|insert(?:\s+or\s+\w+)?\s+into|replace\s+into|update\s+\S+\s+set|delete\s+from|with\s+(?:recursive\s+)?\w+\s+as(?=\s*\()|(?:create|alter|drop)\s+(?:unique\s+)?(?:table|index|view|trigger))\b/is;
const identity = /(?:^|\.)(?:project|repo(?:sitory)?|fixture|language|(?:language)?pack\.id|model|provider)(?:Name|Id)?$/i;
const sqlHomes = [
  { scope: 'src/observability/', home: 'src/state/read-model-queries.ts' },
  { scope: 'src/state/read-model', home: 'src/state/read-model-queries.ts' },
];

function sqlConstant(statement: ts.Statement): boolean {
  return ts.isVariableStatement(statement)
    && (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
    && statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) === true
    && statement.declarationList.declarations.every(({ initializer }) =>
      initializer !== undefined && ts.isStringLiteralLike(initializer) && sqlStart.test(initializer.text.trim()));
}

function findings(path: string, source: string): Finding[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const test = path.startsWith('tests/');
  const consumer = path.startsWith('src/') && !path.startsWith('src/languages/');
  const result: Finding[] = [];
  const report = (start: number, end: number, message: string) => {
    result.push({ line: file.getLineAndCharacterOfPosition(start).line + 1, message, text: source.slice(start, end) });
  };
  const sqlModule = file.statements.length > 0 && file.statements.every(sqlConstant);
  const sqlHome = sqlHomes.find(({ scope }) => path.startsWith(scope));
  if (sqlHome?.home === path) {
    for (const statement of file.statements.filter(statement => !sqlConstant(statement))) {
      report(statement.getStart(file), statement.end, `Keep only exported SQL constants in ${sqlHome.home}`);
    }
  }
  const comments = new Set<number>();
  const comment = (start: number, end: number) => {
    if (!comments.has(start)) report(start, end, 'Use names and structure instead of comments');
    comments.add(start);
  };
  function visit(node: ts.Node) {
    if (ts.isToken(node)) {
      ts.forEachLeadingCommentRange(source, node.pos, comment);
      ts.forEachTrailingCommentRange(source, node.pos, comment);
    }
    const reject = (message: string) => report(node.getStart(file), node.end, message);
    const nested = node.parent && (ts.isParenthesizedExpression(node.parent)
      || (ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken));
    const value = nested ? undefined : literal(node)?.trim();
    if (value && sqlStart.test(value)) {
      if (sqlHome && sqlHome.home !== path) reject(`Keep SQL under ${sqlHome.scope} in ${sqlHome.home}`);
      else if (!sqlModule && (value.length > 240 || value.split('\n').length > 4)) {
        reject('Move long SQL (>240 characters or >4 lines) into a module of exported SQL constants');
      }
    }
    if (consumer && ts.isBinaryExpression(node) && ['===', '!==', '==', '!='].includes(node.operatorToken.getText(file))) {
      if ((identity.test(node.left.getText(file)) && ts.isStringLiteralLike(node.right))
        || (identity.test(node.right.getText(file)) && ts.isStringLiteralLike(node.left))) {
        reject('Use capabilities or configuration instead of branching on identity');
      }
    }
    if (consumer && ts.isSwitchStatement(node) && identity.test(node.expression.getText(file))) {
      reject('Dispatch by capability instead of switching on identity');
    }
    if (test && ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) {
      if (/^(?:node:)?timers(?:\/promises)?$/.test(node.moduleSpecifier.text)) reject('Use fake timers or explicit synchronization');
      if (/^(?:(?:node:)?(?:child_process|https?|net)|playwright(?:-core)?)$/.test(node.moduleSpecifier.text)) {
        reject('Use an in-memory test double instead of native processes, network or browsers');
      }
    }
    if (test && ts.isCallExpression(node)) {
      const name = node.expression.getText(file);
      if (/(?:^|\.)(?:sleep|delay|setTimeout|setInterval|waitForTimeout|Atomics\.wait)$/.test(name)) {
        reject('Use fake timers or explicit synchronization');
      }
      if (/^(?:it|test|describe)\.(?:only|skip|todo)$/.test(name)) reject('Do not focus or disable tests');
      if (/^(?:it|test|describe)$/.test(name) && node.arguments.slice(1).some(arg =>
        ts.isNumericLiteral(arg) || (ts.isObjectLiteralExpression(arg) && arg.properties.some(p => p.name?.getText(file) === 'timeout')))) {
        reject('Keep tests fast instead of overriding the timeout');
      }
    }
    for (const child of node.getChildren(file)) visit(child);
  }
  visit(file);
  return result;
}

export function lintChanges(path: string, before: string, after: string): Finding[] {
  const previous = findings(path, before);
  return findings(path, after).filter(current => {
    const index = previous.findIndex(old => old.message === current.message && old.text === current.text);
    if (index < 0) return true;
    previous.splice(index, 1);
    return false;
  });
}

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function main() {
  const base = process.env.AAMF_LINT_BASE || 'HEAD';
  const revision = /^0+$/.test(base) ? git('hash-object', '-t', 'tree', '--stdin').trim()
    : git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim();
  const files = git('diff', '--find-renames', '--diff-filter=AMRT', '--name-status', '-z', revision, '--').split('\0');
  const paths = new Map<string, string | undefined>();
  for (let i = 0; i < files.length - 1;) {
    const status = files[i++];
    const path = files[i++]!;
    if (status?.startsWith('R')) paths.set(files[i++]!, path);
    else paths.set(path, status === 'M' ? path : undefined);
  }
  for (const path of git('ls-files', '--others', '--exclude-standard', '-z').split('\0')) paths.set(path, undefined);
  for (const [path, previousPath] of paths) {
    if (!/\.[cm]?[jt]sx?$/.test(path) || path.startsWith('tests/fixtures/') || !lstatSync(path).isFile()) continue;
    const before = previousPath ? git('show', `${revision}:${previousPath}`) : '';
    for (const { line, message } of lintChanges(path, before, readFileSync(path, 'utf8'))) {
      console.error(`${path}:${line}: ${message}`);
      process.exitCode = 1;
    }
  }
}

if (import.meta.main) main();
