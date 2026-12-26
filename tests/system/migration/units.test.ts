import { expect, it } from 'vitest';
import { latestCheckpoint } from '../../../src/state/checkpoints.ts';
import { fixture } from '../helpers/recovery.ts';

it('admits independent leaves together and reproduces the exact published commit after rewind', () => {
  const { worker, read } = fixture();
  worker('run', 'unit:lib', 'overlap');
  const first = read(db => latestCheckpoint(db)!);
  worker({ rewind: 'init' }, 'unit:lib');
  const replay = read(db => latestCheckpoint(db)!);
  expect(replay.id).not.toBe(first.id);
  expect(replay.tree).toBe(first.tree);
}, 60000);
