import { describe, expect, it } from 'vitest';
import {
  createBannerErrorState,
  dismissBannerError,
  resolveBannerError,
  setControlBannerError,
  setLoreBannerError,
  type BannerErrorState,
} from '../../../src/observability/client/banner.ts';

describe('observability error banner dismissal', () => {
  it('dismisses control plane errors such as Lore indexing failures and resurfaces new ones', () => {
    let state = createBannerErrorState('Lore SCIP indexing produced zero symbols');
    expect(resolveBannerError(state)).toEqual({
      source: 'control',
      message: 'Lore SCIP indexing produced zero symbols',
    });

    state = dismissBannerError(state);
    expect(resolveBannerError(state)).toBeNull();

    state = setControlBannerError(state, 'Lore SCIP indexing produced zero symbols');
    expect(resolveBannerError(state)).toBeNull();

    state = setControlBannerError(state, 'Missing SCIP indexer for rust: rust-analyzer');
    expect(resolveBannerError(state)).toEqual({
      source: 'control',
      message: 'Missing SCIP indexer for rust: rust-analyzer',
    });

    state = dismissBannerError(state);
    expect(resolveBannerError(state)).toBeNull();

    state = setControlBannerError(state, null);
    state = setControlBannerError(state, 'Missing SCIP indexer for rust: rust-analyzer');
    expect(resolveBannerError(state)).toEqual({
      source: 'control',
      message: 'Missing SCIP indexer for rust: rust-analyzer',
    });
  });

  it('keeps dismissed Lore overview fetch errors suppressed across SSE retries until recovery or new error', () => {
    let state = createBannerErrorState();
    state = setLoreBannerError(state, 'Failed to load Lore overview (HTTP 500)');
    expect(resolveBannerError(state)).toEqual({
      source: 'lore',
      message: 'Failed to load Lore overview (HTTP 500)',
    });

    state = dismissBannerError(state);
    expect(resolveBannerError(state)).toBeNull();

    state = setLoreBannerError(state, 'Failed to load Lore overview (HTTP 500)');
    expect(resolveBannerError(state)).toBeNull();

    state = setLoreBannerError(state, 'Failed to load Lore overview: invalid payload');
    expect(resolveBannerError(state)).toEqual({
      source: 'lore',
      message: 'Failed to load Lore overview: invalid payload',
    });

    state = setLoreBannerError(state, null);
    state = setLoreBannerError(state, 'Failed to load Lore overview: invalid payload');
    expect(resolveBannerError(state)).toEqual({
      source: 'lore',
      message: 'Failed to load Lore overview: invalid payload',
    });
  });

  it('dismisses stacked error sources in priority order', () => {
    let state: BannerErrorState = {
      ...createBannerErrorState('Control failure'),
      actionError: 'Action failure',
      snapshotError: 'Snapshot failure',
      loreError: 'Lore failure',
      sseError: 'SSE failure',
    };

    expect(resolveBannerError(state)?.source).toBe('action');
    state = dismissBannerError(state);
    expect(resolveBannerError(state)?.source).toBe('control');
    state = dismissBannerError(state);
    expect(resolveBannerError(state)?.source).toBe('snapshot');
    state = dismissBannerError(state);
    expect(resolveBannerError(state)?.source).toBe('lore');
    state = dismissBannerError(state);
    expect(resolveBannerError(state)?.source).toBe('sse');
    state = dismissBannerError(state);
    expect(resolveBannerError(state)).toBeNull();
  });
});
