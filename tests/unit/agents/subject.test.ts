import '../../shared/memory-workspace-fs.ts';
import { env, spec, work } from '../../shared/agent.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { materialize } from '../../../src/agents/roles.ts';
import { capture, checkChanges } from '../../../src/agents/subject.ts';

it('keeps recovery identities independent of lease paths but refuses in-place pointer changes', async () => {
  const pointer = join(env.cwd, '.git');
  writeFileSync(pointer, 'gitdir: first');
  const first = await capture(env);
  writeFileSync(pointer, 'gitdir: second');
  const second = await capture(env);
  expect(first.digest).toBe(second.digest);
  expect(() => checkChanges(materialize(spec, { ...work, scope: ['.'] }), first, second)).toThrow('outside assignment scope: .git');
});
