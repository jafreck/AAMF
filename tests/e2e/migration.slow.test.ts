import { it } from 'vitest';
import { verifyMigrationFixture } from '../helpers/migration-e2e.ts';

it('ports a real indexed module through Node, oracle and export', () => verifyMigrationFixture(false),
  process.platform === 'win32' ? 190_000 : 60_000);
