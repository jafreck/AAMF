import { createServer, type Server } from 'node:http';
import { lorePathForRun, readLoreOverview } from '../knowledge/index.ts';
import { createObservations } from './observations.ts';
import { renderDashboardPage } from './page.ts';
import { attachEventStream } from './sse.ts';

export async function serve(dbPath: string, port = 0): Promise<Server> {
  const observations = createObservations(dbPath);
  const lorePath = lorePathForRun(dbPath);
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/') {
      const snapshot = observations.snapshot();
      const lore = readLoreOverview(lorePath);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderDashboardPage(snapshot, lore, true));
      return;
    }
    if (url.pathname === '/api/snapshot') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(observations.snapshot()));
      return;
    }
    if (url.pathname === '/api/lore') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(readLoreOverview(lorePath)));
      return;
    }
    if (url.pathname === '/api/events') {
      attachEventStream(res, observations);
      return;
    }
    if (url.pathname.startsWith('/api/attempt/')) {
      const id = Number(url.pathname.slice('/api/attempt/'.length));
      if (!Number.isInteger(id)) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Invalid attempt id' }));
        return;
      }
      const attempt = observations.attempt(id);
      if (!attempt) {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Attempt not found' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(attempt));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', () => resolveListen());
  });
  return server;
}
