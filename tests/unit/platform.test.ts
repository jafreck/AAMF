import { describe, expect, it } from 'vitest';
import { errorCode, nullDevice, preservesPosixMode } from '../../src/platform.ts';

describe('platform leaf helpers', () => {
  it('extracts error codes and reports platform defaults', () => {
    expect(errorCode(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe('ENOENT');
    expect(errorCode({ code: 42 })).toBeUndefined();
    expect(errorCode(null)).toBeUndefined();

    expect(nullDevice('linux')).toBe('/dev/null');
    expect(nullDevice('darwin')).toBe('/dev/null');
    expect(nullDevice('win32')).toBe('NUL');

    expect(preservesPosixMode('linux')).toBe(true);
    expect(preservesPosixMode('darwin')).toBe(true);
    expect(preservesPosixMode('win32')).toBe(false);
  });
});
