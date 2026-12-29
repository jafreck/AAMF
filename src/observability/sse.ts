import { invalidationKey, type RunInvalidation } from './model.ts';
import type { RunObservations } from './observations.ts';

export interface EventStreamTarget {
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
  writeHead(statusCode: number, headers: Record<string, string>): unknown;
  write(chunk: string): unknown;
  end(): unknown;
  once(event: 'close', listener: () => void): unknown;
}

interface StreamClient {
  readonly res: EventStreamTarget;
  lastKey: string;
  readonly close: () => void;
}

export interface EventStreamHub {
  attach(res: EventStreamTarget): () => void;
  notifyControl(payload: unknown): void;
  closeAll(): void;
}

export function createEventStreamHub(
  observations: Pick<RunObservations, 'invalidation'>,
  pollMs = 500,
): EventStreamHub {
  const clients = new Set<StreamClient>();
  let timer: ReturnType<typeof setInterval> | null = null;

  const readCurrent = (): { readonly inv: RunInvalidation; readonly key: string } | null => {
    try {
      const inv = observations.invalidation();
      return { inv, key: invalidationKey(inv) };
    } catch (error) {
      process.emitWarning(`SSE poll failed: ${String(error)}`, { code: 'RAA_SSE_POLL' });
      return null;
    }
  };

  const pushTo = (client: StreamClient, inv: RunInvalidation, key: string) => {
    if (client.res.destroyed || client.res.writableEnded) {
      client.close();
      return;
    }
    if (client.lastKey === key) return;
    client.lastKey = key;
    const frame = `event: invalidation\ndata: ${JSON.stringify(inv)}\n\n`;
    try {
      client.res.write(frame);
    } catch {
      client.close();
    }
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
    const current = readCurrent();
    if (!current) return;
    for (const client of clients) {
      pushTo(client, current.inv, current.key);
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
        close: () => {
          if (closed) return;
          closed = true;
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
        timer = setInterval(poll, pollMs);
      }
      return client.close;
    },
    notifyControl(payload) {
      const frame = `event: control\ndata: ${JSON.stringify(payload)}\n\n`;
      for (const client of clients) {
        if (client.res.destroyed || client.res.writableEnded) {
          client.close();
          continue;
        }
        try {
          client.res.write(frame);
        } catch {
          client.close();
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
