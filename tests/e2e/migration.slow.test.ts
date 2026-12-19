import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { inspect } from '../../src/observability/index.ts';
import { database, deliver, migrate } from '../../src/run.ts';
import { schema } from '../../src/spec.ts';

it('ports a real indexed module through Cadre, Node tests, oracle, cold verification and export', async () => {
  const dir = await mkdtemp(resolve('.port-'));
  const cli = join(dir, 'fixture.mjs');
  const source = join(dir, 'source');
  const target = join(dir, 'target');
  const spec = schema.parse({
    projectName: 'arithmetic', source: { path: source, language: 'ts' },
    target: { outputPath: target, language: 'js' },
    oracle: {
      captureCommand: `node --input-type=module -e "import { double } from './original.ts'; console.log(double(4))" > "$AAMF_ORACLE_DIR/answer"`,
      verifyCommand: `node --input-type=module -e "import { double } from './src/index.js'; import { readFileSync } from 'node:fs'; if (String(double(4)) !== readFileSync(process.env.AAMF_ORACLE_DIR + '/answer','utf8').trim()) process.exit(1)"`,
    },
    agents: { runtime: 'claude-code', cliCommand: cli },
    pipeline: { stateDir: join(dir, 'state'), confinement: { enabled: process.platform === 'darwin' } },
  });
  try {
    await mkdir(source);
    await writeFile(join(source, 'original.ts'), 'export function double(n: number) { return n * 2; }\n');
    await writeFile(cli, `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const prompt = process.argv[process.argv.indexOf('-p') + 1];
const assignment = JSON.parse(prompt.split('Assignment JSON:\\n').at(-1));
const answer = { status: 'pass', summary: 'arithmetic' };
switch (assignment.role) {
  case 'architect':
    answer.plan = { architecture: 'ESM', obligations: [{id:'even', description:'doubles'}],
      finalization: { tests:['example.test.js'], documentation:['README.md'] },
      units: [{ id:'math', root:'.', mode:'serial', contract:'exact arithmetic',
        tasks: [{id:'double', description:'port double', paths:['src/index.js','double.test.js'],
          sources:['original.ts'], obligations:['even']}] }] };
    break;
  case 'implementer':
    if (!existsSync('src/index.js')) throw Error('missing deterministic scaffold');
    writeFileSync('src/index.js','export function double(n) { return n * 2; }');
    writeFileSync('double.test.js', "import {test} from 'node:test'; import {double} from './src/index.js'; test('double',()=>{if(double(3)!==6)throw Error()});");
    answer.outputFiles = ['src/index.js','double.test.js'];
    break;
  case 'auditor': {
    answer.checkedFiles = assignment.scope.filter(existsSync);
    for (const file of answer.checkedFiles) {
      const text = readFileSync(file, 'utf8');
      if (file === 'src/index.js' && !text.includes('return n * 2')) throw Error('missing arithmetic');
    }
    const parity = ['discovery','verdict'].includes(assignment.job) ? JSON.parse(assignment.instructions).sourceParity : {};
    answer.witnessed = assignment.obligations;
    answer.citations = assignment.obligations.map(id => ({id, path:parity[id] ?? 'src/index.js', line:1,
      reason: parity[id] ? 'Checked examples against double' : 'double returns n * 2'}));
    break;
  }
  case 'e2e-tester':
    writeFileSync('example.test.js', "import {test} from 'node:test'; import {double} from './src/index.js'; test('zero',()=>{if(double(0)!==0)throw Error()});");
    answer.outputFiles = ['example.test.js'];
    break;
  case 'doc-writer':
    writeFileSync('README.md','double(4) returns 8');
    answer.outputFiles = ['README.md'];
    break;
  default: throw Error(JSON.stringify(assignment.findings));
}
console.log(JSON.stringify({ result: JSON.stringify(answer), usage:{input_tokens:11,output_tokens:4} }));
`, { mode: 0o755 });
    const signal = AbortSignal.timeout(55000);
    await migrate(spec, 'run', 'plan', signal);
    await migrate(spec, 'resume', 'skeleton', signal);
    expect(inspect(database(spec)).invocations).toHaveLength(1);
    const final = await migrate(spec, 'resume', 'final', signal);
    const snapshot = inspect(database(spec));
    expect(snapshot.head?.id).toBe(final.id);
    expect(snapshot.assurance).toEqual([{ name: 'even', witnessed: true, atHead: true }]);
    expect(snapshot.gates).toContainEqual(expect.objectContaining({ name: 'cold-test', passed: 1 }));
    expect(snapshot.gates).toContainEqual(expect.objectContaining({ name: 'oracle-verify', passed: 1 }));
    expect(snapshot.usage.input.total).toBe(snapshot.invocations.length * 11);
    await deliver(spec, 'head', 'refs/heads/delivery');
    await deliver(spec, 'head', 'refs/heads/delivery');
    expect(execFileSync('git', ['show', 'delivery:README.md'], { cwd: target, encoding: 'utf8' })).toBe('double(4) returns 8');
    expect(inspect(database(spec)).head).toEqual(snapshot.head);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);
