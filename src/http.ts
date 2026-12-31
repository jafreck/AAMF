import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export type { IncomingMessage, Server, ServerResponse };

export const DEFAULT_MAX_JSON_BODY_BYTES = 256 * 1024;

export class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body too large');
    this.name = 'PayloadTooLargeError';
  }
}

export class InvalidJsonBodyError extends Error {
  constructor() {
    super('Invalid JSON body');
    this.name = 'InvalidJsonBodyError';
  }
}

export async function readJsonBody(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  options: { readonly maxBytes?: number; readonly allowEmpty?: boolean } = {},
): Promise<unknown> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_JSON_BODY_BYTES;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  if (total === 0) {
    if (options.allowEmpty) return {};
    throw new InvalidJsonBodyError();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new InvalidJsonBodyError();
  }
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
  handler: (req: IncomingMessage, res: ServerResponse, server: Server) => void,
  options: { readonly port?: number } = {},
): Promise<Server> {
  const server = createServer((req, res) => handler(req, res, server));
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
