import { formatSseEvent, SSE_KEEPALIVE_FRAME } from '../http.ts';
import { invalidationKey, type RunInvalidation } from './model.ts';
import type { RunObservations } from './observations.ts';

export interface EventStreamTarget {
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
  writeHead(statusCode: number, headers: Record<string, string>): unknown;
  write(chunk: string): unknown;
  end(): unknown;
  once(event: 'close' | 'drain', listener: () => void): unknown;
}

interface StreamClient {
  readonly res: EventStreamTarget;
  lastKey: string;
  backpressured: boolean;
  pendingControlFrame: string | null;
  readonly close: () => void;
}

export interface EventStreamHub {
  attach(res: EventStreamTarget): () => void;
  notifyControl(payload: unknown): void;
  closeAll(): void;
}

const KEEPALIVE_INTERVAL_MS = 15_000;

export function createEventStreamHub(
  observations: Pick<RunObservations, 'invalidation'>,
  pollMs = 500,
): EventStreamHub {
  const clients = new Set<StreamClient>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastKeepaliveAt = Date.now();

  const readCurrent = (): { readonly inv: RunInvalidation; readonly key: string } | null => {
    try {
      const inv = observations.invalidation();
      return { inv, key: invalidationKey(inv) };
    } catch (error) {
      process.emitWarning(`SSE poll failed: ${String(error)}`, { code: 'RAA_SSE_POLL' });
      return null;
    }
  };

  const onDrain = (client: StreamClient) => {
    if (!clients.has(client)) return;
    client.backpressured = false;
    if (client.res.destroyed || client.res.writableEnded) {
      client.close();
      return;
    }
    if (client.pendingControlFrame !== null) {
      const frame = client.pendingControlFrame;
      client.pendingControlFrame = null;
      writeFrame(client, frame);
    }
    if (!client.backpressured && clients.has(client)) {
      const current = readCurrent();
      if (current) pushTo(client, current.inv, current.key);
    }
  };

  const writeFrame = (client: StreamClient, frame: string): boolean => {
    if (client.res.destroyed || client.res.writableEnded) {
      client.close();
      return false;
    }
    if (client.backpressured) return false;
    try {
      const ok = client.res.write(frame);
      if (ok === false) {
        client.backpressured = true;
        client.res.once('drain', () => onDrain(client));
      }
      return true;
    } catch {
      client.close();
      return false;
    }
  };

  const pushTo = (client: StreamClient, inv: RunInvalidation, key: string): boolean => {
    if (client.res.destroyed || client.res.writableEnded) {
      client.close();
      return false;
    }
    if (client.lastKey === key) return false;
    if (writeFrame(client, formatSseEvent(inv, 'invalidation'))) {
      client.lastKey = key;
      return true;
    }
    return false;
  };

  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const poll = () => {
    if (!clients.size) {
      stopTimer();
      return;
    }
    const now = Date.now();
    const sendKeepalive = now - lastKeepaliveAt >= KEEPALIVE_INTERVAL_MS;
    if (sendKeepalive) lastKeepaliveAt = now;
    const current = readCurrent();
    for (const client of clients) {
      const wrote = current ? pushTo(client, current.inv, current.key) : false;
      if (sendKeepalive && !wrote) writeFrame(client, SSE_KEEPALIVE_FRAME);
    }
  };

  return {
    attach(res) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      let closed = false;
      const client: StreamClient = {
        res,
        lastKey: '',
        backpressured: false,
        pendingControlFrame: null,
        close: () => {
          if (closed) return;
          closed = true;
          client.backpressured = false;
          client.pendingControlFrame = null;
          clients.delete(client);
          if (!clients.size) stopTimer();
          if (!res.destroyed && !res.writableEnded) res.end();
        },
      };
      clients.add(client);
      res.once('close', client.close);
      const initial = readCurrent();
      if (initial) pushTo(client, initial.inv, initial.key);
      if (timer === null && clients.size > 0) {
        lastKeepaliveAt = Date.now();
        timer = setInterval(poll, pollMs);
      }
      return client.close;
    },
    notifyControl(payload) {
      const frame = formatSseEvent(payload, 'control');
      for (const client of clients) {
        if (!writeFrame(client, frame) && client.backpressured) {
          client.pendingControlFrame = frame;
        }
      }
      poll();
    },
    closeAll() {
      stopTimer();
      for (const client of clients) client.close();
    },
  };
}
