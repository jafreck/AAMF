import { readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, posix } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { toPosixPath } from '../../src/fs.ts';

type Layer =
  | 'shared'
  | 'languages'
  | 'knowledge'
  | 'verification'
  | 'workspace'
  | 'agents'
  | 'state'
  | 'read-model'
  | 'migration'
  | 'reporting'
  | 'observability'
  | 'client'
  | 'client-bundle'
  | 'run'
  | 'backend'
  | 'entry';

const sharedFiles = new Set([
  'config.ts',
  'contracts.ts',
  'fs.ts',
  'http.ts',
  'platform.ts',
  'advisory-lock.ts',
  'sqlite.ts',
  'concurrency.ts',
  'command.ts',
  'confinement.ts',
]);
const runFiles = new Set(['run.ts', 'preflight.ts', 'task-code.ts']);

const dirLayers: Readonly<Record<string, Layer>> = {
  languages: 'languages',
  knowledge: 'knowledge',
  verification: 'verification',
  workspace: 'workspace',
  agents: 'agents',
  state: 'state',
  migration: 'migration',
  reporting: 'reporting',
  observability: 'observability',
};

const allowedLayers: Readonly<Record<Layer, readonly Layer[]>> = {
  shared: [],
  languages: ['shared'],
  knowledge: ['shared', 'languages'],
  verification: ['shared', 'languages'],
  workspace: ['shared', 'languages'],
  agents: ['shared', 'languages'],
  state: ['shared'],
  'read-model': ['shared', 'state'],
  migration: ['shared', 'languages', 'knowledge', 'workspace', 'state'],
  reporting: ['read-model'],
  observability: ['shared', 'knowledge', 'reporting', 'read-model', 'client-bundle'],
  client: ['shared', 'observability'],
  'client-bundle': [],
  run: ['shared', 'languages', 'knowledge', 'verification', 'workspace', 'agents', 'state', 'read-model', 'migration', 'reporting'],
  backend: ['shared', 'run', 'migration', 'state', 'read-model', 'reporting', 'observability'],
  entry: ['shared', 'backend', 'observability'],
};

const allowedTypeOnlyLayers: Partial<Readonly<Record<Layer, readonly Layer[]>>> = {
  observability: ['state'],
  client: ['state'],
  run: ['observability'],
};

const forbiddenExternals: Partial<Readonly<Record<Layer, ReadonlySet<string>>>> = {
  backend: new Set(['commander', 'node:process', 'process']),
  migration: new Set(['node:child_process', 'child_process', '@cadre-dev/framework/sandbox']),
};

interface EncapsulatedExternalRule {
  readonly specifiers: ReadonlySet<string>;
  readonly allowed: (file: string) => boolean;
  readonly boundary: string;
}

const encapsulatedExternals: readonly EncapsulatedExternalRule[] = [
  {
    specifiers: new Set(['node:fs', 'fs', 'node:fs/promises', 'fs/promises']),
    allowed: file => file === 'fs.ts',
    boundary: 'fs.ts',
  },
  {
    specifiers: new Set(['node:sqlite', 'sqlite']),
    allowed: file => file === 'sqlite.ts' || file === 'advisory-lock.ts' || file.startsWith('state/'),
    boundary: 'sqlite.ts, advisory-lock.ts, and state/',
  },
  {
    specifiers: new Set(['node:http', 'http']),
    allowed: file => file === 'http.ts' || file === 'observability/server.ts' || file === 'verification/mcp.ts',
    boundary: 'http.ts, observability/server.ts, and verification/mcp.ts',
  },
];

const forbiddenLocalTargets: Partial<Readonly<Record<Layer, ReadonlySet<string>>>> = {
  observability: new Set(['state/sql.generated.ts']),
  reporting: new Set(['state/sql.generated.ts']),
  client: new Set(['state/sql.generated.ts']),
};

const allowedCrossLayerTargets: Partial<Readonly<Record<Layer, ReadonlySet<string>>>> = {
  client: new Set(['contracts.ts', 'observability/model.ts']),
};

