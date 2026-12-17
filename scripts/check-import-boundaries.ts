import { existsSync, statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, type ParserPlugin } from '@babel/parser';

export interface ModuleReference {
  readonly target: string;
  readonly names: readonly string[];
  readonly kind: 'import' | 'export';
}

const sourceExtensions = new Set(['.ts', '.tsx', '.mts', '.cts']);
const repoRoot = resolve(import.meta.dirname, '..');
const srcRoot = join(repoRoot, 'src');

const facades = new Set(['pipeline/index.ts', 'pipeline/types.ts']);
const isFacade = (target: string): boolean =>
  facades.has(target) || target === 'pipeline' || target === 'pipeline/index' || target === 'pipeline/types';
const isStage = (target: string): boolean => target === 'pipeline/stages' || target.startsWith('pipeline/stages/');

type AstNode = { readonly type: string; readonly [key: string]: unknown };

function isAstNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string';
}

function stringLiteral(value: unknown): string | undefined {
  return isAstNode(value) && value.type === 'StringLiteral' && typeof value.value === 'string'
    ? value.value
    : undefined;
}

function importNames(node: AstNode): string[] {
  if (!Array.isArray(node.specifiers)) return [];
  return node.specifiers.flatMap((specifier: unknown) => {
    if (!isAstNode(specifier)) return [];
    const name = node.type === 'ExportNamedDeclaration' ? specifier.exported : specifier.local;
    if (!isAstNode(name)) return [];
    if (typeof name.name === 'string') return [name.name];
    if (typeof name.value === 'string') return [name.value];
    return [];
  });
}

function sourceTarget(filePath: string, specifier: string): string | undefined {
  const resolved = resolve(dirname(filePath), specifier);
  const extension = extname(resolved);
  const candidates = extension === '.js'
    ? [resolved.replace(/\.js$/, '.ts'), resolved.replace(/\.js$/, '.tsx'), resolved.replace(/\.js$/, '.mts'), resolved]
    : extension
      ? [resolved]
      : [resolved, `${resolved}.ts`, `${resolved}.tsx`, `${resolved}.mts`, join(resolved, 'index.ts'), join(resolved, 'index.tsx')];
  for (const candidate of candidates) {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
    const target = relative(srcRoot, candidate).split(sep).join('/');
    if (target !== '..' && !target.startsWith('../')) return target;
  }
  return undefined;
}

function normalizedTarget(filePath: string, specifier: string): string {
  if (!specifier.startsWith('.')) return specifier;
  const target = sourceTarget(filePath, specifier);
  if (target) return target;
  return relative(srcRoot, resolve(dirname(filePath), specifier))
    .split(sep).join('/')
    .replace(/\.js$/, '.ts');
}

export function moduleReferences(filePath: string, text: string): ModuleReference[] {
  const plugins: ParserPlugin[] = extname(filePath) === '.tsx' ? ['typescript', 'jsx'] : ['typescript'];
  const source = parse(text, { sourceType: 'unambiguous', plugins });
  const result: ModuleReference[] = [];
  const add = (specifier: string, kind: ModuleReference['kind'], names: readonly string[] = []): void => {
    result.push({ target: normalizedTarget(filePath, specifier), names, kind });
  };

  const visit = (value: unknown): void => {
    if (!isAstNode(value)) return;
    const node = value;

    if (node.type === 'ImportDeclaration') {
      const specifier = stringLiteral(node.source);
      if (specifier) add(specifier, 'import', importNames(node));
    } else if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      const specifier = stringLiteral(node.source);
      if (specifier) add(specifier, 'export', importNames(node));
    } else if (node.type === 'ImportExpression') {
      const specifier = stringLiteral(node.source);
      if (specifier) add(specifier, 'import');
    } else if (node.type === 'CallExpression' && Array.isArray(node.arguments) && node.arguments.length === 1) {
      const specifier = stringLiteral(node.arguments[0]);
      if (specifier && isAstNode(node.callee)) {
        if (node.callee.type === 'Import') add(specifier, 'import');
        else if (node.callee.type === 'Identifier' && node.callee.name === 'require') add(specifier, 'import');
      }
    } else if (node.type === 'TSImportType') {
      const specifier = stringLiteral(node.argument);
      if (specifier) add(specifier, 'import');
    } else if (node.type === 'TSExternalModuleReference') {
      const specifier = stringLiteral(node.expression);
      if (specifier) add(specifier, 'import');
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
      if (Array.isArray(value)) {
        for (const child of value) visit(child);
      } else {
        visit(value);
      }
    }
  };

  visit(source);
  return result;
}

export function boundaryViolations(filePath: string, text: string): string[] {
  const source = relative(srcRoot, filePath).split(sep).join('/');
  const inPipeline = source.startsWith('pipeline/');
  const inSharedServices = source.startsWith('verification/') || source.startsWith('workspace/');
  const violations: string[] = [];
  if (inPipeline && /\bPick\s*<\s*PipelineContext\s*,/.test(text)) {
    violations.push(`${source}: Pick<PipelineContext>`);
  }
  for (const ref of moduleReferences(filePath, text)) {
    if (
      (inPipeline && (facades.has(source) ? ref.kind !== 'export' : isFacade(ref.target))) ||
      (inSharedServices && (isStage(ref.target) || isFacade(ref.target)))
    ) {
      violations.push(`${source}: ${ref.target}`);
    }
  }
  return violations;
}

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : sourceExtensions.has(extname(path)) ? [path] : [];
  }));
  return files.flat().sort();
}

async function main(): Promise<void> {
  const files = await sourceFiles(srcRoot);
  const violations = (await Promise.all(files.map(async (filePath) =>
    boundaryViolations(filePath, await readFile(filePath, 'utf8')),
  ))).flat();
  if (violations.length > 0) {
    console.error(`Architecture import boundary violations:\n${violations.map((violation) => `  - ${violation}`).join('\n')}`);
    process.exitCode = 1;
    return;
  }
  console.log('Architecture import boundaries passed.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
