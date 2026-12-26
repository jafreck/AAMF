import { readFileSync, readdirSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, posix, relative } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { packIds } from '../behavior-corpus.ts';
import { toPosixPath } from '../../src/platform.ts';

const source = join(import.meta.dirname, '../../src');
const { dependencies, devDependencies } = JSON.parse(readFileSync(join(source, '../package.json'), 'utf8')) as {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};
const packages = new Set([
  'zod', 'commander', 'saxes', 'smol-toml', 'typescript', 'oxlint/package.json', '@jafreck/lore', '@cadre-dev/framework',
  ...['flow', 'runtime', 'core', 'workspace', 'util/fs'].map(entry => `@cadre-dev/framework/${entry}`),
]);
const bundled = (JSON.parse(readFileSync(join(source, '../tsconfig.json'), 'utf8')) as { exclude: string[] }).exclude
  .map(dir => `${toPosixPath(relative(source, join(source, '..', dir)))}/`);
const browser = new Set([
  'elkjs/lib/elk-api.js',
  'elkjs/lib/elk-worker.min.js',
  'react',
  'react-dom/client',
  'react/jsx-runtime',
  '@xyflow/react',
  '@xyflow/react/dist/style.css',
]);
const packageRoot = (name: string) => {
  const parts = name.split('/');
  return name.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
};
const languages = new Set(packIds);
const ecosystemLeak = /(?:^|\b)(?:CARGO_NET_OFFLINE|CARGO_TARGET_DIR|npm_config_offline|npm_config_cache|GOPROXY|GOMODCACHE|PIP_NO_INDEX|PIP_CACHE_DIR|RUSTFLAGS|Cargo\.(?:toml|lock)|package-lock\.json|node_modules|pom\.xml|compile_commands\.json)(?:\b|$)/;

