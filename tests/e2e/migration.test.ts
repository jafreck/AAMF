import { fixture } from '../helpers/scripted-migration.ts';
import { repository } from '../helpers/migration.ts';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { result } from '../../src/contracts.ts';
import { accepted, frozen, required } from '../../src/state/identity.ts';

it('ports a module from proposal through audited finalization without external tools', async () => {
  const { hooks, run, spec, db } = await fixture();
  const output = new Map([
    ['src/index.js', 'export const answer = 42;'],
    ['app.test.js', `import { answer } from './src/index.js'; if (answer !== 42) throw Error();`],
    ['README.md', 'The answer is 42.'],
  ]);
  hooks.writer = async ({ scope: [path], role }, { cwd }) => {
    if (role !== 'implementer') {
      expect(await readFile(join(cwd, 'src/index.js'), 'utf8')).toBe(output.get('src/index.js'));
    }
    await writeFile(join(cwd, path), output.get(path)!);
    return result.parse({ status: 'pass', summary: role, outputFiles: [path] });
  };
  const final = await run('final');
  using ledger = db();
  expect(required(ledger)).toEqual(final);
  const boundaries = ['init', 'plan', 'skeleton', 'publish:lib', 'oracle', 'verified', 'final'];
  const decisions = boundaries.map(name => accepted(ledger, name)!);
  expect(decisions.map(item => item.name)).toEqual(boundaries);
  expect(decisions.map(item => item.id)).toEqual(decisions.map(item => item.id).sort((a, b) => a - b));
  expect(ledger.prepare(`SELECT json_extract(value,'$.obligation') obligation FROM decisions d, json_each(d.lineage_json,'$.witnesses')
    WHERE d.id=?`).all(final.id))
    .toEqual([{ obligation: 'behavior' }]);
  for (const [path, contents] of output) expect(repository(spec).show(final.commit, path)).toBe(contents);
});

it('requires a rewind before changed planning inputs can replace the accepted plan', async () => {
  const { run, rewind, spec, db } = await fixture();
  await run('plan');
  spec.guidance = ['Plan around short-lived buffers.'];

  await expect(run('plan', 'resume')).rejects.toThrow(/planning guidance changed; rewind to init/);
  spec.requirements = [{ id: 'bounded-memory', description: 'Keep memory use bounded.' }];

  await expect(run('plan', 'resume')).rejects.toThrow(/requirements changed; rewind to init/);
  const rewound = await rewind('skeleton');
  expect(rewound.name).toBe('skeleton');
  await expect(run('plan', 'resume')).rejects.toThrow(/Requested boundary plan is behind the current head skeleton/);
  expect((await run('skeleton', 'resume')).name).toBe('skeleton');

  using ledger = db();
  expect(frozen(ledger).plan.units[0].tasks[0].obligations).toContain('bounded-memory');
});