const serverPackages = new Set([
  'zod',
  'commander',
  'hono',
  'hono/body-limit',
  'hono/http-exception',
  'saxes',
  'smol-toml',
  '@hono/node-server',
  '@hono/node-server/utils/response',
  '@jafreck/lore',
  '@modelcontextprotocol/sdk',
  '@modelcontextprotocol/sdk/inMemory.js',
  '@modelcontextprotocol/sdk/server/mcp.js',
  '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js',
  '@modelcontextprotocol/sdk/types.js',
  '@cadre-dev/workspace',
  '@cadre-dev/framework/agent',
  '@cadre-dev/framework/graph',
  '@cadre-dev/framework/sandbox',
]);

const browserPackages = new Set([
  'react',
  'react-dom/client',
  '@xyflow/react',
  '@xyflow/react/dist/style.css',
  'elkjs/lib/elk.bundled.js',
]);

const forbiddenTestPackages = new Set([
  'child_process',
  'node:child_process',
  'http',
  'node:http',
  'https',
  'node:https',
  'net',
  'node:net',
  'timers',
  'node:timers',
  'timers/promises',
  'node:timers/promises',
  'playwright',
  'playwright-core',
]);

interface SuiteRule {
  readonly forbiddenSourceFiles: ReadonlySet<string>;
  readonly forbiddenDirs: readonly string[];
}

const suiteRules: Readonly<Record<'unit' | 'fake-integration', SuiteRule>> = {
  unit: {
    forbiddenSourceFiles: new Set(['src/run.ts']),
    forbiddenDirs: ['tests/system/', 'tests/fake-integration/', 'tests/live-agent/'],
  },
  'fake-integration': {
    forbiddenSourceFiles: new Set(['src/agents/provider.ts']),
    forbiddenDirs: ['tests/live-agent/'],
  },
};

const root = join(import.meta.dirname, '../..');
const source = join(root, 'src');

const packageManifest = z.object({
  dependencies: z.record(z.string(), z.string()),
  devDependencies: z.record(z.string(), z.string()),
}).parse(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')));

interface ModuleEdge {
  readonly specifier?: string;
  readonly typeOnly: boolean;
}

function classify(file: string): Layer | undefined {
  if (file === 'index.ts') return 'entry';
  if (file === 'backend.ts') return 'backend';
  if (file === 'state/read-model.ts') return 'read-model';
  if (file === 'observability/client.generated.ts') return 'client-bundle';
  if (file.startsWith('observability/client/')) return 'client';
  if (sharedFiles.has(file)) return 'shared';
  if (runFiles.has(file)) return 'run';
  const slash = file.indexOf('/');
  if (slash === -1) return undefined;
  return dirLayers[file.slice(0, slash)];
}

function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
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

function collectEdges(file: string, text: string): ModuleEdge[] {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const edges: ModuleEdge[] = [];

  function pushNode(node: ts.Node | undefined, typeOnly: boolean) {
    edges.push({
      specifier: node && ts.isStringLiteralLike(node) ? node.text : undefined,
      typeOnly,
    });
  }

  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) {
      pushNode(node.moduleSpecifier, isTypeOnlyImport(node));
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      pushNode(node.moduleSpecifier, isTypeOnlyExport(node));
    } else if (ts.isExternalModuleReference(node)) {
      pushNode(node.expression, false);
    } else if (ts.isImportTypeNode(node)) {
      pushNode(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined, true);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      pushNode(node.arguments[0], false);
    }
    ts.forEachChild(node, visit);
  }

  visit(ast);
  return edges;
}

function isSingleJsonStringLiteral(value: string): boolean {
  if (value.length < 2 || value[0] !== '"' || value.at(-1) !== '"') return false;
  for (let i = 1; i < value.length - 1; i++) {
    const ch = value[i];
    if (ch === '\\') {
      if (++i >= value.length - 1) return false;
    } else if (ch === '"') {
      return false;
    }
  }
  return true;
}

function isPlainClientBundle(text: string): boolean {
  const lines = text.split('\n');
  if (lines.length !== 4 || lines[3] !== '') return false;
  const [cssLine, codeLine, exportLine] = lines;
  if (!cssLine.startsWith('export const css: string = ') || !cssLine.endsWith(';')) return false;
  if (!codeLine.startsWith('const client: string = ') || !codeLine.endsWith(';')) return false;
  if (exportLine !== 'export default client;') return false;
  return isSingleJsonStringLiteral(cssLine.slice('export const css: string = '.length, -1))
    && isSingleJsonStringLiteral(codeLine.slice('const client: string = '.length, -1));
}

