import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_JSON_BODY_BYTES,
  SSE_KEEPALIVE_FRAME,
  checkBearerAuth,
  formatSseEvent,
  tokensMatch,
} from '../../src/http.ts';

describe('shared HTTP primitives', () => {
  it('formats SSE events and keepalive frames consistently', () => {
    expect(DEFAULT_MAX_JSON_BODY_BYTES).toBe(256 * 1024);
    expect(SSE_KEEPALIVE_FRAME).toBe(': keepalive\n\n');
    expect(formatSseEvent({ ok: true }, 'control')).toBe('event: control\ndata: {"ok":true}\n\n');
    expect(formatSseEvent({ id: 1 })).toBe('data: {"id":1}\n\n');
  });

  it('compares tokens in constant time for strings and buffers', () => {
    expect(tokensMatch('secret-token', 'secret-token')).toBe(true);
    expect(tokensMatch(Buffer.from('secret-token', 'utf8'), 'secret-token')).toBe(true);
    expect(tokensMatch('secret-token', 'secret-tokeN')).toBe(false);
    expect(tokensMatch('secret-token', 'short')).toBe(false);
    expect(tokensMatch('secret-token', undefined)).toBe(false);
    expect(tokensMatch('secret-token', '')).toBe(false);
  });

  it('validates Bearer authorization headers strictly', () => {
    expect(checkBearerAuth('Bearer abc123', 'abc123')).toBe(true);
    expect(checkBearerAuth('Bearer abc123', Buffer.from('abc123', 'utf8'))).toBe(true);
    expect(checkBearerAuth('Bearer wrong', 'abc123')).toBe(false);
    expect(checkBearerAuth('Basic abc123', 'abc123')).toBe(false);
    expect(checkBearerAuth('bearer abc123', 'abc123')).toBe(false);
    expect(checkBearerAuth(undefined, 'abc123')).toBe(false);
  });
});
