import { readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, posix, relative } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { toPosixPath } from '../../src/platform.ts';

const root = join(import.meta.dirname, '../..');
const source = join(root, 'src');

const packageManifest = z.object({
  dependencies: z.record(z.string(), z.string()),
  devDependencies: z.record(z.string(), z.string()),
}).parse(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')));

const tsConfig = z.object({
  exclude: z.array(z.string()),
}).parse(JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8')));

const serverPackages = new Set([
  'zod',
  'commander',
  'saxes',
  'smol-toml',
  'typescript',
  '@jafreck/lore',
  '@cadre-dev/workspace',
  ...['agent', 'graph', 'sandbox'].map(entry => `@cadre-dev/framework/${entry}`),
]);

const browserPackages = new Set([
  'react',
  'react-dom/client',
  '@xyflow/react',
  '@xyflow/react/dist/style.css',
  'elkjs/lib/elk.bundled.js',
]);

const clientDirs = tsConfig.exclude.map(dir => `${toPosixPath(relative(source, join(root, dir)))}/`);

const testRuntimePackages = /^(?:(?:node:)?(?:child_process|https?|net|timers(?:\/promises)?)|playwright(?:-core)?)$/;

function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

function parseSource(file: string, text: string): ts.SourceFile {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
}

function isTypeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  return Boolean(
    clause.namedBindings
    && ts.isNamedImports(clause.namedBindings)
    && clause.namedBindings.elements.length > 0
    && clause.namedBindings.elements.every(element => element.isTypeOnly),
  );
}

function isTypeOnlyExport(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true;
  return Boolean(
    node.exportClause
    && ts.isNamedExports(node.exportClause)
    && node.exportClause.elements.length > 0
    && node.exportClause.elements.every(element => element.isTypeOnly),
  );
}

function isClientFile(file: string): boolean {
  return clientDirs.some(dir => file.startsWith(dir));
}

function sourceViolations(files: Record<string, string>): string[] {
  const errors: string[] = [];
  const graph = new Map<string, Set<string>>();

  for (const [file, text] of Object.entries(files)) {
    const ast = parseSource(file, text);
    const edges = new Set<string>();
    graph.set(file, edges);
    const client = isClientFile(file);
    const readerLayer = file.startsWith('observability/') || file.startsWith('reporting/');
    const migration = file.startsWith('migration/');
    const report = (message: string) => errors.push(`${file}: ${message}`);

    function dependency(node: ts.Node | undefined, typeOnly: boolean) {
      if (!node || !ts.isStringLiteralLike(node)) return report('unresolvable module expression');
      const name = node.text;
      const local = name.startsWith('.');
      const target = local ? posix.join(posix.dirname(file), name) : name;

      if (local) {
        if (!Object.hasOwn(files, target)) return report(`outside production graph: ${name}`);
        if (!client && isClientFile(target)) report(`server imports bundled client: ${name}`);
        edges.add(target);
      } else if (client) {
        if (!browserPackages.has(name) || !Object.hasOwn(packageManifest.devDependencies, packageName(name))) {
          return report(`private or undeclared browser dependency: ${name}`);
        }
      } else if (
        !isBuiltin(name)
        && (!serverPackages.has(name) || !Object.hasOwn(packageManifest.dependencies, packageName(name)))
      ) {
        return report(`private or undeclared dependency: ${name}`);
      }

      if (readerLayer && (target === 'node:sqlite' || target === 'sqlite' || target === 'state/sql.generated.ts')) {
        report(`bypasses state read model: ${target}`);
      } else if (readerLayer && !typeOnly && target.startsWith('state/') && target !== 'state/read-model.ts') {
        report(`bypasses state read model: ${target}`);
      }

      if (file === 'backend.ts' && ['commander', 'node:process', 'process', 'index.ts'].includes(target)) {
        report(`CLI wiring in backend: ${target}`);
      }

      if (file.startsWith('reporting/') && /^(observability|migration)\//.test(target)) {
        report(`layer leak in reporting: ${target}`);
      }

      if (/^(state|verification)\//.test(file) && /^(migration|agents|observability|reporting)\//.test(target)) {
        report(`reverse layer dependency: ${target}`);
      }

      if (migration && /^(agents\/|(?:node:)?(?:sqlite|child_process)$|@cadre-dev\/framework\/sandbox$)/.test(target)) {
        report(`bypasses operation service: ${target}`);
      }

      if (/^(languages|agents|knowledge|workspace)\//.test(file) && /^(state|migration)\//.test(target)) {
        report(`adapter imports orchestration: ${target}`);
      }
    }

    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node)) {
        dependency(node.moduleSpecifier, isTypeOnlyImport(node));
      } else if (ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier) dependency(node.moduleSpecifier, isTypeOnlyExport(node));
      } else if (ts.isExternalModuleReference(node)) {
        dependency(node.expression, false);
      } else if (ts.isImportTypeNode(node)) {
        dependency(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined, true);
      } else if (
        file === 'backend.ts'
        && ts.isPropertyAccessExpression(node)
        && ['console', 'process'].includes(node.expression.getText(ast))
        && ['log', 'error', 'exit', 'on', 'off'].includes(node.name.text)
      ) {
        report(`CLI side effect in backend: ${node.getText(ast)}`);
      } else if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(ast);
        if (['import', 'require', 'require.resolve'].includes(callee)) {
          dependency(node.arguments[0], false);
        }
      }
      ts.forEachChild(node, visit);
    }

    visit(ast);
  }

  const visited = new Set<string>();
  const stack: string[] = [];
  const active = new Set<string>();

  function checkCycle(file: string) {
    if (active.has(file)) {
      const start = stack.indexOf(file);
      errors.push(`cycle: ${[...stack.slice(start), file].join(' -> ')}`);
      return;
    }
    if (visited.has(file)) return;
    visited.add(file);
    active.add(file);
    stack.push(file);
    for (const target of graph.get(file) ?? []) {
      checkCycle(target);
    }
    stack.pop();
    active.delete(file);
  }

  for (const file of Object.keys(files).sort()) checkCycle(file);
  return errors;
}

