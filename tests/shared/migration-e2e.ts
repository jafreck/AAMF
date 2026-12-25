import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect } from 'vitest';
import { inspect } from '../../src/observability/index.ts';
import { database, deliver, migrate } from '../../src/run.ts';
import { schema } from '../../src/spec.ts';
import { readAttemptDetails, readFacts } from '../../src/state/read-facts.ts';
import { open } from '../../src/state/schema.ts';
import { openGit } from '../../src/workspace/index.ts';

export async function verifyMigrationFixture(inject: boolean) {
  const dir = await mkdtemp(resolve('.port-'));
  const script = join(dir, 'fixture.mjs');
  const cli = process.platform === 'win32' ? join(dir, 'fixture.cmd') : script;
  const source = join(dir, 'source');
  const target = join(dir, 'target');
  const spec = schema.parse({
    projectName: 'arithmetic', source: { path: source, language: 'ts' },
    target: { outputPath: target, language: 'js' },
    oracle: {
      captureCommand: `node --input-type=module -e "import { writeFileSync } from 'node:fs'; import { join } from 'node:path'; import { double } from './original.ts'; writeFileSync(join(process.env.AAMF_ORACLE_DIR, 'answer'), String(double(4)) + '\\n')"`,
      verifyCommand: `node --input-type=module -e "import { double } from './src/index.js'; import { readFileSync } from 'node:fs'; import { join } from 'node:path'; if (String(double(4)) !== readFileSync(join(process.env.AAMF_ORACLE_DIR, 'answer'),'utf8').trim()) process.exit(1)"`,
    },
    agents: { runtime: 'claude-code', cliCommand: cli },
    pipeline: { stateDir: join(dir, 'state'), confinement: { enabled: true } },
  });
  try {
    await mkdir(source);
    await writeFile(join(source, 'original.ts'), 'export function double(n: number) { return n * 2; }\n');
    await writeFile(script, `#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const prompt = process.argv[process.argv.indexOf('-p') + 1];
const assignment = JSON.parse(prompt.split('Assignment JSON:\\n').at(-1));
const inject = ${inject};
const correction = assignment.recoverySubject;
if (assignment.role !== 'planner' && !Array.isArray(JSON.parse(assignment.context))) throw Error('unexpected overview');
if (correction && process.argv[process.argv.indexOf('--tools')+1] !== 'Read,Grep,Glob') throw Error('unsafe recovery');
const answer = { status: 'pass', summary: 'arithmetic' };
switch (assignment.role) {
  case 'planner':
    answer.plan = { architecture: 'ESM', obligations: [{id:'even', description:'doubles'}],
      finalization: { tests:['example.test.js'], documentation:['README.md'] },
      units: [{ id:'math', root:'.', contract:'exact arithmetic',
        tasks: [{id:'double', description:'port double', paths:['src/index.js','double.test.js'],
          sources:['original.ts'], obligations:['even']}] }] };
    break;
  case 'implementer':
    if (assignment.job === 'scaffold') {
      mkdirSync('src', { recursive: true });
      writeFileSync('package.json', '{"name":"arithmetic","private":true,"type":"module"}\\n');
      writeFileSync('src/index.js', 'export {};\\n');
      answer.outputFiles = ['package.json', 'src/index.js'];
      break;
    }
    if (correction) {
      if (!correction.error.includes('outputFiles')) throw Error('missing error');
      answer.outputFiles = correction.edits;
      break;
    }
    if (JSON.parse(assignment.instructions).mappings['original.ts'] !== 'src/index.js') throw Error('missing mapping');
    if (!existsSync('src/index.js')) throw Error('missing scaffold');
    writeFileSync('src/index.js',inject ? 'export function double(n) { return Math.trunc(n) * 2; }' : 'export function double(n) { return n * 2; }');
    writeFileSync('double.test.js', "import {test} from 'node:test'; import {double} from './src/index.js'; test('double',()=>{if(double(3)!==6)throw Error()});");
    answer.outputFiles = inject ? ['src/index.js'] : ['src/index.js','double.test.js'];
    break;
  case 'auditor': {
    answer.checkedFiles = assignment.scope.filter(existsSync);
    for (const file of answer.checkedFiles) {
      const text = readFileSync(file, 'utf8');
      if (file === 'src/index.js' && !text.includes(' * 2')) throw Error('missing arithmetic');
    }
    const parity = ['discovery','verdict'].includes(assignment.job) ? JSON.parse(assignment.instructions).sourceParity : {};
    answer.witnessed = assignment.obligations;
    answer.citations = assignment.obligations.map(id => ({id, path:parity[id] ?? 'src/index.js', line:1,
      reason: parity[id] ? 'Checked examples against double' : 'double returns n * 2'}));
    if (assignment.job === 'confirmation') {
      answer.confirmed = assignment.findings.map(f => f.id);
      answer.citations.push(...answer.confirmed.map(id => ({id,path:'src/index.js',line:1,reason:'Checked causal edit'})));
    }
    if (!inject && assignment.job === 'audit' && assignment.scope.includes('src/index.js') && assignment.scope.includes('double.test.js')) {
      if (correction) {
        if (!correction.error.includes('checked files')) throw Error('missing feedback');
      } else answer.checkedFiles = ['src/index.js'];
    }
    break;
  }
  case 'finalizer':
    if (assignment.job === 'test') {
      writeFileSync('example.test.js', "import {test} from 'node:test'; import {strictEqual} from 'node:assert'; import {double} from './src/index.js'; test('fractions',()=>strictEqual(double(0.25),0.5));");
      answer.outputFiles = ['example.test.js'];
      if (inject) {
        answer.status = 'failed';
        answer.findings = [{id:'writer-id',paths:['src/index.js'],message:'Truncating input',obligations:['even'],
          test:{path:'example.test.js',name:'fractions'}}];
      }
    } else {
      writeFileSync('README.md','double(4) returns 8');
      answer.outputFiles = ['README.md'];
    }
    break;
  case 'resolver': {
    const { observations, protectedPaths } = JSON.parse(assignment.evidence);
    const [observation] = observations;
    if (assignment.scope.join() !== 'src/index.js' || protectedPaths.join() !== 'example.test.js' ||
        observations.length !== 1 || observation.gate !== 'workspace-test' || observation.exitCode !== 1 ||
        observation.subject !== assignment.target || !/^[a-f0-9]{64}$/.test(observation.log) ||
        observation.tests.length !== 1 || observation.tests[0].path !== 'example.test.js' ||
        observation.tests[0].name !== 'fractions') throw Error('missing independent evidence');
    writeFileSync('src/index.js', 'export function double(n) { return n * 2; }');
    answer.outputFiles = ['src/index.js'];
    break;
  }
  default: throw Error(JSON.stringify(assignment.findings));
}
console.log(JSON.stringify({ result: JSON.stringify(answer), usage:{input_tokens:11,output_tokens:4,cache_read_input_tokens:7,cache_creation_input_tokens:1} }));
`, { mode: 0o755 });
    if (process.platform === 'win32') {
      await writeFile(cli, `@echo off\r\n"${process.execPath}" "%~dp0fixture.mjs" %*\r\n`);
    }
    const signal = AbortSignal.timeout(process.platform === 'win32' ? 180_000 : 55_000);
    await migrate(spec, 'run', 'plan', signal);
    await migrate(spec, 'resume', 'skeleton', signal);
    expect(inspect(database(spec)).invocations).toHaveLength(2);
    const final = await migrate(spec, 'resume', 'final', signal);
    const snapshot = inspect(database(spec));
    expect(snapshot.head?.id).toBe(final.id);
    expect(snapshot.assurance).toEqual([{ name: 'even', witnessed: true, atHead: true }]);
    expect(snapshot.gates).toContainEqual(expect.objectContaining({ name: 'cold-test', passed: 1 }));
    expect(snapshot.gates).toContainEqual(expect.objectContaining({ name: 'oracle-verify', passed: 1 }));
    expect(snapshot.usage.input.total).toBe(snapshot.invocations.length * 19);
    using db = open(database(spec), true);
    const facts = readFacts(db);
    const details = readAttemptDetails(db, facts.attempts.map(item => item.id));
    const assignmentsById = new Map(details.assignments.map(item => [item.id, item]));
    const calls = details.invocations.map(item => {
      const metered = facts.invocations.find(row => row.id === item.id)!;
      const assignment = assignmentsById.get(item.assignment)!;
      const metadata = JSON.parse(item.metadata ?? '{}') as { sharedPrefix?: string; retry?: string; backend?: string; job?: string };
      const input = JSON.parse(assignment.input) as { attempt?: number };
      return {
        cacheRead: metered.cacheRead, cacheWrite: metered.cacheWrite, model: item.model,
        shared: metadata.sharedPrefix, retry: metadata.retry, backend: metadata.backend,
        job: metadata.job, role: assignment.role, attempt: input.attempt,
      };
    });
    expect(calls.every(c => c.cacheRead === 7 && c.cacheWrite === 1 && c.backend === 'claude-code' &&
      c.shared && c.model && c.job && c.attempt === (c.role === 'resolver' || c.job === 'confirmation' ? 2 : 1))).toBe(true);
    expect(new Set(calls.map(call => call.shared)).size).toBe(1);
    expect(calls.filter(c => c.retry === 'schema')).toHaveLength(inject ? 0 : 1);
    expect(calls.filter(c => c.role === 'resolver')).toHaveLength(inject ? 1 : 0);
    expect(calls.filter(c => c.job === 'confirmation')).toHaveLength(inject ? 1 : 0);
    await deliver(spec, 'head', 'refs/heads/delivery');
    await deliver(spec, 'head', 'refs/heads/delivery');
    await using git = await openGit(spec, 'verify-delivery');
    expect(await git.observeRef('refs/heads/delivery')).toBe(final.commit);
    expect(await git.checkout(final, cwd => readFile(join(cwd, 'README.md'), 'utf8'))).toBe('double(4) returns 8');
    expect(inspect(database(spec)).head).toEqual(snapshot.head);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
