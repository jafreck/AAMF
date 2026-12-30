import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { type Socket, connect as netConnect } from 'node:net';
import { type ConnectionOptions, type TLSSocket, connect as tlsConnect } from 'node:tls';
import type {
  PgColumnDescription,
  PgEndpoint,
  PgErrorFields,
  PgNotification,
  PgResultSet,
  QueryOutcome,
} from './types.ts';
import { md5Hex } from './util.ts';

export const PG_PROTOCOL_V3 = 196608;
export const PG_SSL_REQUEST = 80877103;
export const PG_GSSENC_REQUEST = 80877104;
export const PG_CANCEL_REQUEST = 80877102;

function i16(v: number): Buffer {
  const b = Buffer.allocUnsafe(2);
  b.writeInt16BE(v, 0);
  return b;
}

function i32(v: number): Buffer {
  const b = Buffer.allocUnsafe(4);
  b.writeInt32BE(v, 0);
  return b;
}

function cstr(s: string): Buffer {
  return Buffer.from(`${s}\0`, 'utf8');
}

export function encodeStartupMessage(params: Record<string, string>): Buffer {
  const body = Buffer.concat([
    ...Object.entries(params).map(([k, v]) => Buffer.from(`${k}\0${v}\0`, 'utf8')),
    Buffer.from([0]),
  ]);
  return Buffer.concat([i32(8 + body.length), i32(PG_PROTOCOL_V3), body]);
}

export function encodeInt32Request(code: number): Buffer {
  return Buffer.concat([i32(8), i32(code)]);
}

export function encodeCancelRequest(pid: number, secret: number): Buffer {
  return Buffer.concat([i32(16), i32(PG_CANCEL_REQUEST), i32(pid), i32(secret)]);
}

export function encodeFrontendMessage(typeByte: string, payload: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([Buffer.from([typeByte.charCodeAt(0)]), i32(4 + payload.length), payload]);
}

export function encodeParse(stmt: string, sql: string, oids: readonly number[] = []): Buffer {
  return encodeFrontendMessage('P', Buffer.concat([cstr(stmt), cstr(sql), i16(oids.length), ...oids.map(i32)]));
}

export function encodeBind(
  portal: string,
  stmt: string,
  params: ReadonlyArray<string | Buffer | null | undefined> = [],
  paramFormats: readonly number[] = [],
  resultFormats: readonly number[] = [],
): Buffer {
  const encodedParams = params.flatMap(p => {
    if (p === null || p === undefined) return [i32(-1)];
    const buf = Buffer.isBuffer(p) ? p : Buffer.from(String(p), 'utf8');
    return [i32(buf.length), buf];
  });
  return encodeFrontendMessage(
    'B',
    Buffer.concat([
      cstr(portal),
      cstr(stmt),
      i16(paramFormats.length),
      ...paramFormats.map(i16),
      i16(params.length),
      ...encodedParams,
      i16(resultFormats.length),
      ...resultFormats.map(i16),
    ]),
  );
}

export function encodeDescribe(kind: 'S' | 'P', name: string): Buffer {
  return encodeFrontendMessage('D', cstr(`${kind}${name}`));
}

export function encodeExecute(portal: string, maxRows = 0): Buffer {
  return encodeFrontendMessage('E', Buffer.concat([cstr(portal), i32(maxRows)]));
}

export function encodeClose(kind: 'S' | 'P', name: string): Buffer {
  return encodeFrontendMessage('C', cstr(`${kind}${name}`));
}

function readCString(buf: Buffer, offset: number): { text: string; next: number } {
  const end = buf.indexOf(0, offset);
  if (end < 0) throw new Error('Unterminated C string in PG wire message');
  return { text: buf.toString('utf8', offset, end), next: end + 1 };
}

export function parseErrorFields(payload: Buffer): PgErrorFields {
  const raw: Record<string, string> = {};
  for (let offset = 0; offset < payload.length; ) {
    const code = payload[offset++];
    if (code === 0) break;
    const { text, next } = readCString(payload, offset);
    raw[String.fromCharCode(code)] = text;
    offset = next;
  }
  return { severity: raw.V ?? raw.S ?? '', sqlstate: raw.C ?? '', message: raw.M ?? '', raw };
}