function testSuiteViolations(
  files: Record<string, string>,
  suite: 'unit' | 'fake-integration',
): string[] {
  const errors: string[] = [];
  const forbiddenDirs = suite === 'unit'
    ? ['tests/system/', 'tests/fake-integration/', 'tests/live-agent/']
    : ['tests/live-agent/'];
  const forbiddenSrc = suite === 'unit' ? ['src/run.ts'] : ['src/agents/provider.ts'];

  for (const [file, text] of Object.entries(files)) {
    const ast = parseSource(file, text);
    const check = (specifier: string) => {
      if (testRuntimePackages.test(specifier)) {
        errors.push(`${file}: forbidden runtime import ${specifier}`);
        return;
      }
      if (!specifier.startsWith('.')) return;
      const target = posix.join(posix.dirname(file), specifier);
      if (forbiddenSrc.includes(target)) {
        errors.push(`${file}: forbidden source import ${target}`);
      }
      if (forbiddenDirs.some(dir => target.startsWith(dir))) {
        errors.push(`${file}: cross-suite import ${target}`);
      }
    };

    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node) && !isTypeOnlyImport(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
        check(node.moduleSpecifier.text);
      } else if (ts.isExportDeclaration(node) && !isTypeOnlyExport(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        check(node.moduleSpecifier.text);
      } else if (
        ts.isCallExpression(node)
        && ['import', 'require'].includes(node.expression.getText(ast))
        && node.arguments[0]
        && ts.isStringLiteralLike(node.arguments[0])
      ) {
        check(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    }

    visit(ast);
  }

  return errors;
}

function readTree(dir: string, prefix = ''): Record<string, string> {
  const entries = readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.ts') || file.endsWith('.tsx'))
    .map(toPosixPath)
    .sort();
  return Object.fromEntries(entries.map(file => [`${prefix}${file}`, readFileSync(join(dir, file), 'utf8')]));
}

it('keeps production self-contained, acyclic, and within ownership boundaries', () => {
  const files = readTree(source);
  expect(Object.keys(files)).toEqual(expect.arrayContaining(['index.ts', 'backend.ts', 'migration/runner.ts', 'state/read-model.ts']));
  expect(sourceViolations(files)).toEqual([]);
});

it('keeps unit tests isolated from runtime I/O, src/run.ts, and other suites', () => {
  expect(testSuiteViolations(readTree(join(root, 'tests/unit'), 'tests/unit/'), 'unit')).toEqual([]);
});

it('keeps fake-integration tests isolated from runtime I/O, live providers, and live-agent tests', () => {
  expect(testSuiteViolations(readTree(join(root, 'tests/fake-integration'), 'tests/fake-integration/'), 'fake-integration')).toEqual([]);
});

it('enforces structural boundaries without noisy syntax heuristics', () => {
  const findings = sourceViolations({
    'migration/runner.ts': `
      export type { Secret } from '../../outside.ts';
      import type { Store } from '../state/store.ts';
      import('@jafreck/lore/dist/private');
      import(path);
      import { DatabaseSync } from 'node:sqlite';
      const jobs = await Promise.all([]);
      const label = 'node_modules';
      export { jobs, label, DatabaseSync };
      export type { Store };
    `,
    'state/store.ts': `type Runner = import('../migration/runner.ts').Runner; export type { Runner };`,
    'observability/view.ts': `
      import { client } from './client/main.tsx';
      import { open } from '../state/store.ts';
      import * as sql from '../state/sql.generated.ts';
      export { client, open, sql };
    `,
    'observability/types-only.ts': `
      import type { AttemptRecord } from '../state/store.ts';
      export type { AttemptRecord };
    `,
    'observability/client/main.tsx': `import { readFileSync } from 'node:fs'; export { readFileSync };`,
    'state/sql.generated.ts': '',
    'backend.ts': `console.log('hi');`,
    'reporting/index.ts': `import { x } from '../observability/view.ts'; export { x };`,
    'languages/pack.ts': `import { x } from '../state/store.ts'; export { x };`,
  });

  for (const rule of [
    'outside production graph',
    'private or undeclared dependency',
    'private or undeclared browser dependency',
    'unresolvable module expression',
    'bypasses operation service',
    'reverse layer dependency',
    'server imports bundled client',
    'bypasses state read model: state/store.ts',
    'bypasses state read model: state/sql.generated.ts',
    'CLI side effect in backend',
    'layer leak in reporting',
    'adapter imports orchestration',
    'cycle:',
  ]) {
    expect(findings.some(message => message.includes(rule)), rule).toBe(true);
  }

  expect(findings.some(message => message.includes('observability/types-only.ts'))).toBe(false);
  expect(findings.some(message => message.includes('Promise.all'))).toBe(false);
  expect(findings.some(message => message.includes('node_modules'))).toBe(false);

  const unitFindings = testSuiteViolations({
    'tests/unit/example.test.ts': `
      import { spawn } from 'node:child_process';
      import { migrate } from '../../src/run.ts';
      import { helper } from '../system/helper.ts';
      import type { Spec } from '../../src/run.ts';
      export { spawn, migrate, helper };
      export type { Spec };
    `,
  }, 'unit');
  expect(unitFindings).toEqual([
    'tests/unit/example.test.ts: forbidden runtime import node:child_process',
    'tests/unit/example.test.ts: forbidden source import src/run.ts',
    'tests/unit/example.test.ts: cross-suite import tests/system/helper.ts',
  ]);
});
