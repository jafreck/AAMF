import { randomUUID } from 'node:crypto';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { result, type Dispatch, type Verify } from '../../src/contracts.ts';
import { schema } from '../../src/spec.ts';

it('reopens init and a corrected proposal, then freezes the verified scaffold atomically after interruption', async () => {
  const { database, migrate } = await import('../../src/run.ts');
  const { open } = await import('../../src/state/schema.ts');
  const { accepted, frozen, proposed } = await import('../../src/state/facts.ts');
  const dir = resolve(`.fixture-${randomUUID()}`);
  const spec = schema.parse({
    projectName: 'freeze', source: { path: join(dir, 'source'), language: 'js' },
    target: { language: 'js', outputPath: join(dir, 'target') },
    pipeline: { stateDir: join(dir, 'state') },
  });
  const signal = AbortSignal.timeout(35_000);
  let count = 0;
  const dispatch: Dispatch = async (assignment, _env, ledger) => {
    expect(assignment.role).toBe('architect');
    const receipt = ledger.start('test', 'test', assignment.workId);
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
  await mkdir(spec.source.path, { recursive: true });
  try {
    const original = join(spec.source.path, 'api.js');
    await writeFile(original, 'export const api = 1;\n');
    await migrate(spec, 'run', 'init', signal, { dispatch, verify });
    expect(count).toBe(0);
    await migrate(spec, 'resume', 'plan', signal, { dispatch, verify });
    expect(count).toBe(2);
    await expect(migrate(spec, 'resume', 'skeleton', signal, {
      dispatch, verify: async () => { throw new Error('simulated verifier interruption'); },
    })).rejects.toThrow(/interruption/);
    {
      using db = open(database(spec), true);
      expect(proposed(db).plan.units[0].tasks[0].ranges).toBeUndefined();
      expect(accepted(db, 'skeleton')).toBeUndefined();
      expect(() => frozen(db)).toThrow(/applicable plan/);
    }
    await migrate(spec, 'resume', 'skeleton', signal, { dispatch, verify });
    {
      using db = open(database(spec), true);
      expect(accepted(db, 'skeleton')).toBeDefined();
      expect(frozen(db).plan.units[0].tasks[0].ranges).toEqual([{ path: 'api.js', start: 1, end: 1 }]);
    }
    await writeFile(original, 'export const api = 2;\n');
    await expect(migrate(spec, 'resume', 'skeleton', signal, { dispatch, verify })).rejects.toThrow(/source identity/i);
    expect(count).toBe(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 40_000);
