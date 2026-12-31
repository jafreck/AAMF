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

const unitForbiddenImport = /^(?:(?:\.\.\/)+(?:fake-integration|live-agent|system)\/|(?:(?:\.\.\/)+src\/)?run\.ts$)/;
const fakeIntegrationForbiddenImport = /^(?:(?:\.\.\/)+live-agent\/|(?:(?:\.\.\/)+src\/)?agents\/provider\.ts$|(?:node:)?(?:https?|net)$)/;

interface SourceBoundaryRule {
  readonly specifiers: ReadonlySet<string>;
  readonly allowed: (path: string) => boolean;
  readonly message: string;
}

const sourceBoundaryRules: readonly SourceBoundaryRule[] = [
  {
    specifiers: new Set(['node:fs', 'fs', 'node:fs/promises', 'fs/promises']),
    allowed: path => path === 'src/fs.ts',
    message: 'Import filesystem APIs through src/fs.ts instead of node:fs',
  },
  {
    specifiers: new Set(['node:sqlite', 'sqlite']),
    allowed: path => path === 'src/sqlite.ts' || path === 'src/advisory-lock.ts' || path.startsWith('src/state/'),
    message: 'Keep node:sqlite imports inside src/sqlite.ts, src/advisory-lock.ts, or src/state/',
  },
  {
    specifiers: new Set(['node:http', 'http']),
    allowed: path => path === 'src/http.ts' || path === 'src/observability/server.ts' || path === 'src/verification/mcp.ts',
    message: 'Keep node:http imports inside src/http.ts, src/observability/server.ts, or src/verification/mcp.ts',
  },
];

function isForbiddenContractName(name: string): boolean {
  return name.startsWith('DashboardLore') || name.startsWith('TaskCode') || name === 'CodeFileContent';
}

function moduleSpecifierText(node: ts.Node): string | undefined {
  if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
    return node.moduleSpecifier.text;
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
    return node.moduleSpecifier.text;
  }
  if (ts.isExternalModuleReference(node) && ts.isStringLiteralLike(node.expression)) {
    return node.expression.text;
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
    return node.argument.literal.text;
  }
  if (
    ts.isCallExpression(node)
    && node.expression.kind === ts.SyntaxKind.ImportKeyword
    && node.arguments[0]
    && ts.isStringLiteralLike(node.arguments[0])
  ) {
    return node.arguments[0].text;
  }
  return undefined;
}

function declaredOrExportedName(node: ts.Node): string | undefined {
  if (
    ts.isInterfaceDeclaration(node)
    || ts.isTypeAliasDeclaration(node)
    || ts.isClassDeclaration(node)
    || ts.isEnumDeclaration(node)
    || ts.isFunctionDeclaration(node)
  ) {
    return node.name?.text;
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    return node.name.text;
  }
  if (ts.isExportSpecifier(node)) {
    return node.name.text;
  }
  return undefined;
}

function receiverName(node: ts.Expression): string | undefined {
  if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) return receiverName(node.expression);
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return undefined;
}

