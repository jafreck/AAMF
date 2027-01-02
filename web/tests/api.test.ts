import { afterEach, expect, it, vi } from 'vitest';
import { createControlClient } from '../src/client/api.ts';
import type { ControlStateResponse } from '../src/model.ts';
import control from './fixtures/control.json' with { type: 'json' };
import failure from './fixtures/error.json' with { type: 'json' };

afterEach(() => {
  vi.unstubAllGlobals();
});

it('sends the selected stop boundary and returns the control state', async () => {
  const state: ControlStateResponse = { ...control, config: null };
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(state));
  vi.stubGlobal('fetch', fetch);
  const result = await createControlClient('test-token').resume('unit:alpha');
  expect(fetch).toHaveBeenCalledWith('/api/resume', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-raa-token': 'test-token' },
    body: JSON.stringify({ until: 'unit:alpha' }),
  });
  expect(result).toEqual(state);
});

it('propagates a rejected control action as an error, not a state update', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(failure, { status: 501 })));
  await expect(createControlClient('test-token').start('init')).rejects.toThrow(failure.error);
});
