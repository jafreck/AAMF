import { once } from 'node:events';
import { Server, type ServerResponse } from 'node:http';
import { changed, inspect } from './projection.ts';
import { details } from './detail.ts';
import { maxAttempts } from './model.ts';
import { page } from './page.ts';
import { markdown } from './report.ts';

export { inspect } from './projection.ts';
export { html } from './page.ts';
export { report } from './report.ts';

class DashboardServer extends Server {
  readonly streams = new Set<ServerResponse>();

  override close(callback?: (error?: Error) => void) {
    for (const stream of this.streams) stream.end();
    return super.close(callback);
  }
}

export async function serve(file: string, port: number): Promise<Server> {
  const server = new DashboardServer();
  let snapshot = inspect(file);
  let json = JSON.stringify(snapshot);
  const clients = server.streams;
  function send(client: ServerResponse) {
    if (client.writableEnded || client.destroyed) return;
    if (client.writableNeedDrain) {
      // A slow client can reconnect to the latest full snapshot.
      client.destroy();
      return;
    }
    client.write(`id: ${snapshot.revision}\ndata: ${json}\n\n`);
  }
  function refresh() {
    const next = changed(file, snapshot);
    if (!next) return;
    snapshot = next;
    json = JSON.stringify(next);
    for (const client of clients) send(client);
  }
  server.on('request', (request, response) => {
    const { host, origin } = request.headers;
    const address = server.address();
    const localPort = address && typeof address === 'object' ? address.port : null;
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    // The graph is laid out in a worker that the page starts from a Blob of bundled code.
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
      // Private attempt text: only the live loopback server serves it, on demand.
      const ids = url.searchParams.get('ids') ?? '';
      if (!/^\d{1,15}(,\d{1,15})*$/.test(ids) || ids.split(',').length > maxAttempts) return response.writeHead(400).end();
      let body: string;
      try {
        body = JSON.stringify(details(file, ids.split(',').map(Number)));
      } catch {
        return response.writeHead(503).end('Attempt detail unavailable');
      }
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
    }
    if (url.search || !['/', '/api/snapshot', '/report.md', '/events'].includes(path)) return response.writeHead(404).end();
    try {
      refresh();
    } catch {
      return response.writeHead(503).end('Snapshot unavailable');
    }
    switch (path) {
      case '/events':
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        clients.add(response);
        response.once('close', () => clients.delete(response));
        send(response);
        break;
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