function isForbiddenContractName(name: string): boolean {
  return name.startsWith('DashboardLore') || name.startsWith('TaskCode') || name === 'CodeFileContent';
}

function collectContractPurityViolations(file: string, text: string): string[] {
  if (file !== 'contracts.ts') return [];
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const errors: string[] = [];

  function checkName(name: string | undefined) {
    if (name && isForbiddenContractName(name)) {
      errors.push(`${file}: forbidden dashboard/task-code contract declaration ${name}`);
    }
  }

  function visit(node: ts.Node) {
    if (
      ts.isInterfaceDeclaration(node)
      || ts.isTypeAliasDeclaration(node)
      || ts.isClassDeclaration(node)
      || ts.isEnumDeclaration(node)
      || ts.isFunctionDeclaration(node)
    ) {
      checkName(node.name?.text);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      checkName(node.name.text);
    } else if (ts.isExportSpecifier(node)) {
      checkName(node.name.text);
    }
    ts.forEachChild(node, visit);
  }

  visit(ast);
  return errors;
}

function sourceViolations(files: Record<string, string>): string[] {
  const errors: string[] = [];

  for (const [file, text] of Object.entries(files)) {
    const fromLayer = classify(file);
    if (!fromLayer) {
      errors.push(`${file}: unclassified source file`);
      continue;
    }
    if (fromLayer === 'client-bundle') {
      if (!isPlainClientBundle(text)) {
        errors.push(`${file}: unexpected client bundle shape`);
      }
      continue;
    }

    errors.push(...collectContractPurityViolations(file, text));

    const allowed = new Set<Layer>([fromLayer, ...allowedLayers[fromLayer]]);
    const allowedTypeOnly = new Set<Layer>(allowedTypeOnlyLayers[fromLayer] ?? []);
    const blockedExternals = forbiddenExternals[fromLayer];
    const blockedTargets = forbiddenLocalTargets[fromLayer];
    const allowedTargets = allowedCrossLayerTargets[fromLayer];

    for (const edge of collectEdges(file, text)) {
      const name = edge.specifier;
      if (!name) {
        errors.push(`${file}: unresolvable module expression`);
        continue;
      }

      if (!name.startsWith('.')) {
        if (fromLayer === 'client') {
          if (!browserPackages.has(name) || !Object.hasOwn(packageManifest.devDependencies, packageName(name))) {
            errors.push(`${file}: undeclared browser dependency ${name}`);
          }
        } else {
          if (
            !isBuiltin(name)
            && (!serverPackages.has(name) || !Object.hasOwn(packageManifest.dependencies, packageName(name)))
          ) {
            errors.push(`${file}: undeclared server dependency ${name}`);
          }
          for (const rule of encapsulatedExternals) {
            if (rule.specifiers.has(name) && !rule.allowed(file)) {
              errors.push(`${file}: forbidden external ${name} outside ${rule.boundary}`);
            }
          }
        }
        if (blockedExternals?.has(name)) {
          errors.push(`${file}: forbidden external ${name} in ${fromLayer}`);
        }
        continue;
      }

      const target = posix.join(posix.dirname(file), name);
      if (!Object.hasOwn(files, target)) {
        errors.push(`${file}: outside production graph ${name}`);
        continue;
      }
      if (blockedTargets?.has(target)) {
        errors.push(`${file}: forbidden target ${target} in ${fromLayer}`);
        continue;
      }

      const toLayer = classify(target);
      if (!toLayer) {
        errors.push(`${file}: imports unclassified target ${target}`);
        continue;
      }
      if (toLayer !== fromLayer) {
        if (edge.typeOnly && allowedTypeOnly.has(toLayer)) {
          continue;
        }
        if (!allowed.has(toLayer)) {
          errors.push(`${file}: layer ${fromLayer} may not import ${toLayer} (${target})`);
          continue;
        }
        if (allowedTargets && !allowedTargets.has(target)) {
          errors.push(`${file}: layer ${fromLayer} may not import non-browser target ${target}`);
        }
      }
    }
  }

  return errors;
}

