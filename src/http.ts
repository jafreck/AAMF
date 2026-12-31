import { timingSafeEqual } from 'node:crypto';
import { IncomingMessage, Server, ServerResponse, createServer } from 'node:http';
import { createAdaptorServer, type HttpBindings } from '@hono/node-server';

export const DEFAULT_MAX_JSON_BODY_BYTES = 256 * 1024;
export const SSE_KEEPALIVE_FRAME = ': keepalive\n\n';

export function formatSseEvent(payload: unknown, eventName?: string): string {
  const prefix = eventName ? `event: ${eventName}\n` : '';
  return `${prefix}data: ${JSON.stringify(payload)}\n\n`;
}

export function tokensMatch(expected: string | Buffer, actual: string | undefined): boolean {
  if (!actual) return false;
  const a = Buffer.isBuffer(expected) ? expected : Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function checkBearerAuth(header: string | undefined, expectedToken: string | Buffer): boolean {
  if (!header || !header.startsWith('Bearer ')) return false;
  return tokensMatch(expectedToken, header.slice('Bearer '.length));
}

export async function listenLoopbackServer(
  fetchHandler: (request: Request, env: HttpBindings) => Response | Promise<Response>,
  options: { readonly port?: number } = {},
): Promise<Server> {
  const server = createAdaptorServer({
    createServer,
    fetch: (request, env) => {
      if (!(env.incoming instanceof IncomingMessage) || !(env.outgoing instanceof ServerResponse)) {
        throw new Error('Expected HTTP/1.1 bindings');
      }
      return fetchHandler(request, { incoming: env.incoming, outgoing: env.outgoing });
    },
  });
  if (!(server instanceof Server)) {
    throw new Error('Expected HTTP/1.1 server instance');
  }
  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error) => {
      rejectListen(error);
    };
    server.once('error', onError);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', onError);
      resolveListen();
    });
  });
  return server;
}