export function parseRowDescription(payload: Buffer): PgColumnDescription[] {
  const count = payload.readInt16BE(0);
  const cols: PgColumnDescription[] = [];
  let offset = 2;
  for (let i = 0; i < count; i += 1) {
    const { text: name, next } = readCString(payload, offset);
    offset = next;
    cols.push({
      name,
      tableOid: payload.readUInt32BE(offset),
      columnAttr: payload.readInt16BE(offset + 4),
      typeOid: payload.readUInt32BE(offset + 6),
      typeSize: payload.readInt16BE(offset + 10),
      typeModifier: payload.readInt32BE(offset + 12),
      formatCode: payload.readInt16BE(offset + 16),
    });
    offset += 18;
  }
  return cols;
}

export function parseParameterDescription(payload: Buffer): number[] {
  const count = payload.readInt16BE(0);
  return Array.from({ length: count }, (_, idx) => payload.readUInt32BE(2 + idx * 4));
}

export function parseDataRow(payload: Buffer, columns: readonly PgColumnDescription[] = []): Array<string | null> {
  const count = payload.readInt16BE(0);
  const values: Array<string | null> = [];
  let offset = 2;
  for (let i = 0; i < count; i += 1) {
    const len = payload.readInt32BE(offset);
    offset += 4;
    if (len === -1) {
      values.push(null);
    } else {
      const slice = payload.subarray(offset, offset + len);
      values.push((columns[i]?.formatCode ?? 0) === 1 ? `\\x${slice.toString('hex')}` : slice.toString('utf8'));
      offset += len;
    }
  }
  return values;
}

function parseScramAttrs(text: string): Record<string, string> {
  return Object.fromEntries(
    text
      .split(',')
      .map(p => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)] as const)
      .filter(([k]) => k.length > 0),
  );
}

export function parseSaslMechanisms(payload: Buffer): string[] {
  const mechs: string[] = [];
  let offset = 4;
  while (offset < payload.length && payload[offset] !== 0) {
    const { text, next } = readCString(payload, offset);
    if (text) mechs.push(text);
    offset = next;
  }
  return mechs;
}

function scramClientFinal(
  password: string,
  clientFirstBare: string,
  serverFirst: string,
  gs2Header: string,
  channelBindingData?: Buffer,
) {
  const attrs = parseScramAttrs(serverFirst);
  const iterations = Number(attrs.i ?? 0);
  if (!attrs.r || !attrs.s || !Number.isInteger(iterations) || iterations < 1) {
    throw new Error(`Invalid SCRAM server-first-message: ${serverFirst}`);
  }
  const salted = pbkdf2Sync(password, Buffer.from(attrs.s, 'base64'), iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const cbBuf = channelBindingData
    ? Buffer.concat([Buffer.from(gs2Header, 'utf8'), channelBindingData])
    : Buffer.from(gs2Header, 'utf8');
  const withoutProof = `c=${cbBuf.toString('base64')},r=${attrs.r}`;
  const authMsg = `${clientFirstBare},${serverFirst},${withoutProof}`;
  const clientSig = createHmac('sha256', storedKey).update(authMsg).digest();
  const proof = Buffer.from(clientKey.map((b, idx) => b ^ clientSig[idx])).toString('base64');
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return {
    message: `${withoutProof},p=${proof}`,
    expectedServerSig: createHmac('sha256', serverKey).update(authMsg).digest('base64'),
  };
}

class WireBufferReader {
  private socket: Socket;
  private pending: Buffer = Buffer.alloc(0);
  private waiter: (() => void) | null = null;
  private closedError: Error | null = null;

  private readonly onData = (chunk: Buffer): void => {
    this.pending = Buffer.concat([this.pending, chunk]);
    this.waiter?.();
  };
  private readonly onClose = (): void => {
    this.closedError ??= new Error('Connection closed by PostgreSQL server');
    this.waiter?.();
  };
  private readonly onError = (error: Error): void => {
    this.closedError = error;
    this.waiter?.();
  };

  constructor(socket: Socket) {
    this.socket = socket;
    this.attach(socket);
  }

  attach(socket: Socket): void {
    this.socket = socket;
    socket.on('data', this.onData).on('close', this.onClose).on('error', this.onError);
  }

  detach(): void {
    this.socket.off('data', this.onData).off('close', this.onClose).off('error', this.onError);
  }

  private wait(timeoutMs: number, label: string): Promise<void> {
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        if (this.waiter === wake) this.waiter = null;
        rej(new Error(`Timed out waiting for ${label}`));
      }, Math.max(1, timeoutMs));
      const wake = (): void => {
        clearTimeout(timer);
        this.waiter = null;
        res();
      };
      this.waiter = wake;
    });
  }

  async readByte(timeoutMs: number): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    while (this.pending.length < 1) {
      if (this.closedError) throw this.closedError;
      if (Date.now() >= deadline) throw new Error('Timed out waiting for response byte');
      await this.wait(deadline - Date.now(), 'response byte');
    }
    const byte = this.pending[0];
    this.pending = this.pending.subarray(1);
    return byte;
  }

  async readMessage(timeoutMs: number): Promise<{ type: string; payload: Buffer }> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (this.pending.length >= 5) {
        const type = String.fromCharCode(this.pending[0]);
        const length = this.pending.readInt32BE(1);
        if (length < 4) throw new Error(`Invalid PG wire message length ${length} for type ${type}`);
        if (this.pending.length >= 1 + length) {
          const payload = Buffer.from(this.pending.subarray(5, 1 + length));
          this.pending = this.pending.subarray(1 + length);
          return { type, payload };
        }
      }
      if (this.closedError) {
        if (this.pending.length > 0) throw new Error(`Connection closed with ${this.pending.length} partial bytes`);
        throw this.closedError;
      }
      if (Date.now() >= deadline) throw new Error('Timed out waiting for PG wire message');
      await this.wait(deadline - Date.now(), 'PG wire message');
    }
  }
}