function findings(path: string, source: string): Finding[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const src = path.startsWith('src/');
  const contractsFile = path === 'src/contracts.ts';
  const test = path.startsWith('tests/');
  const unitTest = path.startsWith('tests/unit/');
  const fakeIntegrationTest = path.startsWith('tests/fake-integration/');
  const liveAgentTest = path.startsWith('tests/live-agent/');
  const stateTest = path.startsWith('tests/unit/state/') || path.startsWith('tests/system/state/') || path.startsWith('tests/shared/');
  const consumer = path.startsWith('src/') && !path.startsWith('src/languages/packs/');
  const dbReceivers = new Set(['db', 'ledger', 'replay', 'tx', 'connection']);
  const importedModules = new Map<string, string>();
  const result: Finding[] = [];
  const report = (start: number, end: number, message: string) => {
    result.push({ line: file.getLineAndCharacterOfPosition(start).line + 1, message, text: source.slice(start, end) });
  };
  const readModel = path.startsWith('src/observability/') || path.startsWith('src/reporting/') || path.startsWith('src/state/read-model');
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
      if (readModel) reject('Keep visualizer and reporting queries in separate .sql files under src/state/sql/read-model/');
      else if (value.length > 240 || value.split('\n').length > 4) {
        reject('Move long SQL (>240 characters or >4 lines) into a .sql file under src/state/sql/');
      }
    }
    if (src) {
      const specifier = moduleSpecifierText(node);
      if (specifier) {
        for (const rule of sourceBoundaryRules) {
          if (rule.specifiers.has(specifier) && !rule.allowed(path)) {
            reject(rule.message);
          }
        }
      }
      if (contractsFile) {
        const declared = declaredOrExportedName(node);
        if (declared && isForbiddenContractName(declared)) {
          reject(`Keep dashboard and task-code DTOs (${declared}) out of src/contracts.ts`);
        }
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
      const specifier = node.moduleSpecifier.text;
      if (node.importClause?.name) importedModules.set(node.importClause.name.text, specifier);
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) importedModules.set(bindings.name.text, specifier);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) importedModules.set(element.name.text, specifier);
      }
      if (unitTest && unitForbiddenImport.test(specifier)) {
        reject(`Keep unit tests isolated from ${specifier}`);
      }
      if (fakeIntegrationTest && fakeIntegrationForbiddenImport.test(specifier)) {
        reject(`Keep fake-integration tests isolated from ${specifier}`);
      }
      if (/^(?:node:)?timers(?:\/promises)?$/.test(specifier)) reject('Use fake timers or explicit synchronization');
      if ((unitTest || fakeIntegrationTest || (!path.startsWith('tests/system/') && !liveAgentTest))
        && /^(?:(?:node:)?(?:child_process|https?|net)|playwright(?:-core)?)$/.test(specifier)) {
        reject('Use an in-memory test double instead of native processes, network or browsers');
      }
    }
    if (test && ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])
        && node.arguments[0].text.startsWith('node:')) {
        reject('Use static top-level imports instead of dynamic node: imports in tests');
      }
      if (!stateTest && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === 'prepare'
        && dbReceivers.has(receiverName(node.expression.expression) ?? '')) {
        reject('Use readFacts or queryRun instead of raw db.prepare()');
      }
      const name = node.expression.getText(file);
      if ((fakeIntegrationTest || path.startsWith('tests/system/')) && name === 'vi.spyOn'
        && node.arguments[0] && ts.isIdentifier(node.arguments[0])) {
        const target = importedModules.get(node.arguments[0].text);
        if (target && (target.includes('/src/state/') || target.includes('/src/migration/') || target.includes('/src/knowledge/'))) {
          reject(`Avoid spying on internal module ${target}; inject a port or assert observable state`);
        }
      }
      if (/(?:^|\.)(?:sleep|delay|setTimeout|setInterval|waitForTimeout|Atomics\.wait)$/.test(name)) {
        reject('Use fake timers or explicit synchronization');
      }
      if (/^(?:it|test|describe)\.(?:only|skip|todo)$/.test(name)) reject('Do not focus or disable tests');
      if (!path.startsWith('tests/system/') && !liveAgentTest
        && /^(?:it|test|describe)$/.test(name) && node.arguments.slice(1).some(arg =>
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
  const previous = findings(path, before.replaceAll('\r\n', '\n'));
  return findings(path, after.replaceAll('\r\n', '\n')).filter(current => {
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
  const base = process.env.RAA_LINT_BASE?.trim();
  const paths = new Map<string, string | undefined>();
  let revision: string | undefined;
  if (base) {
    revision = /^0+$/.test(base) ? git('hash-object', '-t', 'tree', '--stdin').trim()
      : git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim();
    const files = git('diff', '--find-renames', '--diff-filter=AMRT', '--name-status', '-z', revision, '--').split('\0');
    for (let i = 0; i < files.length - 1;) {
      const status = files[i++];
      const path = files[i++]!;
      if (status?.startsWith('R')) paths.set(files[i++]!, path);
      else paths.set(path, status === 'M' ? path : undefined);
    }
    for (const path of git('ls-files', '--others', '--exclude-standard', '-z').split('\0')) {
      if (path) paths.set(path, undefined);
    }
  } else {
    for (const path of git('ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\0')) {
      if (path) paths.set(path, undefined);
    }
  }
  for (const [path, previousPath] of paths) {
    if (
      !/\.[cm]?[jt]sx?$/.test(path)
      || !lstatSync(path, { throwIfNoEntry: false })?.isFile()
    ) continue;
    const before = previousPath && revision ? git('show', `${revision}:${previousPath}`) : '';
    for (const { line, message } of lintChanges(path, before, readFileSync(path, 'utf8'))) {
      console.error(`${path}:${line}: ${message}`);
      process.exitCode = 1;
    }
  }
}

if (import.meta.main) main();
