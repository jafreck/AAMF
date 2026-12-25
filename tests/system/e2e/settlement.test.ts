import '../../shared/migration.ts';
import { scriptCommands } from '../../shared/sandbox.ts';
import { fixture } from '../../shared/verification.ts';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { result, type Dispatch } from '../../../src/contracts.ts';
import { readFacts } from '../../../src/state/read-facts.ts';

it('requires a provisional unit verdict and exact cold oracle proof before recording both settlements', async () => {
  const { database, migrate } = await import('../../../src/run.ts');
  const { open } = await import('../../../src/state/schema.ts');
  const { spec, env } = await fixture();
  spec.target.outputPath = join(dirname(env.cwd), 'integrated');
  spec.target.commands = { build: 'build', test: 'tests', testRunner: 'json', unitBoundaryCheck: 'boundary {unit}', lint: 'lint {unit}' };
  const sources = ['expected.c', 'api.c'];
  for (const file of sources) await writeFile(join(env.sourceRoot, file), '42');
  spec.oracle = { captureCommand: 'capture', verifyCommand: 'compare' };
  spec.requirements = [{ id: 'durability', description: 'Keep committed data durable.' }];
  scriptCommands(async ({ command, args, cwd, env }) => {
    const full = args?.length ? [command, ...args].join(' ') : command;
    if (full.includes('oxlint') && full.includes('--format json')) return { stdout: '{"diagnostics":[]}' };
    if (!env?.AAMF_ORACLE_DIR) throw new Error('Missing oracle directory');
    const baseline = join(env.AAMF_ORACLE_DIR, 'value');
    switch (full) {
      case 'capture': await writeFile(baseline, await readFile(join(cwd, 'expected.c'))); break;
      case 'compare': return { exitCode: (await readFile(join(cwd, 'src/index.js'), 'utf8')).includes(await readFile(baseline, 'utf8')) ? 0 : 1 };
      case 'mutate': await writeFile(join(cwd, 'src/index.js'), 'export const answer = 0;'); break;
      case 'boundary api': expect(await readFile(join(cwd, 'api/export.js'), 'utf8')).toContain('answer'); break;
      case 'tests': return { stdout: JSON.stringify({ total: 1, passed: 1, skipped: 0, failed: 0 }) };
      case 'boundary math':
      case 'build': break;
      default: expect(full).toBe(`lint ${env.AAMF_UNIT_ID}`);
    }
    return {};
  });
  let omit = true;
  const dispatch: Dispatch = async (a, { cwd }) => {
    const success = { status: 'pass', summary: 'reviewed' };
    if (a.role === 'planner') return result.parse({
      ...success, plan: {
        architecture: 'library', finalization: { tests: ['e2e.test.js'], documentation: ['README.md'] },
        obligations: [{ id: 'value', description: 'same value' }, { id: 'surface', description: 'package' }],
        units: [{ id: 'math', root: 'src', contract: 'answer', tasks: [
          { id: 'port', paths: ['src/index.js', 'src/index.test.js'], sources: ['expected.c'],
            description: 'implement', obligations: ['value'] },
        ] }, { id: 'api', root: 'api', publicBoundary: true, contract: 're-export', dependsOn: ['math'], tasks: [
          { id: 'expose', paths: ['api/export.js'], sources: ['api.c'], description: 'expose', obligations: ['surface'] },
        ] }],
      },
    });
    if (a.role === 'implementer') {
      if (a.job === 'scaffold') {
        await mkdir(join(cwd, 'src'), { recursive: true });
        await writeFile(join(cwd, 'package.json'), '{"name":"settlement","private":true,"type":"module"}\n');
        await writeFile(join(cwd, 'src/index.js'), 'export {};\n');
        return result.parse({ ...success, outputFiles: ['package.json', 'src/index.js'] });
      }
      if (a.scope.includes('api/export.js')) {
        await mkdir(join(cwd, 'api'), { recursive: true });
        await writeFile(join(cwd, 'api/export.js'), 'export { answer } from "../../src/index.js";');
        return result.parse({ ...success, outputFiles: ['api/export.js'] });
      }
      await writeFile(join(cwd, 'src/index.js'), 'export const answer = 42;');
      await writeFile(join(cwd, 'src/index.test.js'), `import { test } from 'node:test';
        import { answer } from './index.js'; test('even', () => { if (answer % 2 !== 0) throw Error(); });`);
      return result.parse({ ...success, outputFiles: ['src/index.js', 'src/index.test.js'] });
    }
    if (a.role !== 'auditor') throw new Error(`Unexpected role: ${a.role}`);
    const witnessed = a.obligations.filter(id => !(omit && a.job === 'verdict' && id === 'value'));
    return result.parse({ ...success, witnessed, checkedFiles: a.scope,
      citations: witnessed.map(id => ({ id, path: a.scope[0], reason: 'Checked against the assigned behavior' })) });
  };
  const adapters = { dispatch, index: async () => ({
    fingerprint: 'source', root: env.sourceRoot, files: sources, overview: 'answer', context: async () => '42',
  }) };
  const signal = env.signal;
  await expect(migrate(spec, 'run', 'verified', signal, adapters)).rejects.toThrow(/Missing obligation verdict/);
  {
    using db = open(database(spec), true);
    const facts = readFacts(db);
    expect(facts.decisions.filter(item => item.name === 'verified' && item.applicable === 1)).toHaveLength(0);
    expect(db.prepare(`SELECT c.unit,v.assessment status FROM certificates c JOIN verifications v ON v.id=c.verification
      ORDER BY c.unit`).all()).toEqual([{ unit: 'api', status: 'provisional' }, { unit: 'math', status: 'provisional' }]);
  }
  omit = false;
  const accepted = await migrate(spec, 'resume', 'verified', signal, adapters);
  using db = open(database(spec), true);
  const facts = readFacts(db);
  const cold = facts.verifications.find(item => item.attempt === accepted.attempt && item.kind === 'cold' && item.subject === accepted.tree);
  expect(cold).toBeDefined();
  const coldGates = facts.gates.filter(item => item.verification === cold!.id && item.passed === 1).map(item => item.name);
  expect(coldGates).toEqual(expect.arrayContaining(['oracle-verify', 'cold-boundary:api', 'cold-lint:math']));
  const settlements = facts.settlements
    .filter(item => item.attempt === accepted.attempt && item.subject === accepted.tree)
    .map(({ obligation, kind, status, shard }) => ({ obligation, kind, status, shard }))
    .sort((a, b) => a.obligation.localeCompare(b.obligation) || a.shard.localeCompare(b.shard));
  expect(settlements).toEqual([
    { obligation: 'contract-api', kind: 'provisional', status: 'satisfied', shard: 'unit:api' },
    { obligation: 'durability', kind: 'provisional', status: 'satisfied', shard: 'unit:api' },
    { obligation: 'durability', kind: 'provisional', status: 'satisfied', shard: 'unit:math' },
    { obligation: 'surface', kind: 'provisional', status: 'satisfied', shard: 'unit:api' },
    { obligation: 'value', kind: 'provisional', status: 'satisfied', shard: 'unit:math' },
  ]);
});
