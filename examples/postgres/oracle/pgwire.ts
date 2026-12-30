import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { type Socket, connect as netConnect } from 'node:net';
import { type ConnectionOptions, connect as tlsConnect } from 'node:tls';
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

export function encodeStartupMessage(params: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [key, value] of Object.entries(params)) {
    parts.push(Buffer.from(`${key}\0${value}\0`, 'utf8'));
  }
  parts.push(Buffer.from([0]));
  const body = Buffer.concat(parts);
  const packet = Buffer.alloc(8 + body.length);
  packet.writeInt32BE(8 + body.length, 0);
  packet.writeInt32BE(PG_PROTOCOL_V3, 4);
  body.copy(packet, 8);
  return packet;
}

export function encodeInt32Request(code: number): Buffer {
  const packet = Buffer.alloc(8);
  packet.writeInt32BE(8, 0);
  packet.writeInt32BE(code, 4);
  return packet;
}

export function encodeCancelRequest(pid: number, secret: number): Buffer {
  const packet = Buffer.alloc(16);
  packet.writeInt32BE(16, 0);
  packet.writeInt32BE(PG_CANCEL_REQUEST, 4);
  packet.writeInt32BE(pid, 8);
  packet.writeInt32BE(secret, 12);
  return packet;
}

export function encodeFrontendMessage(typeByte: string, payload: Buffer = Buffer.alloc(0)): Buffer {
  const packet = Buffer.alloc(5 + payload.length);
  packet[0] = typeByte.charCodeAt(0);
  packet.writeInt32BE(4 + payload.length, 1);
  payload.copy(packet, 5);
  return packet;
}

export function encodeParse(stmtName: string, sql: string, paramOids: readonly number[] = []): Buffer {
  const nameBuf = Buffer.from(`${stmtName}\0`, 'utf8');
  const sqlBuf = Buffer.from(`${sql}\0`, 'utf8');
  const oidsBuf = Buffer.alloc(2 + paramOids.length * 4);
  oidsBuf.writeInt16BE(paramOids.length, 0);
  paramOids.forEach((oid, index) => oidsBuf.writeInt32BE(oid, 2 + index * 4));
  return encodeFrontendMessage('P', Buffer.concat([nameBuf, sqlBuf, oidsBuf]));
}

export function encodeBind(
  portalName: string,
  stmtName: string,
  params: ReadonlyArray<string | Buffer | null | undefined> = [],
  paramFormats: readonly number[] = [],
  resultFormats: readonly number[] = [],
): Buffer {
  const parts: Buffer[] = [Buffer.from(`${portalName}\0${stmtName}\0`, 'utf8')];
  const pf = Buffer.alloc(2 + paramFormats.length * 2);
  pf.writeInt16BE(paramFormats.length, 0);
  paramFormats.forEach((fmt, index) => pf.writeInt16BE(fmt, 2 + index * 2));
  parts.push(pf);
  const count = Buffer.alloc(2);
  count.writeInt16BE(params.length, 0);
  parts.push(count);
  for (const param of params) {
    if (param === null || param === undefined) {
      const len = Buffer.alloc(4);
      len.writeInt32BE(-1, 0);
      parts.push(len);
    } else {
      const buf = Buffer.isBuffer(param) ? param : Buffer.from(String(param), 'utf8');
      const len = Buffer.alloc(4);
      len.writeInt32BE(buf.length, 0);
      parts.push(len, buf);
    }
  }
  const rf = Buffer.alloc(2 + resultFormats.length * 2);
  rf.writeInt16BE(resultFormats.length, 0);
  resultFormats.forEach((fmt, index) => rf.writeInt16BE(fmt, 2 + index * 2));
  parts.push(rf);
  return encodeFrontendMessage('B', Buffer.concat(parts));
}

export function encodeDescribe(kind: 'S' | 'P', name: string): Buffer {
  return encodeFrontendMessage('D', Buffer.from(`${kind}${name}\0`, 'utf8'));
}

