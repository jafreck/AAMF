import { expect, it } from 'vitest';
import { required } from '../../../src/state/identity.ts';
import { fixture } from '../helpers/recovery.ts';

it('admits independent leaves together and reproduces the exact published commit after rewind', () => {
  const { worker, read } = fixture();
  worker('run', 'unit:lib', 'overlap');
  const first = read(db => required(db));
  worker({ rewind: 'init' }, 'unit:lib');
  const replay = read(db => required(db));
  expect(replay.id).not.toBe(first.id);
  expect(replay.commit).toBe(first.commit);
  expect(replay.tree).toBe(first.tree);
}, 60000);
