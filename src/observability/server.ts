import { once } from 'node:events';
import { Server, type ServerResponse } from 'node:http';
import { sessionLiveness, validAttemptSelection } from '../policy/observations.ts';
import { markdown } from '../reporting/index.ts';
import { CursorError } from '../state/read-model.ts';
import { detailHeaders } from './model.ts';
import { createObservations, type RunObservations } from './observations.ts';
import { page } from './page.ts';
import type { Snapshot } from './projection.ts';
import { SseRevisions, invalidation, type RunInvalidation } from './sse.ts';

export function attemptResponse(observations: Pick<RunObservations, 'inspector'>, ids: readonly number[], cursor: string | null):
  { status: number; headers: Record<string, string>; body: string } {
  if (!ids.length || !validAttemptSelection(ids)) return { status: 400, headers: {}, body: 'Invalid attempt selection' };
  let parsed: unknown;
  let invalid = false;
  if (cursor !== null) {
    try { parsed = JSON.parse(cursor); }
    catch { invalid = true; parsed = null; }
  }
  try {
    const result = observations.inspector(ids, parsed);
    const headers: Record<string, string> = { 'X-Evidence-State': result.state };
    if (result.marker) {
      headers[detailHeaders.runId] = result.marker.runId;
      headers[detailHeaders.revision] = String(result.marker.revision);
    }
    if (invalid) return { status: 409, headers, body: 'Invalid cursor' };
    if (result.state === 'unreadable' || result.state === 'unavailable') return { status: 503, headers, body: 'Attempt detail unavailable' };
    return { status: 200, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(result.value ?? []) };
  } catch (error) {
    if (!(error instanceof CursorError)) throw error;
    return { status: 409, headers: { [detailHeaders.runId]: error.marker.runId, [detailHeaders.revision]: String(error.marker.revision) },
      body: invalid ? 'Invalid cursor' : error.message };
  }
}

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
  let lastLive = '';
  let observedLive = false;
  function publish(value: RunInvalidation) {
    const next = revisions.next(value);
    if (next) for (const client of clients) send(client, next);
  }
  function liveKey(value: Snapshot | null) {
    if (!value) return '';
    return JSON.stringify([value.liveness ?? null, value.live?.phase ?? null, value.live?.stage ?? null]);
  }
  function refresh() {
    const state = observations.availability();
    if (state !== 'ready') {
      availability = state;
      snapshot = null;
      json = '';
      lastLive = '';
      observedLive = false;
      publish(invalidation(state));
      return;
    }
    const next = snapshot ? observations.changed(snapshot.marker) : observations.snapshot();
    if (next) {
      snapshot = next;
      json = JSON.stringify(next);
      lastLive = liveKey(next);
      if (next.liveness === 'running' || next.live !== null) observedLive = true;
    } else if (snapshot) {
      const live = observations.live({ runId: snapshot.id, owner: snapshot.owner });
      const liveness = sessionLiveness(snapshot.sessions.at(-1), live.active);
      const status = liveness === 'running' && live.status && live.status.runId === snapshot.id && live.status.session === snapshot.owner
        ? live.status : null;
      if (live.active !== undefined || status !== null) observedLive = true;
      const nextKey = JSON.stringify([liveness ?? null, status?.phase ?? null, status?.stage ?? null]);
      if (nextKey !== lastLive) {
        snapshot = { ...snapshot, liveness, live: status };
        json = JSON.stringify(snapshot);
        lastLive = nextKey;
      }
    }
    availability = state;
    const current = snapshot;
    const livePayload = current && (observedLive || current.liveness === 'running' || current.live !== null)
      ? { liveness: current.liveness, phase: current.live?.phase ?? null, stage: current.live?.stage ?? null }
      : undefined;
    publish(invalidation(state, current?.marker, livePayload));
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
      if (!/^\d{1,15}(,\d{1,15})*$/.test(ids)) return response.writeHead(400).end();
      const selection = ids.split(',').map(Number);
      const result = attemptResponse(observations, selection, url.searchParams.get('cursor'));
      for (const [key, value] of Object.entries(result.headers)) response.setHeader(key, value);
      return response.writeHead(result.status).end(result.body);
    }
    if (path === '/api/lore') {
      if (url.search) return response.writeHead(404).end();
      try {
        const lore = observations.lore();
        return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ lore }));
      } catch {
        return response.writeHead(503).end('Lore database unavailable');
      }
    }
    if (path === '/api/diagnostics' && !url.search) {
      try {
        return response.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(observations.inspect('diagnostics')));
      } catch {
        return response.writeHead(503).end('Diagnostics unavailable');
      }
    }
    if (path.startsWith('/api/invocations/') && !url.search) {
      const id = path.slice('/api/invocations/'.length);
      if (!/^[a-zA-Z0-9._:-]+$/.test(id)) return response.writeHead(400).end();
      try {
        const record = observations.invocation(id);
        if (!record) return response.writeHead(404).end();
        return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(record));
      } catch {
        return response.writeHead(503).end('Invocation unavailable');
      }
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