export function encodeExecute(portalName: string, maxRows = 0): Buffer {
  const nameBuf = Buffer.from(`${portalName}\0`, 'utf8');
  const maxBuf = Buffer.alloc(4);
  maxBuf.writeInt32BE(maxRows, 0);
  return encodeFrontendMessage('E', Buffer.concat([nameBuf, maxBuf]));
}

export function encodeClose(kind: 'S' | 'P', name: string): Buffer {
  return encodeFrontendMessage('C', Buffer.from(`${kind}${name}\0`, 'utf8'));
}

function readCString(buffer: Buffer, offset: number): { text: string; next: number } {
  const end = buffer.indexOf(0, offset);
  if (end < 0) throw new Error('Unterminated C string in PG wire message');
  return { text: buffer.toString('utf8', offset, end), next: end + 1 };
}

export function parseErrorFields(payload: Buffer): PgErrorFields {
  const fields: Record<string, string> = {};
  let offset = 0;
  while (offset < payload.length) {
    const code = payload[offset];
    offset += 1;
    if (code === 0) break;
    const { text, next } = readCString(payload, offset);
    fields[String.fromCharCode(code)] = text;
    offset = next;
  }
  return {
    severity: fields.V ?? fields.S ?? '',
    sqlstate: fields.C ?? '',
    message: fields.M ?? '',
    detail: fields.D,
    hint: fields.H,
    position: fields.P,
    constraint: fields.n,
    table: fields.t,
    column: fields.c,
    raw: fields,
  };
}

export function parseRowDescription(payload: Buffer): PgColumnDescription[] {
  const count = payload.readInt16BE(0);
  const columns: PgColumnDescription[] = [];
  let offset = 2;
  for (let index = 0; index < count; index += 1) {
    const { text: name, next } = readCString(payload, offset);
    offset = next;
    const tableOid = payload.readUInt32BE(offset);
    const columnAttr = payload.readInt16BE(offset + 4);
    const typeOid = payload.readUInt32BE(offset + 6);
    const typeSize = payload.readInt16BE(offset + 10);
    const typeModifier = payload.readInt32BE(offset + 12);
    const formatCode = payload.readInt16BE(offset + 16);
    offset += 18;
    columns.push({ name, tableOid, columnAttr, typeOid, typeSize, typeModifier, formatCode });
  }
  return columns;
}

export function parseParameterDescription(payload: Buffer): number[] {
  const count = payload.readInt16BE(0);
  const oids: number[] = [];
  for (let index = 0; index < count; index += 1) {
    oids.push(payload.readUInt32BE(2 + index * 4));
  }
  return oids;
}

export function parseDataRow(payload: Buffer, columns: readonly PgColumnDescription[] = []): Array<string | null> {
  const count = payload.readInt16BE(0);
  const values: Array<string | null> = [];
  let offset = 2;
  for (let index = 0; index < count; index += 1) {
    const len = payload.readInt32BE(offset);
    offset += 4;
    if (len === -1) {
      values.push(null);
    } else {
      const slice = payload.subarray(offset, offset + len);
      const format = columns[index]?.formatCode ?? 0;
      values.push(format === 1 ? `\\x${slice.toString('hex')}` : slice.toString('utf8'));
      offset += len;
    }
  }
  return values;
}

function xorBuffers(left: Buffer, right: Buffer): Buffer {
  const result = Buffer.alloc(left.length);
  for (let index = 0; index < left.length; index += 1) {
    result[index] = left[index] ^ right[index];
  }
  return result;
}

