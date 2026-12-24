import '../../shared/migration.ts';
import { source } from '../../shared/knowledge.ts';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { result, type Dispatch, type Verify } from '../../../src/contracts.ts';
import * as knowledge from '../../../src/knowledge/index.ts';
import { validate } from '../../../src/knowledge/plan.ts';
import { database, migrate } from '../../../src/run.ts';
import { schema } from '../../../src/spec.ts';
import { accepted, frozen, proposed } from '../../../src/state/identity.ts';
import { open } from '../../../src/state/schema.ts';

it('reopens init and a corrected proposal, then freezes the verified scaffold atomically after interruption', async () => {
  const dir = resolve('freeze');
  const spec = schema.parse({
    projectName: 'freeze', source: { path: join(dir, 'source'), language: 'js' },
    target: { language: 'js', outputPath: join(dir, 'target') },
    pipeline: { stateDir: join(dir, 'state') },
  });
  const snapshot = { ...source, root: spec.source.path, files: ['api.js'] };
  vi.spyOn(knowledge, 'validatePlan').mockImplementation((spec, input, plan) => validate(spec, input, plan, {
    lines: new Map([['api.js', 1]]), declarations: new Map(), edges: [],
  }));
  const signal = new AbortController().signal;
  let count = 0;
  let scaffoldCount = 0;
  const dispatch: Dispatch = async (assignment, env, ledger) => {
    const receipt = ledger.start('test', 'test', assignment.workId);
    if (assignment.role === 'implementer' && assignment.job === 'scaffold') {
      scaffoldCount++;
      await mkdir(join(env.cwd, 'src'), { recursive: true });
      await writeFile(join(env.cwd, 'package.json'), '{"name":"freeze","private":true,"type":"module"}\n');
      await writeFile(join(env.cwd, 'src/index.js'), 'export {};\n');
      ledger.finish(receipt, { input: 1 });
      return result.parse({ status: 'pass', summary: 'scaffold', outputFiles: ['package.json', 'src/index.js'] });
    }
    expect(assignment.role).toBe('planner');
    count++;
    if (count > 1) {
      expect(assignment.previous?.error).toContain('wrong.js');
      expect(assignment.previous?.proposal?.units[0].tasks[0].sources).toEqual(['wrong.js']);
    }
    ledger.finish(receipt, { input: 1 });
    return result.parse({
      status: 'pass', summary: 'port', plan: {
        architecture: 'library', finalization: { tests: ['value.test.js'], documentation: ['README.md'] },
        obligations: [{ id: 'value', description: 'same result' }],
        units: [{ id: 'math', mode: 'serial', root: '.', contract: 'math', tasks: [{
          id: 'compute', paths: ['src/index.js'], sources: [count === 1 ? 'wrong.js' : 'api.js'],
          description: 'compute', obligations: ['value'],
        }] }],
      },
    });
  };
  const verify: Verify = async subject => {
    expect(subject.scope).toBe('scaffold');
    await stat(join(subject.cwd, 'src/index.js'));
    return [{ name: 'scaffold', passed: true, diagnostics: '', durationMs: 0 }];
  };
  const adapters = { dispatch, verify, index: async () => snapshot };
  await migrate(spec, 'run', 'init', signal, adapters);
  expect(count).toBe(0);
  await migrate(spec, 'resume', 'plan', signal, adapters);
  expect(count).toBe(2);
  await expect(migrate(spec, 'resume', 'skeleton', signal, {
    ...adapters, verify: async () => { throw new Error('simulated verifier interruption'); },
  })).rejects.toThrow(/interruption/);
  using db = open(database(spec), true);
  expect(proposed(db).plan.units[0].tasks[0].ranges).toBeUndefined();
  expect(accepted(db, 'skeleton')).toBeUndefined();
  expect(() => frozen(db)).toThrow(/applicable plan/);

  await migrate(spec, 'resume', 'skeleton', signal, adapters);
  expect(accepted(db, 'skeleton')).toBeDefined();
  expect(frozen(db).plan.units[0].tasks[0].ranges).toEqual([{ path: 'api.js', start: 1, end: 1 }]);
  await expect(migrate(spec, 'resume', 'skeleton', signal, {
    ...adapters, index: async () => ({ ...snapshot, fingerprint: 'changed' }),
  })).rejects.toThrow(/source identity/i);
  expect(count).toBe(2);
  expect(scaffoldCount).toBe(1);
});
