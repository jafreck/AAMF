import { describe, expect, it } from 'vitest';
import { errorCode, errorMessage, nullDevice, preservesPosixMode } from '../../src/platform.ts';

describe('platform primitives', () => {
  it('extracts string error codes safely', () => {
    expect(errorCode(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe('ENOENT');
    expect(errorCode({ code: 'EACCES' })).toBe('EACCES');
    expect(errorCode({ code: 42 })).toBeUndefined();
    expect(errorCode(null)).toBeUndefined();
    expect(errorCode('ENOENT')).toBeUndefined();
  });

  it('formats Error instances and unknown values with errorMessage', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage(new TypeError('bad input'))).toBe('bad input');
    expect(errorMessage('plain failure')).toBe('plain failure');
    expect(errorMessage(404)).toBe('404');
    expect(errorMessage(null)).toBe('null');
    expect(errorMessage(undefined)).toBe('undefined');
  });

  it('reports null device and POSIX mode semantics per platform', () => {
    expect(nullDevice('linux')).toBe('/dev/null');
    expect(nullDevice('darwin')).toBe('/dev/null');
    expect(nullDevice('win32')).toBe('NUL');
    expect(preservesPosixMode('linux')).toBe(true);
    expect(preservesPosixMode('darwin')).toBe(true);
    expect(preservesPosixMode('win32')).toBe(false);
  });
});