function violations(files: Record<string, string>): string[] {
  const errors: string[] = [];
  const graph = new Map<string, Set<string>>();
  for (const [file, text] of Object.entries(files)) {
    const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const edges = new Set<string>();
    graph.set(file, edges);
    const policy = file === 'migration/policy.ts';
    const migration = file.startsWith('migration/') && !file.endsWith('-state.ts');
    const client = bundled.some(dir => file.startsWith(dir));
    const report = (message: string) => errors.push(`${file}: ${message}`);
    function dependency(node: ts.Node | undefined) {
      if (!node || !ts.isStringLiteralLike(node)) return report('unresolvable module expression');
      const name = node.text;
      const local = name.startsWith('.');
      const target = local ? posix.join(posix.dirname(file), name) : name;
      if (local) {
        if (!Object.hasOwn(files, target)) return report(`outside production graph: ${name}`);
        if (!client && bundled.some(dir => target.startsWith(dir))) report(`server imports bundled client: ${name}`);
        edges.add(target);
      } else if (client ? !(browser.has(name) && Object.hasOwn(devDependencies, packageRoot(name)))
        : !isBuiltin(name) && !(packages.has(name) && Object.hasOwn(dependencies,
          name.startsWith('@cadre-dev/framework/') ? '@cadre-dev/framework'
            : name === 'oxlint/package.json' ? 'oxlint' : name))) {
        return report(`private or undeclared dependency: ${name}`);
      }
      if (policy && !['contracts.ts', 'zod'].includes(target)) report(`impure policy dependency: ${target}`);
      if (file.startsWith('observability/') && (target === 'node:sqlite' || target === 'state/sql.generated.ts')) {
        report(`bypasses state read model: ${target}`);
      }
      if (file === 'backend.ts' && ['commander', 'chalk', 'node:process', 'index.ts'].includes(target)) {
        report(`CLI wiring in backend: ${target}`);
      }
      if (file === 'reporting/index.ts' && /^(observability|migration)\//.test(target)) {
        report(`layer leak in reporting: ${target}`);
      }
      if (/^(state|verification)\//.test(file) && target.startsWith('migration/')
        && !['migration/policy.ts', 'migration/repair-state.ts'].includes(target)) {
        report(`stage dependency: ${target}`);
      }
      if (migration && /^(agents\/|(?:node:)?(?:sqlite|child_process)$|@cadre-dev\/framework\/runtime$)/.test(target)) {
        report(`bypasses operation service: ${target}`);
      }
      if (/^(languages|agents|knowledge|workspace)\//.test(file) && /^(state|migration)\//.test(target)) {
        report(`adapter imports orchestration: ${target}`);
      }
    }
    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier) dependency(node.moduleSpecifier);
      } else if (ts.isExternalModuleReference(node)) dependency(node.expression);
      else if (ts.isImportTypeNode(node)) dependency(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined);
      else if (ts.isPropertyAccessExpression(node) && file === 'backend.ts'
        && ['console', 'process'].includes(node.expression.getText(ast))
        && ['log', 'error', 'exit', 'on', 'off'].includes(node.name.text)) {
        report(`CLI side effect in backend: ${node.getText(ast)}`);
      } else if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(ast);
        if (['import', 'require', 'require.resolve'].includes(callee)) dependency(node.arguments[0]);
        if (migration && /^Promise\.(all|allSettled|race|any)$/.test(callee)) report(`parallel work outside Cadre: ${callee}`);
      } else if (migration && (ts.isClassDeclaration(node) || ts.isFunctionDeclaration(node))
        && /(?:Scheduler|WorkerPool|ReadyQueue)$/.test(node.name?.text ?? '')) report('alternate scheduler');
      else if (ts.isIdentifier(node) && !file.startsWith('languages/') && ecosystemLeak.test(node.text)) {
        report(`language-specific identifier: ${node.text}`);
      } else if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) {
        if (migration && /^\s*(?:SELECT\b.*\bFROM|INSERT INTO|DELETE FROM|UPDATE\s+\w+\s+SET|CREATE TABLE)/is.test(node.text)) {
          report('SQL in migration logic');
        }
        if (!file.startsWith('languages/') && languages.has(node.text.toLowerCase())
          && (ts.isBinaryExpression(node.parent) || ts.isCaseClause(node.parent) || ts.isArrayLiteralExpression(node.parent))) {
          report(`language-specific branch: ${node.text}`);
        }
        if (!file.startsWith('languages/') && ecosystemLeak.test(node.text)) {
          report(`language-specific identifier: ${node.text}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
  }
  const visited = new Set<string>();
  const stack = new Set<string>();
  function check(file: string) {
    if (stack.has(file)) errors.push(`cycle: ${[...stack, file].join(' -> ')}`);
    if (visited.has(file)) return;
    visited.add(file);
    stack.add(file);
    graph.get(file)?.forEach(check);
    stack.delete(file);
  }
  graph.forEach((_, file) => check(file));
  return errors;
}

it('keeps production self-contained, acyclic and within ownership boundaries, including type edges', () => {
  const files = readdirSync(source, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.ts') || file.endsWith('.tsx'))
    .map(toPosixPath);
  expect(files).toEqual(expect.arrayContaining(['index.ts', 'migration/operations.ts', 'migration/policy.ts']));
  expect(violations(Object.fromEntries(files.map(file => [file, readFileSync(join(source, file), 'utf8')])))).toEqual([]);
});

it('keeps unit tests free of child_process, src/run.ts, and cross-suite imports', () => {
  const unitRoot = join(source, '../tests/unit');
  const unitFiles = readdirSync(unitRoot, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.ts'))
    .map(toPosixPath);
  const errors: string[] = [];
  for (const file of unitFiles) {
    const ast = ts.createSourceFile(file, readFileSync(join(unitRoot, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const check = (specifier: string) => {
      if (specifier === 'node:child_process' || specifier === 'child_process') {
        errors.push(`${file}: forbidden child_process import`);
      }
      if (specifier.endsWith('/src/run.ts') || specifier === '../run.ts') {
        errors.push(`${file}: forbidden src/run.ts import`);
      }
      if (/\.\.\/(?:system|fake-integration|scale|live-agent)(?:\/|$)/.test(specifier)) {
        errors.push(`${file}: cross-suite import ${specifier}`);
      }
    };
    const visit = (node: ts.Node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
        && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        check(node.moduleSpecifier.text);
      } else if (ts.isCallExpression(node) && ['import', 'require'].includes(node.expression.getText(ast))
        && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
        check(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  expect(errors).toEqual([]);
});

it('keeps fake-integration tests free of child_process, live-agent, and provider imports', () => {
  const root = join(source, '../tests/fake-integration');
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.ts'))
    .map(toPosixPath);
  const errors: string[] = [];
  for (const file of files) {
    const ast = ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const check = (specifier: string) => {
      if (specifier === 'node:child_process' || specifier === 'child_process') {
        errors.push(`${file}: forbidden child_process import`);
      }
      if (specifier.includes('/live-agent/') || specifier.endsWith('/live-agent')) {
        errors.push(`${file}: forbidden live-agent import ${specifier}`);
      }
      if (specifier.endsWith('/src/agents/provider.ts')) {
        errors.push(`${file}: forbidden provider import ${specifier}`);
      }
    };
    const visit = (node: ts.Node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
        && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        check(node.moduleSpecifier.text);
      } else if (ts.isCallExpression(node) && ['import', 'require'].includes(node.expression.getText(ast))
        && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
        check(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  expect(errors).toEqual([]);
});

it('rejects hidden dependencies and orchestration shortcuts', () => {
  const findings = violations({
    'migration/operations.ts': `
      export type { Secret } from '../../src/index.ts';
      import('@jafreck/lore/dist/private');
      import(path);
      if (spec.target.language === 'rust') await Promise.all(jobs);
      const env = { CARGO_NET_OFFLINE: 'true' };
      db.prepare('SELECT * FROM run');
    `,
    'migration/policy.ts': `import type { DatabaseSync } from 'node:sqlite'`,
    'state/accept.ts': `type Services = import('../migration/stages.ts').Services`,
    'migration/stages.ts': `import type { Acceptance } from '../state/accept.ts'`,
    'observability/index.ts': `import { scene } from './scene/scene.ts'; import * as sql from '../state/sql.generated.ts'`,
    'state/sql.generated.ts': '',
    'observability/scene/scene.ts': `import { readFileSync } from 'node:fs'`,
  });
  for (const rule of ['outside production', 'private or undeclared', 'unresolvable', 'language-specific',
    'language-specific identifier', 'outside Cadre', 'SQL in migration', 'impure policy', 'stage dependency',
    'cycle:', 'server imports bundled client']) {
    expect(findings.some(message => message.includes(rule)), rule).toBe(true);
  }
  expect(findings).toContain('observability/scene/scene.ts: private or undeclared dependency: node:fs');
  expect(findings).toContain('observability/index.ts: bypasses state read model: state/sql.generated.ts');
});
