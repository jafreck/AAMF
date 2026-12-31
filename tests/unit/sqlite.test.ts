import { describe, expect, it } from 'vitest';
import { isSqliteBusyError, sqliteErrorCode, sqlitePrimaryCode } from '../../src/sqlite.ts';

describe('sqlite error classification helpers', () => {
  it('extracts errcode, masks primary code, and identifies busy/locked errors', () => {
    expect(sqliteErrorCode({ errcode: 261 })).toBe(261);
    expect(sqliteErrorCode({ errcode: '5' })).toBeUndefined();
    expect(sqliteErrorCode(null)).toBeUndefined();

    expect(sqlitePrimaryCode({ errcode: 261 })).toBe(5);
    expect(sqlitePrimaryCode({ errcode: 262 })).toBe(6);
    expect(sqlitePrimaryCode({ errcode: 14 })).toBe(14);
    expect(sqlitePrimaryCode(new Error('plain'))).toBeUndefined();

    expect(isSqliteBusyError({ errcode: 5 })).toBe(true);
    expect(isSqliteBusyError({ errcode: 6 })).toBe(true);
    expect(isSqliteBusyError({ errcode: 261 })).toBe(true);
    expect(isSqliteBusyError({ errcode: 262 })).toBe(true);
    expect(isSqliteBusyError({ errcode: 10 })).toBe(false);
    expect(isSqliteBusyError({ errcode: 14 })).toBe(false);
  });
});