export class PgStartupError extends Error {
  readonly pgError: PgErrorFields;

  constructor(pgError: PgErrorFields) {
    super(`PG startup error [${pgError.sqlstate}]: ${pgError.message}`);
    this.name = 'PgStartupError';
    this.pgError = pgError;
  }
}

export interface PgClientOptions {
  host?: string;
  port?: number;
  socketPath?: string;
  user?: string;
  database?: string;
  password?: string;
  timeoutMs?: number;
  ssl?: boolean;
  channelBinding?: 'prefer' | 'require' | 'disable';
  tlsOptions?: ConnectionOptions;
}

export interface ExtendedQueryOptions {
  sql: string;
  stmtName?: string;
  portalName?: string;
  paramOids?: readonly number[];
  params?: ReadonlyArray<string | Buffer | null | undefined>;
  paramFormats?: readonly number[];
  resultFormats?: readonly number[];
  maxRows?: number;
  describe?: boolean;
  describeStatement?: boolean;
  closeAfter?: boolean;
  timeoutMs?: number;
}

export interface QueryExecOptions {
  timeoutMs?: number;
  copyInData?: string | Buffer | ReadonlyArray<string | Buffer>;
  copyFailReason?: string;
}

export class PgWireClient {
  private readonly host: string;
  private readonly port: number;
  private readonly socketPath: string | null;
  private readonly user: string;
  private readonly database: string;
  private readonly password: string;
  private readonly timeoutMs: number;
  private readonly ssl: boolean;
  private readonly channelBinding: 'prefer' | 'require' | 'disable';
  private readonly tlsOptions: ConnectionOptions;
  private tlsPeerCertDer: Buffer | null = null;
  private socket: Socket | null = null;
  private reader: WireBufferReader | null = null;
  readonly parameters: Record<string, string> = {};
  backendPid: number | null = null;
  backendSecret: number | null = null;
  txStatus = 'I';
  readonly notifications: PgNotification[] = [];
  private closed = false;

  constructor(options: PgClientOptions = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 5432;
    this.socketPath = options.socketPath ?? null;
    this.user = options.user ?? 'postgres';
    this.database = options.database ?? 'postgres';
    this.password = options.password ?? '';
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.ssl = options.ssl ?? false;
    this.channelBinding = options.channelBinding ?? 'disable';
    this.tlsOptions = options.tlsOptions ?? {};
  }

