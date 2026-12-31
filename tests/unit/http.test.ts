import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  checkBearerAuth,
  InvalidJsonBodyError,
  PayloadTooLargeError,
  readJsonBody,
  tokensMatch,
} from '../../src/http.ts';

describe('http auth and body helpers', () => {
  it('compares tokens in constant time and parses Bearer authorization headers', () => {
    expect(tokensMatch('secret-token', 'secret-token')).toBe(true);
    expect(tokensMatch(Buffer.from('secret-token', 'utf8'), 'secret-token')).toBe(true);
    expect(tokensMatch('secret-token', 'secret-toke')).toBe(false);
    expect(tokensMatch('secret-token', 'secret-tokeX')).toBe(false);
    expect(tokensMatch('secret-token', undefined)).toBe(false);
    expect(tokensMatch('secret-token', '')).toBe(false);

    expect(checkBearerAuth('Bearer secret-token', 'secret-token')).toBe(true);
    expect(checkBearerAuth('Bearer secret-token', Buffer.from('secret-token', 'utf8'))).toBe(true);
    expect(checkBearerAuth('bearer secret-token', 'secret-token')).toBe(false);
    expect(checkBearerAuth('Basic secret-token', 'secret-token')).toBe(false);
    expect(checkBearerAuth('Bearer wrong', 'secret-token')).toBe(false);
    expect(checkBearerAuth(undefined, 'secret-token')).toBe(false);
  });

  it('reads bounded JSON bodies and throws typed errors on empty, invalid, or oversized payloads', async () => {
    expect(await readJsonBody(Readable.from(['{"ok":', 'true}']))).toEqual({ ok: true });
    expect(await readJsonBody(Readable.from([]), { allowEmpty: true })).toEqual({});
    await expect(readJsonBody(Readable.from([]))).rejects.toBeInstanceOf(InvalidJsonBodyError);
    await expect(readJsonBody(Readable.from(['{not-json']))).rejects.toBeInstanceOf(InvalidJsonBodyError);
    await expect(readJsonBody(Readable.from(['{"a":"1234567890"}']), { maxBytes: 8 })).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
  });
});