function testSuiteViolations(files: Record<string, string>, suite: keyof typeof suiteRules): string[] {
  const rule = suiteRules[suite];
  const errors: string[] = [];

  for (const [file, text] of Object.entries(files)) {
    for (const edge of collectEdges(file, text)) {
      if (edge.typeOnly || !edge.specifier) continue;
      const name = edge.specifier;
      if (!name.startsWith('.')) {
        if (forbiddenTestPackages.has(name)) {
          errors.push(`${file}: forbidden runtime import ${name}`);
        }
        continue;
      }
      const target = posix.join(posix.dirname(file), name);
      if (rule.forbiddenSourceFiles.has(target)) {
        errors.push(`${file}: forbidden source import ${target}`);
      }
      if (rule.forbiddenDirs.some(dir => target.startsWith(dir))) {
        errors.push(`${file}: cross-suite import ${target}`);
      }
    }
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

it('keeps production files within the declared layer and dependency allowlists', () => {
  const files = readTree(source);
  expect(Object.keys(files)).toEqual(expect.arrayContaining([
    'index.ts',
    'backend.ts',
    'migration/runner.ts',
    'state/read-model.ts',
    'observability/client.generated.ts',
  ]));
  expect(sourceViolations(files)).toEqual([]);
});

it('keeps unit tests isolated from runtime I/O, src/run.ts, and other suites', () => {
  expect(testSuiteViolations(readTree(join(root, 'tests/unit'), 'tests/unit/'), 'unit')).toEqual([]);
});

it('keeps fake-integration tests isolated from runtime I/O, live providers, and live-agent tests', () => {
  expect(testSuiteViolations(readTree(join(root, 'tests/fake-integration'), 'tests/fake-integration/'), 'fake-integration')).toEqual([]);
});

it('enforces the layer matrix and allowlists directly', () => {
  const findings = sourceViolations({
    'mystery/foo.ts': '',
    'migration/runner.ts': `
      export type { Secret } from '../../outside.ts';
      import('@jafreck/lore/dist/private');
      import(path);
      import { DatabaseSync } from 'node:sqlite';
      const jobs = await Promise.all([]);
      const label = 'node_modules';
      export { jobs, label, DatabaseSync };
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
    'observability/client/main.tsx': `
      import { readFileSync } from 'node:fs';
      import { loadSpec } from '../../config.ts';
      import { serve } from '../server.ts';
      import type { Stop } from '../../contracts.ts';
      import type { DashboardLoreGraph, DashboardSnapshot } from '../model.ts';
      import type { AttemptRecord } from '../../state/store.ts';
      export { readFileSync, loadSpec, serve };
      export type { Stop, DashboardLoreGraph, DashboardSnapshot, AttemptRecord };
    `,
    'run.ts': `
      import type { TaskCodePayload } from './observability/model.ts';
      import { serve } from './observability/server.ts';
      export { serve };
      export type { TaskCodePayload };
    `,
    'observability/client.generated.ts': 'export const css: string = "body{}";\nconst client: string = "console.log(1);";\nexport default client;\n',
    'config.ts': '',
    'contracts.ts': '',
    'observability/model.ts': '',
    'observability/server.ts': '',
    'state/sql.generated.ts': '',
    'backend.ts': `import { Command } from 'commander'; export { Command };`,
    'reporting/index.ts': `import { x } from '../observability/view.ts'; export { x };`,
    'languages/pack.ts': `import { x } from '../state/store.ts'; export { x };`,
  });

  expect(findings).toEqual([
    'mystery/foo.ts: unclassified source file',
    'migration/runner.ts: outside production graph ../../outside.ts',
    'migration/runner.ts: undeclared server dependency @jafreck/lore/dist/private',
    'migration/runner.ts: unresolvable module expression',
    'migration/runner.ts: forbidden external node:sqlite outside sqlite.ts, advisory-lock.ts, and state/',
    'state/store.ts: layer state may not import migration (migration/runner.ts)',
    'observability/view.ts: layer observability may not import client (observability/client/main.tsx)',
    'observability/view.ts: layer observability may not import state (state/store.ts)',
    'observability/view.ts: forbidden target state/sql.generated.ts in observability',
    'observability/client/main.tsx: undeclared browser dependency node:fs',
    'observability/client/main.tsx: layer client may not import non-browser target config.ts',
    'observability/client/main.tsx: layer client may not import non-browser target observability/server.ts',
    'run.ts: layer run may not import observability (observability/server.ts)',
    'backend.ts: forbidden external commander in backend',
    'reporting/index.ts: layer reporting may not import observability (observability/view.ts)',
    'languages/pack.ts: layer languages may not import state (state/store.ts)',
  ]);

  expect(sourceViolations({
    'observability/client.generated.ts': `import { readFileSync } from 'node:fs'; export { readFileSync };`,
  })).toEqual([
    'observability/client.generated.ts: unexpected client bundle shape',
  ]);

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

it('enforces fs, sqlite, http, and contracts purity boundaries via AST', () => {
  expect(sourceViolations({
    'fs.ts': `
      import { readFileSync } from 'node:fs';
      import { readFile } from 'node:fs/promises';
      export { readFileSync, readFile };
    `,
    'sqlite.ts': `import { DatabaseSync } from 'node:sqlite'; export { DatabaseSync };`,
    'advisory-lock.ts': `import { DatabaseSync } from 'node:sqlite'; export { DatabaseSync };`,
    'state/schema.ts': `import { DatabaseSync } from 'node:sqlite'; export { DatabaseSync };`,
    'http.ts': `import type { IncomingMessage } from 'node:http'; export type { IncomingMessage };`,
    'observability/server.ts': `import { createServer } from 'node:http'; export { createServer };`,
    'verification/mcp.ts': `import { createServer } from 'node:http'; export { createServer };`,
    'contracts.ts': `
      export interface Plan { readonly architecture: string; }
      export const label = 'DashboardLoreGraph TaskCodePayload CodeFileContent';
    `,
    'observability/model.ts': `
      export interface DashboardLoreGraph { readonly nodes: readonly string[]; }
      export interface TaskCodePayload { readonly taskId: string; }
      export interface CodeFileContent { readonly path: string; }
    `,
  })).toEqual([]);

  expect(sourceViolations({
    'config.ts': `
      import { readFileSync } from 'node:fs';
      import { stat } from 'node:fs/promises';
      import type { Stats } from 'fs';
      const promises = await import('fs/promises');
      export { readFileSync, stat, promises };
      export type { Stats };
    `,
    'run.ts': `import type { DatabaseSync } from 'node:sqlite'; export type { DatabaseSync };`,
    'knowledge/lore.ts': `import { DatabaseSync } from 'sqlite'; export { DatabaseSync };`,
    'index.ts': `import type { Server } from 'node:http'; export type { Server };`,
    'observability/sse.ts': `import { createServer } from 'http'; export { createServer };`,
    'contracts.ts': `
      export interface DashboardLoreNode { readonly id: string; }
      export type TaskCodeSummary = { readonly id: string };
      export interface CodeFileContent { readonly content: string; }
      interface LocalHelper { readonly id: string; }
      export type { LocalHelper as DashboardLoreAlias };
    `,
  })).toEqual([
    'config.ts: forbidden external node:fs outside fs.ts',
    'config.ts: forbidden external node:fs/promises outside fs.ts',
    'config.ts: forbidden external fs outside fs.ts',
    'config.ts: forbidden external fs/promises outside fs.ts',
    'run.ts: forbidden external node:sqlite outside sqlite.ts, advisory-lock.ts, and state/',
    'knowledge/lore.ts: undeclared server dependency sqlite',
    'knowledge/lore.ts: forbidden external sqlite outside sqlite.ts, advisory-lock.ts, and state/',
    'index.ts: forbidden external node:http outside http.ts, observability/server.ts, and verification/mcp.ts',
    'observability/sse.ts: forbidden external http outside http.ts, observability/server.ts, and verification/mcp.ts',
    'contracts.ts: forbidden dashboard/task-code contract declaration DashboardLoreNode',
    'contracts.ts: forbidden dashboard/task-code contract declaration TaskCodeSummary',
    'contracts.ts: forbidden dashboard/task-code contract declaration CodeFileContent',
    'contracts.ts: forbidden dashboard/task-code contract declaration DashboardLoreAlias',
  ]);
});