  private openTransport(): Promise<Socket> {
    return new Promise((res, rej) => {
      const socket = this.socketPath
        ? netConnect({ path: this.socketPath })
        : netConnect({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        socket.destroy();
        rej(new Error(`Timed out connecting to PostgreSQL endpoint ${this.socketPath ?? `${this.host}:${this.port}`}`));
      }, this.timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        res(socket);
      });
      socket.once('error', err => {
        clearTimeout(timer);
        rej(err);
      });
    });
  }

  async connect(startupParams: Record<string, string> = {}): Promise<this> {
    this.socket = await this.openTransport();
    this.reader = new WireBufferReader(this.socket);
    if (this.ssl) {
      this.socket.write(encodeInt32Request(PG_SSL_REQUEST));
      const reply = String.fromCharCode(await this.reader.readByte(this.timeoutMs));
      if (reply !== 'S') throw new Error(`Server declined SSLRequest with '${reply}'`);
      this.reader.detach();
      const base = this.socket;
      this.socket = await new Promise<Socket>((res, rej) => {
        const wrapped: TLSSocket = tlsConnect({ socket: base, ...this.tlsOptions });
        const timer = setTimeout(() => {
          wrapped.destroy();
          rej(new Error('TLS handshake timed out'));
        }, this.timeoutMs);
        wrapped.once('secureConnect', () => {
          clearTimeout(timer);
          const peer = wrapped.getPeerCertificate(false);
          this.tlsPeerCertDer = peer?.raw ? Buffer.from(peer.raw) : null;
          res(wrapped);
        });
        wrapped.once('error', err => {
          clearTimeout(timer);
          rej(err);
        });
      });
      this.reader.attach(this.socket);
    }
    this.socket.write(
      encodeStartupMessage({
        user: this.user,
        database: this.database,
        client_encoding: 'UTF8',
        DateStyle: 'ISO, MDY',
        TimeZone: 'UTC',
        ...startupParams,
      }),
    );
    let scram: { bare: string; gs2Header: string; cbData?: Buffer; expectedSig: string | null } | null = null;
    while (true) {
      const msg = await this.reader.readMessage(this.timeoutMs);
      if (msg.type === 'R') {
        const authType = msg.payload.readInt32BE(0);
        if (authType === 0) continue;
        if (authType === 3) {
          this.socket.write(encodeFrontendMessage('p', cstr(this.password)));
        } else if (authType === 5) {
          const inner = md5Hex(Buffer.from(`${this.password}${this.user}`, 'utf8'));
          const hash = `md5${md5Hex(Buffer.concat([Buffer.from(inner, 'utf8'), msg.payload.subarray(4, 8)]))}`;
          this.socket.write(encodeFrontendMessage('p', cstr(hash)));
        } else if (authType === 10) {
          const mechanisms = parseSaslMechanisms(msg.payload);
          const canPlus = this.ssl && this.tlsPeerCertDer !== null && mechanisms.includes('SCRAM-SHA-256-PLUS');
          const usePlus = this.channelBinding !== 'disable' && canPlus;
          if (this.channelBinding === 'require' && !usePlus) {
            throw new Error(`Server did not advertise SCRAM-SHA-256-PLUS (offered: ${mechanisms.join(', ')})`);
          }
          if (!usePlus && !mechanisms.includes('SCRAM-SHA-256')) {
            throw new Error(`Server did not advertise SCRAM-SHA-256 (offered: ${mechanisms.join(', ')})`);
          }
          const mech = usePlus ? 'SCRAM-SHA-256-PLUS' : 'SCRAM-SHA-256';
          const gs2Header = usePlus ? 'p=tls-server-end-point,,' : 'n,,';
          const cbData = usePlus ? createHash('sha256').update(this.tlsPeerCertDer!).digest() : undefined;
          const bare = `n=,r=${randomBytes(18).toString('base64')}`;
          const first = Buffer.from(`${gs2Header}${bare}`, 'utf8');
          scram = { bare, gs2Header, cbData, expectedSig: null };
          this.socket.write(encodeFrontendMessage('p', Buffer.concat([cstr(mech), i32(first.length), first])));
        } else if (authType === 11 && scram) {
          const next = scramClientFinal(
            this.password,
            scram.bare,
            msg.payload.subarray(4).toString('utf8'),
            scram.gs2Header,
            scram.cbData,
          );
          scram.expectedSig = next.expectedServerSig;
          this.socket.write(encodeFrontendMessage('p', Buffer.from(next.message, 'utf8')));
        } else if (authType === 12 && scram) {
          if (parseScramAttrs(msg.payload.subarray(4).toString('utf8')).v !== scram.expectedSig) {
            throw new Error('SCRAM-SHA-256 server signature verification failed');
          }
        } else {
          throw new Error(`Unsupported PostgreSQL auth method ${authType}`);
        }
      } else if (msg.type === 'S') {
        const k = readCString(msg.payload, 0);
        this.parameters[k.text] = readCString(msg.payload, k.next).text;
      } else if (msg.type === 'K') {
        this.backendPid = msg.payload.readInt32BE(0);
        this.backendSecret = msg.payload.readInt32BE(4);
      } else if (msg.type === 'A') {
        this.recordNotification(msg.payload);
      } else if (msg.type === 'E') {
        throw new PgStartupError(parseErrorFields(msg.payload));
      } else if (msg.type === 'Z') {
        this.txStatus = String.fromCharCode(msg.payload[0]);
        return this;
      }
    }
  }

  private recordNotification(payload: Buffer): void {
    const channel = readCString(payload, 4);
    this.notifications.push({
      pid: payload.readInt32BE(0),
      channel: channel.text,
      payload: readCString(payload, channel.next).text,
    });
  }

  async query(sql: string, options: QueryExecOptions = {}): Promise<QueryOutcome> {
    if (!this.socket || !this.reader) throw new Error('Client is not connected');
    this.socket.write(encodeFrontendMessage('Q', cstr(sql)));
    return this.readUntilReady(options.timeoutMs ?? this.timeoutMs, options);
  }

  async extendedQuery(opts: ExtendedQueryOptions): Promise<QueryOutcome> {
    if (!this.socket || !this.reader) throw new Error('Client is not connected');
    const stmt = opts.stmtName ?? '';
    const portal = opts.portalName ?? '';
    const frames = [
      encodeParse(stmt, opts.sql, opts.paramOids ?? []),
      ...(opts.describeStatement ? [encodeDescribe('S', stmt)] : []),
      encodeBind(portal, stmt, opts.params ?? [], opts.paramFormats ?? [], opts.resultFormats ?? []),
      ...(opts.describe !== false ? [encodeDescribe('P', portal)] : []),
      encodeExecute(portal, opts.maxRows ?? 0),
      ...(opts.closeAfter ? [encodeClose('P', portal), encodeClose('S', stmt)] : []),
      encodeFrontendMessage('S'),
    ];
    this.socket.write(Buffer.concat(frames));
    return this.readUntilReady(opts.timeoutMs ?? this.timeoutMs);
  }

  async executePortal(
    portal: string,
    maxRows = 0,
    opts: { closePortal?: boolean; closeStmt?: string; timeoutMs?: number } = {},
  ): Promise<QueryOutcome> {
    if (!this.socket || !this.reader) throw new Error('Client is not connected');
    const frames = [
      encodeExecute(portal, maxRows),
      ...(opts.closePortal ? [encodeClose('P', portal)] : []),
      ...(opts.closeStmt !== undefined ? [encodeClose('S', opts.closeStmt)] : []),
      encodeFrontendMessage('S'),
    ];
    this.socket.write(Buffer.concat(frames));
    return this.readUntilReady(opts.timeoutMs ?? this.timeoutMs);
  }

  private async readUntilReady(timeoutMs: number, options: QueryExecOptions = {}): Promise<QueryOutcome> {
    const results: PgResultSet[] = [];
    const protocolEvents: string[] = [];
    let current: PgResultSet | null = null;
    let error: PgErrorFields | null = null;
    let copyChunks: Buffer[] = [];
    let suspended = false;
    const ensure = (): PgResultSet => (current ??= { columns: [], rows: [], commandTag: '', empty: false });
    const takeCurrent = (): PgResultSet | null => {
      const value = current;
      current = null;
      return value;
    };

    while (true) {
      const msg = await this.reader!.readMessage(timeoutMs);
      if (msg.type === '1') protocolEvents.push('ParseComplete');
      else if (msg.type === '2') protocolEvents.push('BindComplete');
      else if (msg.type === '3') protocolEvents.push('CloseComplete');
      else if (msg.type === 'n') protocolEvents.push('NoData');
      else if (msg.type === 't') protocolEvents.push(`ParameterDescription:${parseParameterDescription(msg.payload).join(',')}`);
      else if (msg.type === 'T') ensure().columns = parseRowDescription(msg.payload);
      else if (msg.type === 'D') {
        const target = ensure();
        target.rows.push(parseDataRow(msg.payload, target.columns));
      } else if (msg.type === 'C') {
        const target = ensure();
        target.commandTag = readCString(msg.payload, 0).text;
        results.push(target);
        current = null;
      } else if (msg.type === 'I') {
        results.push({ columns: [], rows: [], commandTag: '', empty: true });
        current = null;
      } else if (msg.type === 's') {
        suspended = true;
        const active = takeCurrent();
        if (active) results.push({ ...active, suspended: true });
      } else if (msg.type === 'G') {
        if (options.copyFailReason !== undefined) {
          this.socket!.write(encodeFrontendMessage('f', cstr(options.copyFailReason)));
        } else {
          const data = options.copyInData ?? '';
          for (const chunk of Array.isArray(data) ? data : [data]) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
            if (buf.length > 0) this.socket!.write(encodeFrontendMessage('d', buf));
          }
          this.socket!.write(encodeFrontendMessage('c'));
        }
      } else if (msg.type === 'H') copyChunks = [];
      else if (msg.type === 'd') copyChunks.push(Buffer.from(msg.payload));
      else if (msg.type === 'c') ensure().copyOut = Buffer.concat(copyChunks).toString('utf8');
      else if (msg.type === 'A') this.recordNotification(msg.payload);
      else if (msg.type === 'E') error = parseErrorFields(msg.payload);
      else if (msg.type === 'Z') {
        this.txStatus = String.fromCharCode(msg.payload[0]);
        if (current) results.push(current);
        return {
          ok: error === null,
          results,
          error,
          txStatus: this.txStatus,
          suspended,
          notifications: this.notifications.splice(0),
          protocolEvents,
        };
      }
    }
  }

  async sendCancel(): Promise<void> {
    if (this.backendPid === null || this.backendSecret === null) {
      throw new Error('Cannot send CancelRequest without BackendKeyData');
    }
    const cancelSocket = await this.openTransport();
    try {
      await new Promise<void>((res, rej) => {
        cancelSocket.write(encodeCancelRequest(this.backendPid!, this.backendSecret!), err => (err ? rej(err) : res()));
      });
    } finally {
      cancelSocket.end();
    }
  }

  async sendMalformedFrame(bytes: Buffer, timeoutMs = 3000): Promise<{ rejected: boolean; sqlstate?: string }> {
    if (!this.socket || !this.reader) throw new Error('Client is not connected');
    this.socket.write(bytes);
    try {
      const msg = await this.reader.readMessage(timeoutMs);
      if (msg.type === 'E') {
        return { rejected: true, sqlstate: parseErrorFields(msg.payload).sqlstate };
      }
      return { rejected: false };
    } catch {
      return { rejected: true };
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.socket && !this.socket.destroyed) {
      try {
        this.socket.end(encodeFrontendMessage('X'));
        this.socket.unref();
      } catch {
        this.socket.destroy();
      }
    }
  }
}

