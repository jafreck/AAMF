import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunInvalidation } from '../../../src/observability/model.ts';
import { createEventStreamHub, type EventStreamTarget } from '../../../src/observability/sse.ts';

class FakeStream implements EventStreamTarget {
  destroyed = false;
  writableEnded = false;
  readonly chunks: string[] = [];
  failOnWrite = false;
  private closeListeners: (() => void)[] = [];

  writeHead(_statusCode: number, _headers: Record<string, string>): void {}

  write(chunk: string): void {
    if (this.failOnWrite) throw new Error('EPIPE');
    this.chunks.push(chunk);
  }

  end(): void {
    this.writableEnded = true;
    this.emitClose();
  }

  once(_event: 'close', listener: () => void): void {
    this.closeListeners.push(listener);
  }

  emitClose(): void {
    const listeners = this.closeListeners;
    this.closeListeners = [];
    for (const listener of listeners) listener();
  }
}

describe('createEventStreamHub', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('isolates broken client sockets so healthy clients still receive broadcasts', () => {
    vi.useFakeTimers();
    let current: RunInvalidation = {
      availability: 'ready',
      runId: 'run-1',
      revision: 1,
      liveActive: true,
      livePhase: 'executing',
      liveDetail: 'unit alpha',
      liveCheck: null,
    };
    const hub = createEventStreamHub({ invalidation: () => current }, 100);
    const broken = new FakeStream();
    const destroyed = new FakeStream();
    const healthy = new FakeStream();

    hub.attach(broken);
    hub.attach(destroyed);
    hub.attach(healthy);

    expect(broken.chunks).toHaveLength(1);
    expect(destroyed.chunks).toHaveLength(1);
    expect(healthy.chunks).toHaveLength(1);

    broken.failOnWrite = true;
    destroyed.destroyed = true;
    current = { ...current, revision: 2, liveDetail: 'unit beta' };

    vi.advanceTimersByTime(100);

    expect(broken.writableEnded).toBe(true);
    expect(destroyed.chunks).toHaveLength(1);
    expect(healthy.chunks).toHaveLength(2);
    expect(healthy.chunks[1]).toContain('"liveDetail":"unit beta"');

    hub.closeAll();
    expect(healthy.writableEnded).toBe(true);
  });
});
