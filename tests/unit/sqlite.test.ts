import { describe, expect, it } from 'vitest';
import {
  isRecoverableSqliteError,
  isSqliteBusyError,
  isSqliteCantOpenError,
  isSqliteUnreadableError,
  sqliteErrorCode,
  sqlitePrimaryCode,
} from '../../src/sqlite.ts';

describe('sqlite error classification', () => {
  it('extracts raw and primary SQLite error codes', () => {
    expect(sqliteErrorCode({ errcode: 5 })).toBe(5);
    expect(sqliteErrorCode({ errcode: 261 })).toBe(261);
    expect(sqliteErrorCode({ errcode: '5' })).toBeUndefined();
    expect(sqliteErrorCode(null)).toBeUndefined();
    expect(sqliteErrorCode(new Error('plain'))).toBeUndefined();

    expect(sqlitePrimaryCode({ errcode: 5 })).toBe(5);
    expect(sqlitePrimaryCode({ errcode: 261 })).toBe(5);
    expect(sqlitePrimaryCode({ errcode: 526 })).toBe(14);
    expect(sqlitePrimaryCode(undefined)).toBeUndefined();
  });

  it('identifies busy, cantopen, and unreadable SQLite errors including extended codes', () => {
    expect(isSqliteBusyError({ errcode: 5 })).toBe(true);
    expect(isSqliteBusyError({ errcode: 6 })).toBe(true);
    expect(isSqliteBusyError({ errcode: 261 })).toBe(true);
    expect(isSqliteBusyError({ errcode: 262 })).toBe(true);
    expect(isSqliteBusyError({ errcode: 11 })).toBe(false);

    expect(isSqliteCantOpenError({ errcode: 14 })).toBe(true);
    expect(isSqliteCantOpenError({ errcode: 270 })).toBe(true);
    expect(isSqliteCantOpenError({ errcode: 11 })).toBe(false);

    for (const code of [1, 3, 10, 11, 14, 26, 257, 267, 526]) {
      expect(isSqliteUnreadableError({ errcode: code })).toBe(true);
    }
    expect(isSqliteUnreadableError({ errcode: 5 })).toBe(false);
    expect(isSqliteUnreadableError({ errcode: 19 })).toBe(false);
    expect(isSqliteUnreadableError(new Error('no errcode'))).toBe(false);
  });

  it('identifies recoverable SQLite errors by string code prefix and ERR_SQLITE_ERROR errcode', () => {
    expect(isRecoverableSqliteError({ code: 'SQLITE_CORRUPT' })).toBe(true);
    expect(isRecoverableSqliteError({ code: 'SQLITE_CORRUPT_VTAB' })).toBe(true);
    expect(isRecoverableSqliteError({ code: 'SQLITE_NOTADB' })).toBe(true);
    expect(isRecoverableSqliteError({ code: 'SQLITE_ERROR' })).toBe(true);
    expect(isRecoverableSqliteError({ code: 'SQLITE_CANTOPEN_ISDIR' })).toBe(true);
    expect(isRecoverableSqliteError({ code: 'SQLITE_BUSY' })).toBe(false);
    expect(isRecoverableSqliteError({ code: 'ENOENT' })).toBe(false);

    expect(isRecoverableSqliteError({ code: 'ERR_SQLITE_ERROR' })).toBe(true);
    expect(isRecoverableSqliteError({ code: 'ERR_SQLITE_ERROR', errcode: 1 })).toBe(true);
    expect(isRecoverableSqliteError({ code: 'ERR_SQLITE_ERROR', errcode: 11 })).toBe(true);
    expect(isRecoverableSqliteError({ code: 'ERR_SQLITE_ERROR', errcode: 267 })).toBe(true);
    expect(isRecoverableSqliteError({ code: 'ERR_SQLITE_ERROR', errcode: 14 })).toBe(true);
    expect(isRecoverableSqliteError({ code: 'ERR_SQLITE_ERROR', errcode: 26 })).toBe(true);
    expect(isRecoverableSqliteError({ code: 'ERR_SQLITE_ERROR', errcode: 5 })).toBe(false);
    expect(isRecoverableSqliteError({ code: 'ERR_SQLITE_ERROR', errcode: 10 })).toBe(false);
  });
});
