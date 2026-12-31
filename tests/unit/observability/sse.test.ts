import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunInvalidation } from '../../../src/observability/model.ts';
import { createEventStreamHub, type EventStreamTarget } from '../../../src/observability/sse.ts';

class FakeStream implements EventStreamTarget {
  destroyed = false;
  writableEnded = false;
  readonly chunks: string[] = [];
  failOnWrite = false;
  backpressureNext = false;
  private closeListeners: (() => void)[] = [];
  private drainListeners: (() => void)[] = [];

  writeHead(_statusCode: number, _headers: Record<string, string>): void {}

  write(chunk: string): boolean {
    if (this.failOnWrite) throw new Error('EPIPE');
    this.chunks.push(chunk);
    if (this.backpressureNext) {
      this.backpressureNext = false;
      return false;
    }
    return true;
  }

  end(): void {
    this.writableEnded = true;
    this.emitClose();
  }

  once(event: 'close' | 'drain', listener: () => void): void {
    if (event === 'close') this.closeListeners.push(listener);
    else this.drainListeners.push(listener);
  }

  emitClose(): void {
    const listeners = this.closeListeners;
    this.closeListeners = [];
    for (const listener of listeners) listener();
  }

  emitDrain(): void {
    const listeners = this.drainListeners;
    this.drainListeners = [];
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

  it('coalesces control frames while backpressured and flushes control and invalidation on drain', () => {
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
    const slow = new FakeStream();
    slow.backpressureNext = true;

    hub.attach(slow);
    expect(slow.chunks).toHaveLength(1);

    hub.notifyControl({ seq: 1, active: true });
    hub.notifyControl({ seq: 2, active: false });
    current = { ...current, revision: 2, liveDetail: 'unit beta' };
    vi.advanceTimersByTime(100);
    expect(slow.chunks).toHaveLength(1);

    slow.emitDrain();
    expect(slow.chunks).toHaveLength(3);
    expect(slow.chunks[1]).toBe('event: control\ndata: {"seq":2,"active":false}\n\n');
    expect(slow.chunks[2]).toContain('"revision":2');
    expect(slow.chunks[2]).toContain('"liveDetail":"unit beta"');

    hub.closeAll();
  });

  it('skips keepalive when an invalidation frame was written on the same tick and sends keepalive on idle ticks', () => {
    vi.useFakeTimers();
    let current: RunInvalidation = {
      availability: 'ready',
      runId: 'run-1',
      revision: 1,
      liveActive: false,
      livePhase: null,
      liveDetail: null,
      liveCheck: null,
    };
    const hub = createEventStreamHub({ invalidation: () => current }, 5_000);
    const client = new FakeStream();
    hub.attach(client);
    expect(client.chunks).toHaveLength(1);

    vi.advanceTimersByTime(10_000);
    expect(client.chunks).toHaveLength(1);

    current = { ...current, revision: 2 };
    vi.advanceTimersByTime(5_000);
    expect(client.chunks).toHaveLength(2);
    expect(client.chunks[1]).toContain('event: invalidation');

    vi.advanceTimersByTime(15_000);
    expect(client.chunks).toHaveLength(3);
    expect(client.chunks[2]).toBe(': keepalive\n\n');

    hub.closeAll();
  });
});
