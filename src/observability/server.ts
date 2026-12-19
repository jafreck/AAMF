import { once } from 'node:events';
import { Server, type ServerResponse } from 'node:http';
import { markdown } from '../reporting/index.ts';
import { maxAttempts } from './model.ts';
import { createObservations } from './observations.ts';
import { page } from './page.ts';
import type { Snapshot } from './projection.ts';
import { SseRevisions, invalidation, type RunInvalidation } from './sse.ts';

class DashboardServer extends Server {
  readonly streams = new Set<ServerResponse>();

  override close(callback?: (error?: Error) => void) {
    for (const stream of this.streams) stream.end();
    return super.close(callback);
  }
}

export async function serve(file: string, port: number): Promise<Server> {
  const observations = createObservations(file);
  const server = new DashboardServer();
  const clients = server.streams;
  const revisions = new SseRevisions();
  let snapshot: Snapshot | null = null;
  let json = '';
  let availability = observations.availability();
  function publish(value: RunInvalidation) {
    const next = revisions.next(value);
    if (next) for (const client of clients) send(client, next);
  }
  function refresh() {
    const state = observations.availability();
    if (state !== 'ready') {
      availability = state;
      snapshot = null;
      json = '';
      publish(invalidation(state));
      return;
    }
    const next = snapshot ? observations.changed(snapshot.marker) : observations.snapshot();
    if (next) {
      snapshot = next;
      json = JSON.stringify(next);
    }
    availability = state;
    publish(invalidation(state, snapshot?.marker));
  }
  function send(client: ServerResponse, data: string) {
    if (client.writableEnded || client.destroyed) return;
    if (client.writableNeedDrain) {
      client.destroy();
      return;
    }
    client.write(data);
  }
  refresh();
  server.on('request', (request, response) => {
    const { host, origin } = request.headers;
    const address = server.address();
    const localPort = address && typeof address === 'object' ? address.port : null;
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; worker-src blob:; connect-src 'self'; frame-ancestors 'none'");
    const suffix = localPort === 80 ? '' : `:${localPort}`;
    if ((host !== `127.0.0.1${suffix}` && host !== `localhost${suffix}`) || (origin && origin !== `http://${host}`)) {
      return response.writeHead(403).end();
    }
    if (request.method !== 'GET') return response.writeHead(405, { Allow: 'GET' }).end();
    let url: URL;
    try {
      url = new URL(request.url ?? '/', 'http://localhost');
    } catch {
      return response.writeHead(400).end();
    }
    const path = url.pathname;
    if (path === '/api/attempts') {
      const ids = url.searchParams.get('ids') ?? '';
      if (!/^\d{1,15}(,\d{1,15})*$/.test(ids) || ids.split(',').length > maxAttempts) return response.writeHead(400).end();
      const selection = ids.split(',').map(Number);
      const cursor = url.searchParams.get('cursor');
      if (cursor !== null) {
        try {
          observations.validateCursor(JSON.parse(cursor), 'inspector', selection.join(','), 'id');
        } catch {
          return response.writeHead(409).end('Stale cursor');
        }
      }
      const result = observations.inspector(selection);
      response.setHeader('X-Evidence-State', result.state);
      if (result.state === 'unreadable' || result.state === 'unavailable') return response.writeHead(503).end('Attempt detail unavailable');
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.value ?? []));
    }
    if (url.search || !['/', '/api/snapshot', '/report.md', '/events'].includes(path)) return response.writeHead(404).end();
    try {
      refresh();
    } catch {
      return response.writeHead(503).end('Snapshot unavailable');
    }
    if (path === '/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      clients.add(response);
      response.once('close', () => clients.delete(response));
      const current = revisions.currentEvent();
      if (current) send(response, current);
      return;
    }
    if (!snapshot) return response.writeHead(503).end(`Snapshot ${availability}`);
    switch (path) {
      case '/api/snapshot':
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(json);
        break;
      case '/report.md':
        response.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' }).end(markdown(snapshot));
        break;
      case '/':
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page(snapshot, true));
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const polling = setInterval(() => {
    if (!clients.size) return;
    try {
      refresh();
    } catch {
      for (const client of clients) client.end();
    }
  }, 1000);
  server.once('close', () => clearInterval(polling));
  return server;
}