function parseScramAttributes(text: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const part of text.split(',')) {
    const eq = part.indexOf('=');
    if (eq > 0) attrs[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return attrs;
}

function scramClientFinal(
  password: string,
  clientFirstBare: string,
  serverFirstText: string,
): { message: string; expectedServerSig: string } {
  const attrs = parseScramAttributes(serverFirstText);
  const nonce = attrs.r;
  const salt = Buffer.from(attrs.s ?? '', 'base64');
  const iterations = Number(attrs.i ?? 0);
  if (!nonce || !attrs.s || !Number.isInteger(iterations) || iterations < 1) {
    throw new Error(`Invalid SCRAM server-first-message: ${serverFirstText}`);
  }
  const saltedPassword = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', saltedPassword).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const clientFinalWithoutProof = `c=biws,r=${nonce}`;
  const authMessage = `${clientFirstBare},${serverFirstText},${clientFinalWithoutProof}`;
  const clientSignature = createHmac('sha256', storedKey).update(authMessage).digest();
  const clientProof = xorBuffers(clientKey, clientSignature).toString('base64');
  const serverKey = createHmac('sha256', saltedPassword).update('Server Key').digest();
  const expectedServerSig = createHmac('sha256', serverKey).update(authMessage).digest('base64');
  return {
    message: `${clientFinalWithoutProof},p=${clientProof}`,
    expectedServerSig,
  };
}

class WireBufferReader {
  private socket: Socket;
  private pending: Buffer = Buffer.alloc(0);
  private waiter: (() => void) | null = null;
  private closedError: Error | null = null;

  private readonly onData = (chunk: Buffer): void => {
    this.pending = Buffer.concat([this.pending, chunk]);
    if (this.waiter) this.waiter();
  };

  private readonly onClose = (): void => {
    this.closedError = this.closedError ?? new Error('Connection closed by PostgreSQL server');
    if (this.waiter) this.waiter();
  };

  private readonly onError = (error: Error): void => {
    this.closedError = error;
    if (this.waiter) this.waiter();
  };

  constructor(socket: Socket) {
    this.socket = socket;
    this.attach(socket);
  }

  attach(socket: Socket): void {
    this.socket = socket;
    socket.on('data', this.onData);
    socket.on('close', this.onClose);
    socket.on('error', this.onError);
  }

  detach(): void {
    this.socket.off('data', this.onData);
    this.socket.off('close', this.onClose);
    this.socket.off('error', this.onError);
  }

  private async wait(timeoutMs: number, label: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    await new Promise<void>((resolveWait, rejectWait) => {
      const remaining = Math.max(1, deadline - Date.now());
      const timer = setTimeout(() => {
        if (this.waiter === wake) this.waiter = null;
        rejectWait(new Error(`Timed out waiting for ${label}`));
      }, remaining);
      const wake = (): void => {
        clearTimeout(timer);
        this.waiter = null;
        resolveWait();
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

  async readMessage(timeoutMs: number): Promise<{ type: string; length: number; payload: Buffer }> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (this.pending.length >= 5) {
        const type = String.fromCharCode(this.pending[0]);
        const length = this.pending.readInt32BE(1);
        if (length < 4) throw new Error(`Invalid PG wire message length ${length} for type ${type}`);
        const total = 1 + length;
        if (this.pending.length >= total) {
          const payload = Buffer.from(this.pending.subarray(5, total));
          this.pending = this.pending.subarray(total);
          return { type, length, payload };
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
  private readonly tlsOptions: ConnectionOptions;
  private socket: Socket | null = null;
  private reader: WireBufferReader | null = null;
  readonly parameters: Record<string, string> = {};
  backendPid: number | null = null;
  backendSecret: number | null = null;
  txStatus = 'I';
  readonly notifications: PgNotification[] = [];
  readonly notices: PgErrorFields[] = [];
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
    this.tlsOptions = options.tlsOptions ?? {};
  }

  private openTransport(): Promise<Socket> {
    return new Promise((resolveSocket, rejectSocket) => {
      const socket = this.socketPath
        ? netConnect({ path: this.socketPath })
        : netConnect({ host: this.host, port: this.port });
      const label = this.socketPath ?? `${this.host}:${this.port}`;
      const timer = setTimeout(() => {
        socket.destroy();
        rejectSocket(new Error(`Timed out connecting to PostgreSQL endpoint ${label}`));
      }, this.timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolveSocket(socket);
      });
      socket.once('error', error => {
        clearTimeout(timer);
        rejectSocket(error);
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
      const baseSocket = this.socket;
      this.socket = await new Promise<Socket>((resolveTls, rejectTls) => {
        const wrapped = tlsConnect({ socket: baseSocket, ...this.tlsOptions });
        const timer = setTimeout(() => {
          wrapped.destroy();
          rejectTls(new Error('TLS handshake timed out'));
        }, this.timeoutMs);
        wrapped.once('secureConnect', () => {
          clearTimeout(timer);
          resolveTls(wrapped);
        });
        wrapped.once('error', error => {
          clearTimeout(timer);
          rejectTls(error);
        });
      });
      this.reader.attach(this.socket);
    }
    const params: Record<string, string> = {
      user: this.user,
      database: this.database,
      client_encoding: 'UTF8',
      DateStyle: 'ISO, MDY',
      TimeZone: 'UTC',
      ...startupParams,
    };
    this.socket.write(encodeStartupMessage(params));
    let scramState: { clientFirstBare: string; expectedServerSig: string | null } | null = null;
    while (true) {
      const msg = await this.reader.readMessage(this.timeoutMs);
      if (msg.type === 'R') {
        const authType = msg.payload.readInt32BE(0);
        if (authType === 0) continue;
        if (authType === 3) {
          this.socket.write(encodeFrontendMessage('p', Buffer.from(`${this.password}\0`, 'utf8')));
        } else if (authType === 5) {
          const salt = msg.payload.subarray(4, 8);
          const inner = md5Hex(Buffer.from(`${this.password}${this.user}`, 'utf8'));
          const hash = `md5${md5Hex(Buffer.concat([Buffer.from(inner, 'utf8'), salt]))}`;
          this.socket.write(encodeFrontendMessage('p', Buffer.from(`${hash}\0`, 'utf8')));
        } else if (authType === 10) {
          const mechanisms: string[] = [];
          let offset = 4;
          while (offset < msg.payload.length && msg.payload[offset] !== 0) {
            const { text, next } = readCString(msg.payload, offset);
            mechanisms.push(text);
            offset = next;
          }
          if (!mechanisms.includes('SCRAM-SHA-256')) {
            throw new Error(`Unsupported SASL mechanisms: ${mechanisms.join(', ')}`);
          }
          const clientNonce = randomBytes(18).toString('base64');
          const clientFirstBare = `n=,r=${clientNonce}`;
          const clientFirst = `n,,${clientFirstBare}`;
          scramState = { clientFirstBare, expectedServerSig: null };
          const mechBuf = Buffer.from('SCRAM-SHA-256\0', 'utf8');
          const firstBuf = Buffer.from(clientFirst, 'utf8');
          const lenBuf = Buffer.alloc(4);
          lenBuf.writeInt32BE(firstBuf.length, 0);
          this.socket.write(encodeFrontendMessage('p', Buffer.concat([mechBuf, lenBuf, firstBuf])));
        } else if (authType === 11) {
          if (!scramState) throw new Error('Unexpected AuthenticationSASLContinue');
          const serverFirst = msg.payload.subarray(4).toString('utf8');
          const next = scramClientFinal(this.password, scramState.clientFirstBare, serverFirst);
          scramState.expectedServerSig = next.expectedServerSig;
          this.socket.write(encodeFrontendMessage('p', Buffer.from(next.message, 'utf8')));
        } else if (authType === 12) {
          if (!scramState) throw new Error('Unexpected AuthenticationSASLFinal');
          const serverFinal = msg.payload.subarray(4).toString('utf8');
          const attrs = parseScramAttributes(serverFinal);
          if (attrs.v !== scramState.expectedServerSig) {
            throw new Error('SCRAM-SHA-256 server signature verification failed');
          }
        } else {
          throw new Error(`Unsupported PostgreSQL auth method ${authType}`);
        }
      } else if (msg.type === 'S') {
        const first = readCString(msg.payload, 0);
        const second = readCString(msg.payload, first.next);
        this.parameters[first.text] = second.text;
      } else if (msg.type === 'K') {
        this.backendPid = msg.payload.readInt32BE(0);
        this.backendSecret = msg.payload.readInt32BE(4);
      } else if (msg.type === 'A') {
        this.recordNotification(msg.payload);
      } else if (msg.type === 'N') {
        this.notices.push(parseErrorFields(msg.payload));
      } else if (msg.type === 'E') {
        throw new PgStartupError(parseErrorFields(msg.payload));
      } else if (msg.type === 'Z') {
        this.txStatus = String.fromCharCode(msg.payload[0]);
        return this;
      }
    }
  }

  private recordNotification(payload: Buffer): void {
    const pid = payload.readInt32BE(0);
    const channel = readCString(payload, 4);
    const body = readCString(payload, channel.next);
    this.notifications.push({ pid, channel: channel.text, payload: body.text });
  }

  async query(sql: string, options: QueryExecOptions = {}): Promise<QueryOutcome> {
    if (!this.socket || !this.reader) throw new Error('Client is not connected');
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    this.socket.write(encodeFrontendMessage('Q', Buffer.from(`${sql}\0`, 'utf8')));
    return this.readUntilReady(timeoutMs, options);
  }

  async extendedQuery(options: ExtendedQueryOptions): Promise<QueryOutcome> {
    if (!this.socket || !this.reader) throw new Error('Client is not connected');
    const stmtName = options.stmtName ?? '';
    const portalName = options.portalName ?? '';
    const limit = options.timeoutMs ?? this.timeoutMs;
    const frames: Buffer[] = [
      encodeParse(stmtName, options.sql, options.paramOids ?? []),
      encodeBind(portalName, stmtName, options.params ?? [], options.paramFormats ?? [], options.resultFormats ?? []),
    ];
    if (options.describe !== false) frames.push(encodeDescribe('P', portalName));
    frames.push(encodeExecute(portalName, options.maxRows ?? 0));
    if (options.closeAfter) frames.push(encodeClose('P', portalName), encodeClose('S', stmtName));
    frames.push(encodeFrontendMessage('S'));
    this.socket.write(Buffer.concat(frames));
    return this.readUntilReady(limit);
  }

  async executePortal(
    portalName: string,
    maxRows = 0,
    options: { closePortal?: boolean; closeStmt?: string; timeoutMs?: number } = {},
  ): Promise<QueryOutcome> {
    if (!this.socket || !this.reader) throw new Error('Client is not connected');
    const frames: Buffer[] = [encodeExecute(portalName, maxRows)];
    if (options.closePortal) frames.push(encodeClose('P', portalName));
    if (options.closeStmt !== undefined) frames.push(encodeClose('S', options.closeStmt));
    frames.push(encodeFrontendMessage('S'));
    this.socket.write(Buffer.concat(frames));
    return this.readUntilReady(options.timeoutMs ?? this.timeoutMs);
  }

  private async readUntilReady(timeoutMs: number, options: QueryExecOptions = {}): Promise<QueryOutcome> {
    if (!this.socket || !this.reader) throw new Error('Client is not connected');
    const results: PgResultSet[] = [];
    const protocolEvents: string[] = [];
    let current: PgResultSet | null = null;
    let error: PgErrorFields | null = null;
    let copyOutChunks: Buffer[] = [];
    let suspended = false;
    const ensureResult = (): PgResultSet => {
      if (!current) current = { columns: [], rows: [], commandTag: '', empty: false };
      return current;
    };
    const takeCurrent = (): PgResultSet | null => {
      const value = current;
      current = null;
      return value;
    };
    while (true) {
      const msg = await this.reader.readMessage(timeoutMs);
      if (msg.type === '1') {
        protocolEvents.push('ParseComplete');
      } else if (msg.type === '2') {
        protocolEvents.push('BindComplete');
      } else if (msg.type === '3') {
        protocolEvents.push('CloseComplete');
      } else if (msg.type === 'n') {
        protocolEvents.push('NoData');
      } else if (msg.type === 't') {
        protocolEvents.push(`ParameterDescription:${parseParameterDescription(msg.payload).join(',')}`);
      } else if (msg.type === 'T') {
        ensureResult().columns = parseRowDescription(msg.payload);
      } else if (msg.type === 'D') {
        const target = ensureResult();
        target.rows.push(parseDataRow(msg.payload, target.columns));
      } else if (msg.type === 'C') {
        const target = ensureResult();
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
          this.socket.write(encodeFrontendMessage('f', Buffer.from(`${options.copyFailReason}\0`, 'utf8')));
        } else {
          const copyData = options.copyInData ?? '';
          const chunks = Array.isArray(copyData) ? copyData : [copyData];
          for (const chunk of chunks) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
            if (buf.length > 0) this.socket.write(encodeFrontendMessage('d', buf));
          }
          this.socket.write(encodeFrontendMessage('c'));
        }
      } else if (msg.type === 'H') {
        copyOutChunks = [];
      } else if (msg.type === 'd') {
        copyOutChunks.push(Buffer.from(msg.payload));
      } else if (msg.type === 'c') {
        ensureResult().copyOut = Buffer.concat(copyOutChunks).toString('utf8');
      } else if (msg.type === 'A') {
        this.recordNotification(msg.payload);
      } else if (msg.type === 'N') {
        this.notices.push(parseErrorFields(msg.payload));
      } else if (msg.type === 'E') {
        error = parseErrorFields(msg.payload);
      } else if (msg.type === 'Z') {
        this.txStatus = String.fromCharCode(msg.payload[0]);
        const trailing = takeCurrent();
        if (trailing) results.push(trailing);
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
      await new Promise<void>((resolveWrite, rejectWrite) => {
        cancelSocket.write(encodeCancelRequest(this.backendPid!, this.backendSecret!), error => {
          if (error) rejectWrite(error);
          else resolveWrite();
        });
      });
    } finally {
      cancelSocket.end();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.socket && !this.socket.destroyed) {
      try {
        this.socket.write(encodeFrontendMessage('X'));
      } catch {
        this.socket.destroy();
        return;
      }
      this.socket.end();
      this.socket.destroy();
    }
  }
}

export interface RawProbeResult {
  closed: boolean;
  data: Buffer;
  timedOut: boolean;
}

export function probeRawRequest(endpoint: PgEndpoint, bytes: Buffer, timeoutMs = 3000): Promise<RawProbeResult> {
  return new Promise((resolveProbe, rejectProbe) => {
    const socket = netConnect({ host: endpoint.host, port: endpoint.port });
    const chunks: Buffer[] = [];
    let settled = false;
    let connected = false;
    const finish = (result: RawProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(result);
    };
    const timer = setTimeout(() => finish({ closed: false, data: Buffer.concat(chunks), timedOut: true }), timeoutMs);
    socket.once('connect', () => {
      connected = true;
      socket.write(bytes);
    });
    socket.on('data', chunk => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (bytes.equals(encodeInt32Request(PG_SSL_REQUEST)) || bytes.equals(encodeInt32Request(PG_GSSENC_REQUEST))) {
        finish({ closed: false, data: Buffer.concat(chunks), timedOut: false });
      }
    });
    socket.once('close', () => finish({ closed: true, data: Buffer.concat(chunks), timedOut: false }));
    socket.once('error', error => {
      if (connected || chunks.length > 0) finish({ closed: true, data: Buffer.concat(chunks), timedOut: false });
      else {
        clearTimeout(timer);
        rejectProbe(error);
      }
    });
  });
}

export interface CanonicalOutcome {
  ok: boolean;
  sqlstate?: string;
  txStatus: string;
  suspended?: boolean;
  protocolEvents?: string[];
  notifications?: Array<{ channel: string; payload: string }>;
  results?: Array<{
    columns: Array<{ name: string; typeOid: number; formatCode: number }>;
    rows: Array<Array<string | null>>;
    commandTag: string;
    copyOut: string | null;
    empty: boolean;
  }>;
}

export interface CompareOptions {
  ordered?: boolean;
  checkColumns?: boolean;
  checkTags?: boolean;
  checkProtocolEvents?: boolean;
}

function byteCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function canonicalizeOutcome(outcome: QueryOutcome, options: CompareOptions = {}): CanonicalOutcome {
  const ordered = options.ordered ?? false;
  if (!outcome.ok) {
    return {
      ok: false,
      sqlstate: outcome.error?.sqlstate ?? '',
      txStatus: outcome.txStatus,
    };
  }
  return {
    ok: true,
    txStatus: outcome.txStatus,
    suspended: Boolean(outcome.suspended),
    protocolEvents: outcome.protocolEvents ? [...outcome.protocolEvents] : [],
    notifications: outcome.notifications.map(item => ({ channel: item.channel, payload: item.payload })),
    results: outcome.results.map(res => {
      const columns = res.columns.map(col => ({
        name: col.name,
        typeOid: col.typeOid,
        formatCode: col.formatCode,
      }));
      const rows = res.rows.map(row => row.map(cell => (cell === null || cell === undefined ? null : String(cell))));
      if (!ordered) {
        rows.sort((left, right) => byteCompare(JSON.stringify(left), JSON.stringify(right)));
      }
      return {
        columns,
        rows,
        commandTag: res.commandTag,
        copyOut: res.copyOut ?? null,
        empty: res.empty,
      };
    }),
  };
}

export function compareOutcomes(
  expected: QueryOutcome,
  actual: QueryOutcome,
  options: CompareOptions = {},
): string | null {
  const left = canonicalizeOutcome(expected, options);
  const right = canonicalizeOutcome(actual, options);
  if (left.ok !== right.ok) {
    return `Outcome ok mismatch: reference ok=${left.ok} (sqlstate=${left.sqlstate ?? ''}) vs candidate ok=${right.ok} (sqlstate=${right.sqlstate ?? ''})`;
  }
  if (!left.ok) {
    if (left.sqlstate !== right.sqlstate) {
      return `SQLSTATE mismatch: reference ${left.sqlstate} vs candidate ${right.sqlstate}`;
    }
    if (left.txStatus !== right.txStatus) {
      return `Transaction status mismatch after error: reference ${left.txStatus} vs candidate ${right.txStatus}`;
    }
    return null;
  }
  if (left.txStatus !== right.txStatus) {
    return `Transaction status mismatch: reference ${left.txStatus} vs candidate ${right.txStatus}`;
  }
  if (left.suspended !== right.suspended) {
    return `Portal suspension mismatch: reference ${left.suspended} vs candidate ${right.suspended}`;
  }
  if (options.checkProtocolEvents && JSON.stringify(left.protocolEvents) !== JSON.stringify(right.protocolEvents)) {
    return `Protocol events mismatch: reference ${JSON.stringify(left.protocolEvents)} vs candidate ${JSON.stringify(right.protocolEvents)}`;
  }
  if (JSON.stringify(left.notifications) !== JSON.stringify(right.notifications)) {
    return `Notifications mismatch: reference ${JSON.stringify(left.notifications)} vs candidate ${JSON.stringify(right.notifications)}`;
  }
  const leftResults = left.results ?? [];
  const rightResults = right.results ?? [];
  if (leftResults.length !== rightResults.length) {
    return `Result set count mismatch: reference ${leftResults.length} vs candidate ${rightResults.length}`;
  }
  for (let index = 0; index < leftResults.length; index += 1) {
    const refRes = leftResults[index];
    const candRes = rightResults[index];
    if (refRes.empty !== candRes.empty) {
      return `Result[${index}] empty-query mismatch: reference ${refRes.empty} vs candidate ${candRes.empty}`;
    }
    if (options.checkColumns !== false && JSON.stringify(refRes.columns) !== JSON.stringify(candRes.columns)) {
      return `Result[${index}] columns mismatch: reference ${JSON.stringify(refRes.columns)} vs candidate ${JSON.stringify(candRes.columns)}`;
    }
    if (options.checkTags !== false && refRes.commandTag !== candRes.commandTag) {
      return `Result[${index}] commandTag mismatch: reference ${JSON.stringify(refRes.commandTag)} vs candidate ${JSON.stringify(candRes.commandTag)}`;
    }
    if (refRes.copyOut !== candRes.copyOut) {
      return `Result[${index}] COPY OUT mismatch`;
    }
    if (JSON.stringify(refRes.rows) !== JSON.stringify(candRes.rows)) {
      return `Result[${index}] rows mismatch: reference ${JSON.stringify(refRes.rows.slice(0, 5))} (${refRes.rows.length} rows) vs candidate ${JSON.stringify(candRes.rows.slice(0, 5))} (${candRes.rows.length} rows)`;
    }
  }
  return null;
}
