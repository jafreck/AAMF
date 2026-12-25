import { it } from 'vitest';
import { verifyMigrationFixture } from '../../shared/migration-e2e.ts';

it('repairs an independently reproduced fractional defect before export', () => verifyMigrationFixture(true),
  process.platform === 'win32' ? 190_000 : 60_000);
