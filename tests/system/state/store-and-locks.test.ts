import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { acquireAdvisoryLock, probeAdvisoryLock } from '../../../src/advisory-lock.ts';
import { isSqliteBusyError, promoteWalDatabase } from '../../../src/sqlite.ts';
import { readHeadMarker, runAvailability } from '../../../src/state/read-model.ts';
import { claim, finish, open, SCHEMA_VERSION } from '../../../src/state/schema.ts';
import { getRun } from '../../../src/state/store.ts';
import { makeSpec } from '../../shared/fixtures.ts';

function withTempDir(body: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'raa-system-state-'));
  try {
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('on-disk SQLite state ledger availability and read-only open', () => {
  it('classifies run availability states, opens read-only ledgers, and propagates SQLITE_BUSY', () => {
    withTempDir(dir => {
      const missing = join(dir, 'missing.db');
      expect(runAvailability(missing)).toBe('absent');

      const garbage = join(dir, 'garbage.db');
      writeFileSync(garbage, 'not a sqlite database');
      expect(runAvailability(garbage)).toBe('unreadable');

      const wrongVersion = join(dir, 'wrong-version.db');
      {
        using raw = new DatabaseSync(wrongVersion);
        raw.exec('PRAGMA user_version=999');
      }
      expect(runAvailability(wrongVersion)).toBe('unsupported');

      const missingRuns = join(dir, 'missing-runs.db');
      {
        using raw = new DatabaseSync(missingRuns);
        raw.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
      }
      expect(() => open(missingRuns, true)).toThrow('Incompatible run.db schema: missing runs table');

      const dbFile = join(dir, 'run.db');
      const spec = makeSpec(dir);
      let expectedRunId: string;
      let expectedRevision: number;
      {
        using db = open(dbFile);
        const writer = claim(db, spec);
        expectedRunId = writer.runId;
        finish(writer, 'paused');
        expectedRevision = getRun(db)!.revision;
      }

      expect(runAvailability(dbFile)).toBe('ready');

      {
        using ro = open(dbFile, true);
        expect(getRun(ro)?.id).toBe(expectedRunId);
        expect(readHeadMarker(ro)).toEqual({
          runId: expectedRunId,
          revision: expectedRevision,
          owner: null,
        });
      }

      using blocker = new DatabaseSync(dbFile);
      blocker.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
      try {
        try {
          runAvailability(dbFile, 0);
          expect.unreachable();
        } catch (error) {
          expect(isSqliteBusyError(error)).toBe(true);
        }
      } finally {
        blocker.exec('ROLLBACK');
      }
    });
  });
});

describe('advisory locks', () => {
  it('supports acquire, probe, contention wrapping, and idempotent release', () => {
    withTempDir(dir => {
      const lockFile = join(dir, 'session.lock');
      expect(probeAdvisoryLock(lockFile)).toBeUndefined();

      const release = acquireAdvisoryLock(lockFile, 'Session');
      try {
        expect(probeAdvisoryLock(lockFile)).toBe(true);
        expect(() => acquireAdvisoryLock(lockFile, 'Session')).toThrow(`Session locked: ${lockFile}`);
      } finally {
        release();
      }

      expect(() => release()).not.toThrow();
      expect(probeAdvisoryLock(lockFile)).toBe(false);

      const reacquired = acquireAdvisoryLock(lockFile, 'Session');
      reacquired();
      reacquired();
    });
  });

  it('preserves the OS-level lock across in-process probeAdvisoryLock and nested acquireAdvisoryLock calls', () => {
    withTempDir(dir => {
      const lockFile = join(dir, 'os-lock.lock');
      const probeFromChild = (): string => execFileSync(
        process.execPath,
        [
          '-e',
          [
            "const { DatabaseSync } = require('node:sqlite');",
            'const db = new DatabaseSync(process.argv[1], { readOnly: true });',
            'try {',
            "  db.exec('PRAGMA busy_timeout=0');",
            "  db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').all();",
            "  process.stdout.write('unlocked');",
            '} catch (error) {',
            "  const code = error && typeof error === 'object' && 'errcode' in error ? error.errcode & 0xff : -1;",
            "  process.stdout.write(code === 5 || code === 6 ? 'locked' : `err:${code}`);",
            '} finally {',
            '  db.close();',
            '}',
          ].join('\n'),
          lockFile,
        ],
        { encoding: 'utf8' },
      );

      const release = acquireAdvisoryLock(lockFile, 'Session');
      try {
        expect(probeFromChild()).toBe('locked');
        expect(probeAdvisoryLock(lockFile)).toBe(true);
        expect(() => acquireAdvisoryLock(lockFile, 'Session')).toThrow(`Session locked: ${lockFile}`);
        expect(probeFromChild()).toBe('locked');
      } finally {
        release();
      }
      expect(probeFromChild()).toBe('unlocked');
    });
  });

  it('checkpoints staging WAL and preserves concurrent old readers during promoteWalDatabase', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'raa-system-lore-wal-'));
    try {
      const target = join(dir, 'lore.db');
      const staging = join(dir, 'lore.staging.db');

      {
        using initial = new DatabaseSync(target);
        initial.exec('PRAGMA journal_mode=WAL; CREATE TABLE items (val TEXT); INSERT INTO items VALUES (\'v1\');');
      }

      using oldReader = new DatabaseSync(target, { readOnly: true });
      expect(oldReader.prepare('SELECT val FROM items').all()).toEqual([{ val: 'v1' }]);

      {
        using staged = new DatabaseSync(staging);
        staged.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE items (val TEXT);');
        staged.exec("INSERT INTO items VALUES ('v2-from-wal');");
        expect(existsSync(`${staging}-wal`)).toBe(true);
      }

      await promoteWalDatabase(staging, target);

      expect(existsSync(staging)).toBe(false);
      expect(existsSync(`${staging}-wal`)).toBe(false);
      expect(existsSync(`${staging}-shm`)).toBe(false);
      expect(existsSync(`${target}-wal`)).toBe(false);
      expect(existsSync(`${target}-shm`)).toBe(false);

      expect(oldReader.prepare('SELECT val FROM items').all()).toEqual([{ val: 'v1' }]);

      using promoted = new DatabaseSync(target, { readOnly: true });
      expect(promoted.prepare('SELECT val FROM items').all()).toEqual([{ val: 'v2-from-wal' }]);
      expect(promoted.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects promoteWalDatabase without replacing target when an active reader blocks WAL checkpoint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'raa-system-wal-busy-'));
    try {
      const target = join(dir, 'lore.db');
      const staging = join(dir, 'lore.staging.db');

      {
        using initial = new DatabaseSync(target);
        initial.exec("CREATE TABLE items (val TEXT); INSERT INTO items VALUES ('original');");
      }

      using stagingWriter = new DatabaseSync(staging);
      stagingWriter.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE items (val TEXT); INSERT INTO items VALUES ('v1');");
      using stagingReader = new DatabaseSync(staging, { readOnly: true });
      stagingReader.exec('BEGIN');
      expect(stagingReader.prepare('SELECT val FROM items').all()).toEqual([{ val: 'v1' }]);
      stagingWriter.exec("INSERT INTO items VALUES ('v2-uncheckpointed');");

      await expect(promoteWalDatabase(staging, target)).rejects.toThrow(/Failed to checkpoint SQLite WAL before promotion/);
      expect(existsSync(staging)).toBe(true);

      using existingTarget = new DatabaseSync(target, { readOnly: true });
      expect(existingTarget.prepare('SELECT val FROM items').all()).toEqual([{ val: 'original' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects symlinks and non-empty files in both acquire and probe', () => {
    withTempDir(dir => {
      const target = join(dir, 'real.lock');
      writeFileSync(target, '');
      const link = join(dir, 'sym.lock');
      symlinkSync(target, link);
      const dangling = join(dir, 'dangling.lock');
      symlinkSync(join(dir, 'missing-target'), dangling);
      const nonEmpty = join(dir, 'non-empty.lock');
      writeFileSync(nonEmpty, 'x');

      expect(() => acquireAdvisoryLock(link, 'Workspace')).toThrow(`Invalid workspace lock: ${link}`);
      expect(() => probeAdvisoryLock(link)).toThrow(`Invalid advisory lock: ${link}`);
      expect(() => probeAdvisoryLock(dangling)).toThrow(`Invalid advisory lock: ${dangling}`);
      expect(() => probeAdvisoryLock(nonEmpty)).toThrow(`Invalid advisory lock: ${nonEmpty}`);
    });
  });

  it('rethrows non-busy errors directly instead of wrapping them as locked', () => {
    withTempDir(dir => {
      const missingParent = join(dir, 'no-such-dir', 'run.lock');
      try {
        acquireAdvisoryLock(missingParent, 'Workspace');
        expect.unreachable();
      } catch (error) {
        expect(error instanceof Error ? error.message : String(error)).not.toContain('Workspace locked:');
      }

      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const tempSub = mkdtempSync(join(dir, 'ro-'));
        chmodSync(tempSub, 0o555);
        const deniedLock = join(tempSub, 'run.lock');
        try {
          try {
            acquireAdvisoryLock(deniedLock, 'Workspace');
            expect.unreachable();
          } catch (error) {
            expect(error instanceof Error ? error.message : String(error)).not.toContain('Workspace locked:');
          }
        } finally {
          chmodSync(tempSub, 0o755);
        }
      }
    });
  });
});