export interface RawProbeResult {
  closed: boolean;
  data: Buffer;
  timedOut: boolean;
}

export function probeRawRequest(endpoint: PgEndpoint, bytes: Buffer, timeoutMs = 3000): Promise<RawProbeResult> {
  return new Promise((res, rej) => {
    const socket = netConnect({ host: endpoint.host, port: endpoint.port });
    const chunks: Buffer[] = [];
    let settled = false;
    let connected = false;
    const isSingleByteReply =
      bytes.equals(encodeInt32Request(PG_SSL_REQUEST)) || bytes.equals(encodeInt32Request(PG_GSSENC_REQUEST));
    const finish = (result: RawProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      res(result);
    };
    const timer = setTimeout(() => finish({ closed: false, data: Buffer.concat(chunks), timedOut: true }), timeoutMs);
    socket.once('connect', () => {
      connected = true;
      socket.write(bytes);
    });
    socket.on('data', chunk => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (isSingleByteReply) finish({ closed: false, data: Buffer.concat(chunks), timedOut: false });
    });
    socket.once('close', () => finish({ closed: true, data: Buffer.concat(chunks), timedOut: false }));
    socket.once('error', err => {
      if (connected || chunks.length > 0) finish({ closed: true, data: Buffer.concat(chunks), timedOut: false });
      else {
        clearTimeout(timer);
        rej(err);
      }
    });
  });
}

