import { planned } from '../helpers/operations.ts';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { decide } from '../../src/migration/operations.ts';
import { required } from '../../src/state/identity.ts';
import { createVerify } from '../../src/verification/index.ts';

it('blocks both workspace and cold publication on an actual public contract regression', async () => {
  const { s, change, db, signal } = await planned();
  const verify = createVerify(s.spec);
  for (const [scope, policy] of [['workspace', 'parity'], ['cold', 'verified']] as const) {
    const name = `broken-${scope}`;
    await expect(decide({ ...s, verify }, {
      ...change, name, policy, findings: undefined, author: async cwd => {
        await writeFile(join(cwd, 'api.js'), 'export const renamed = 42;');
        await writeFile(join(cwd, 'api.test.js'), "import { test } from 'node:test'; test('ok', () => {});");
      },
    }, 1, signal)).rejects.toThrow(`${scope}-boundary:api`);
    expect(db.prepare(`SELECT json_extract(g.value,'$.passed') passed,json_extract(g.value,'$.diagnostics') diagnostics
      FROM verifications v, json_each(v.gates_json) g WHERE json_extract(g.value,'$.name')=?`).get(`${scope}-boundary:api`))
      .toEqual({ passed: 0, diagnostics: expect.stringContaining('answer') });
  }
  expect(required(db)).toEqual(change.base);
});
