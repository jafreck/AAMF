#!/usr/bin/env node
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { Assignment } from '../../src/contracts.ts';

export const source = 'export function twice(n: number): number { return n * 2; }\n';
export const binary = Buffer.from([0, 1, 10, 13, 255]);
export const implementation = 'export function twice(n) { return n + n; }\n';
export const mutation = 'export function twice(n) { return Math.abs(n) * 2; }\n';
export const unitTest = `import { test } from 'node:test';
import { strictEqual } from 'node:assert';
import { twice } from './src/index.js';
test('positive', () => strictEqual(twice(9), 18));\n`;

export function initialize(root: string, agents: object) {
  mkdirSync(join(root, 'source'), { recursive: true });
  writeFileSync(join(root, 'source/twice.ts'), source);
  writeFileSync(join(root, 'source/fixture.bin'), binary);
  const config = {
    version: 2, projectName: 'qualification',
    guidance: 'Provide the named ES module export twice in src/index.js. Preserve signed and fractional inputs.',
    source: { path: './source', language: 'typescript',
      assets: [{ path: 'fixture.bin', targetPath: 'data/fixture.bin', role: 'deliverable' }] },
    target: { outputPath: './target', language: 'javascript' },
    pipeline: { stateDir: './state' }, agents,
    verification: { offlineVerify: true, auditMode: 'every-task' },
    oracle: {
      captureCommand: `node --input-type=module -e "import {writeFileSync} from 'node:fs'; import {join} from 'node:path'; import {twice} from './twice.ts'; writeFileSync(join(process.env.AAMF_ORACLE_DIR,'answer'), String(twice(-11))+'\\n')"`,
      verifyCommand: `node --input-type=module -e "import {twice} from './src/index.js'; import {readFileSync} from 'node:fs'; import {join} from 'node:path'; if(String(twice(-11))!==readFileSync(join(process.env.AAMF_ORACLE_DIR,'answer'),'utf8').trim()) process.exit(1)"`,
    },
  };
  writeFileSync(join(root, 'migration.config.json'), JSON.stringify(config));
  return config;
}

interface Port {
  architecture: string;
  entry: string;
  scaffold: Record<string, string>;
  tests: Record<string, string>;
  task: Record<string, string>;
  docs: string;
}

function answer(work: Assignment, port: Port) {
  const pass = { status: 'pass', summary: 'Signed arithmetic' };
  if (work.role === 'planner') return {
    ...pass, plan: {
      architecture: port.architecture, fileMappings: { 'twice.ts': port.entry },
      obligations: [{ id: 'signed', description: 'Double signed numbers' }],
      finalization: { tests: Object.keys(port.tests), documentation: ['README.md'] },
      units: [{
        id: 'math', root: '.', contract: 'Export twice', mode: 'serial',
        tasks: [{ id: 'multiply', description: 'Port twice', sources: ['twice.ts'],
          paths: Object.keys(port.task), obligations: ['signed'] }],
      }],
    },
  };
  if (work.role === 'auditor') {
    const parity = work.job === 'discovery' || work.job === 'verdict' ? JSON.parse(work.instructions).sourceParity : {};
    const checkedFiles = readdirSync('.', { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => relative('.', join(entry.parentPath, entry.name)))
      .filter(file => work.scope.some(path => path === '.' || path === file || file.startsWith(`${path}/`))).sort();
    if (checkedFiles.includes(port.entry) && readFileSync(port.entry, 'utf8') !== port.task[port.entry]) {
      throw new Error('Unexpected arithmetic');
    }
    return {
      ...pass, checkedFiles, witnessed: work.obligations,
      citations: work.obligations.map(id => ({
        id, path: parity[id] ?? (checkedFiles.includes(port.entry) ? port.entry : checkedFiles[0]),
        reason: 'twice adds the input to itself, preserving sign',
      })),
    };
  }
  let files: Record<string, string>;
  switch (work.role) {
    case 'implementer': files = work.job === 'scaffold' ? port.scaffold : port.task; break;
    case 'finalizer': files = work.job === 'docs' ? { 'README.md': port.docs } : port.tests; break;
    default: throw new Error(`Unexpected assignment: ${JSON.stringify(work.findings)}`);
  }
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return { ...pass, outputFiles: Object.keys(files) };
}

export function respond(port: Port) {
  const args = process.argv.slice(2);
  if (args.includes('--version')) console.log('1.0.0 (fixture)');
  else if (args.includes('--help')) console.log('--output-format --model --append-system-prompt --strict-mcp-config --tools --add-dir');
  else {
    const work: Assignment = JSON.parse(args[args.indexOf('-p') + 1].split('Assignment JSON:\n')[1]);
    console.log(JSON.stringify({ result: JSON.stringify(answer(work, port)), usage: { input_tokens: 15, output_tokens: 6 } }));
  }
}

if (import.meta.main) respond({
  architecture: 'ES modules', entry: 'src/index.js',
  scaffold: {
    'package.json': '{"name":"qualification","version":"0.1.0","private":true,"type":"module"}\n',
    'package-lock.json': '{"name":"qualification","version":"0.1.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"qualification","version":"0.1.0"}}}\n',
    'src/index.js': 'export {};\n',
  },
  task: { 'src/index.js': implementation, 'twice.test.js': unitTest },
  tests: { 'public.test.js': unitTest.replace('positive', 'zero').replace('twice(9), 18', 'twice(0), 0') },
  docs: 'Run `node --test`. The ES module exports twice; twice(-3) returns -6.\n',
});