export interface CompareOptions {
  ordered?: boolean;
  checkColumns?: boolean;
  checkTags?: boolean;
  checkProtocolEvents?: boolean;
}

export function canonicalizeOutcome(outcome: QueryOutcome, options: CompareOptions = {}) {
  if (!outcome.ok) {
    return { ok: false as const, sqlstate: outcome.error?.sqlstate ?? '', txStatus: outcome.txStatus };
  }
  return {
    ok: true as const,
    txStatus: outcome.txStatus,
    suspended: Boolean(outcome.suspended),
    protocolEvents: [...(outcome.protocolEvents ?? [])],
    notifications: outcome.notifications.map(n => ({ channel: n.channel, payload: n.payload })),
    results: outcome.results.map(res => {
      const rows = res.rows.map(row => row.map(c => (c === null || c === undefined ? null : String(c))));
      if (!options.ordered) rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      return {
        columns: res.columns.map(c => ({ name: c.name, typeOid: c.typeOid, formatCode: c.formatCode })),
        rows,
        commandTag: res.commandTag,
        copyOut: res.copyOut ?? null,
        empty: res.empty,
      };
    }),
  };
}

export function compareOutcomes(expected: QueryOutcome, actual: QueryOutcome, options: CompareOptions = {}): string | null {
  const left = canonicalizeOutcome(expected, options);
  const right = canonicalizeOutcome(actual, options);
  if (left.ok !== right.ok) {
    return `Outcome ok mismatch: reference ok=${left.ok} (sqlstate=${left.ok ? '' : left.sqlstate}) vs candidate ok=${right.ok} (sqlstate=${right.ok ? '' : right.sqlstate})`;
  }
  if (!left.ok && !right.ok) {
    if (left.sqlstate !== right.sqlstate) return `SQLSTATE mismatch: reference ${left.sqlstate} vs candidate ${right.sqlstate}`;
    if (left.txStatus !== right.txStatus) return `Tx status mismatch after error: reference ${left.txStatus} vs candidate ${right.txStatus}`;
    return null;
  }
  if (!left.ok || !right.ok) return 'Unreachable';
  if (left.txStatus !== right.txStatus) return `Tx status mismatch: reference ${left.txStatus} vs candidate ${right.txStatus}`;
  if (left.suspended !== right.suspended) return `Portal suspension mismatch: reference ${left.suspended} vs candidate ${right.suspended}`;
  if (options.checkProtocolEvents && JSON.stringify(left.protocolEvents) !== JSON.stringify(right.protocolEvents)) {
    return `Protocol events mismatch: reference ${JSON.stringify(left.protocolEvents)} vs candidate ${JSON.stringify(right.protocolEvents)}`;
  }
  if (JSON.stringify(left.notifications) !== JSON.stringify(right.notifications)) {
    return `Notifications mismatch: reference ${JSON.stringify(left.notifications)} vs candidate ${JSON.stringify(right.notifications)}`;
  }
  if (left.results.length !== right.results.length) {
    return `Result set count mismatch: reference ${left.results.length} vs candidate ${right.results.length}`;
  }
  for (let i = 0; i < left.results.length; i += 1) {
    const r = left.results[i];
    const c = right.results[i];
    if (r.empty !== c.empty) return `Result[${i}] empty mismatch: ref=${r.empty} cand=${c.empty}`;
    if (options.checkColumns !== false && JSON.stringify(r.columns) !== JSON.stringify(c.columns)) {
      return `Result[${i}] columns mismatch: ref=${JSON.stringify(r.columns)} cand=${JSON.stringify(c.columns)}`;
    }
    if (options.checkTags !== false && r.commandTag !== c.commandTag) {
      return `Result[${i}] commandTag mismatch: ref=${JSON.stringify(r.commandTag)} cand=${JSON.stringify(c.commandTag)}`;
    }
    if (r.copyOut !== c.copyOut) return `Result[${i}] COPY OUT mismatch`;
    if (JSON.stringify(r.rows) !== JSON.stringify(c.rows)) {
      return `Result[${i}] rows mismatch: ref=${JSON.stringify(r.rows.slice(0, 5))} (${r.rows.length}) vs cand=${JSON.stringify(c.rows.slice(0, 5))} (${c.rows.length})`;
    }
  }
  return null;
}
