import { MessageType } from '../generated/transport-messages.mjs';

export interface DecodedTransportMessage {
  messageType: number;
  messageTypeName: string;
  payload: Buffer;
}

export type RpcSerdeVersion = 'V1' | 'V2';

export type RpcContent =
  | { kind: 'empty' }
  | ({ kind: 'transport'; serdeVersion: string } & DecodedTransportMessage)
  | { kind: 'check-existence'; name: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'rpc-failure'; cause: unknown }
  | { kind: 'java-object'; object: unknown };

export interface NettyRpcRequestParams {
  senderHost?: string;
  senderPort?: number | null;
  receiverHost?: string;
  receiverPort?: number | null;
  endpoint: string;
  content: Buffer;
}

export interface DecodedNettyRpcRequest {
  senderHost: string | null;
  senderPort: number | null;
  receiverHost: string | null;
  receiverPort: number | null;
  endpoint: string;
  contentBytes: Buffer;
  content: RpcContent;
}

interface JavaClassDesc {
  name: string;
  serialVersionUID: bigint;
  flags: number;
  fields: Array<{ typeCode: string; fieldName: string }>;
  superDesc: JavaClassDesc | null;
}

interface JavaObject {
  kind: 'object';
  className: string;
  fields: Record<string, unknown>;
}

interface JavaEnum {
  kind: 'enum';
  className: string;
  value: unknown;
}

const JAVA_STREAM_HEADER = Buffer.from([0xac, 0xed, 0x00, 0x05]);
const TRANSPORT_MESSAGE_SUID = -3259000920699629773n;
const BYTE_ARRAY_SUID = -5984413125824719648n;
const CHECK_EXISTENCE_SUID = 492543523453n;
const JAVA_BOOLEAN_SUID = -3665804199014368530n;
const SC_SERIALIZABLE = 0x02;

const EXPECTED_JAVA_CLASS_SPECS: ReadonlyMap<string, { suid: bigint; flags: number }> = new Map([
  ['org.apache.celeborn.common.network.protocol.TransportMessage', { suid: TRANSPORT_MESSAGE_SUID, flags: SC_SERIALIZABLE }],
  ['org.apache.celeborn.common.rpc.netty.RpcEndpointVerifier$CheckExistence', { suid: CHECK_EXISTENCE_SUID, flags: SC_SERIALIZABLE }],
  ['java.lang.Boolean', { suid: JAVA_BOOLEAN_SUID, flags: SC_SERIALIZABLE }],
  ['[B', { suid: BYTE_ARRAY_SUID, flags: SC_SERIALIZABLE }],
]);

export function messageTypeName(messageType: number): string {
  return MessageType[messageType] ?? `UNKNOWN(${messageType})`;
}

export function encodeTransportMessage(messageType: number, payload: Uint8Array): Buffer {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = Buffer.alloc(8);
  header.writeInt32BE(messageType, 0);
  header.writeInt32BE(buf.length, 4);
  return Buffer.concat([header, buf]);
}

export function encodeV2TransportMessage(messageType: number, payload: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from([0xff]), encodeTransportMessage(messageType, payload)]);
}

export function decodeTransportMessage(buffer: Buffer): DecodedTransportMessage {
  if (buffer.length < 8) throw new Error(`TransportMessage too short: ${buffer.length}`);
  const messageType = buffer.readInt32BE(0);
  const length = buffer.readInt32BE(4);
  if (length < 0 || buffer.length !== 8 + length) {
    throw new Error(`TransportMessage length mismatch: header=${length} actual=${buffer.length - 8}`);
  }
  return { messageType, messageTypeName: messageTypeName(messageType), payload: buffer.subarray(8) };
}

function writeJavaUtf(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  const out = Buffer.alloc(2 + bytes.length);
  out.writeUInt16BE(bytes.length, 0);
  bytes.copy(out, 2);
  return out;
}

function readJavaUtf(buffer: Buffer, offset: number): { value: string; next: number } {
  const length = buffer.readUInt16BE(offset);
  const start = offset + 2;
  return { value: buffer.toString('utf8', start, start + length), next: start + length };
}

function writeI64(value: bigint): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigInt64BE(value, 0);
  return out;
}

function writeI32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeInt32BE(value, 0);
  return out;
}

function writeU16(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value, 0);
  return out;
}

function writeJavaString(text: string): Buffer {
  return Buffer.concat([Buffer.from([0x74]), writeJavaUtf(text)]);
}

export function encodeJavaTransportMessage(messageType: number, payload: Uint8Array): Buffer {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([
    JAVA_STREAM_HEADER,
    Buffer.from([0x73, 0x72]),
    writeJavaUtf('org.apache.celeborn.common.network.protocol.TransportMessage'),
    writeI64(TRANSPORT_MESSAGE_SUID),
    Buffer.from([0x02]),
    writeU16(3),
    Buffer.from([0x49]),
    writeJavaUtf('messageTypeValue'),
    Buffer.from([0x5b]),
    writeJavaUtf('payload'),
    writeJavaString('[B'),
    Buffer.from([0x4c]),
    writeJavaUtf('serdeVersion'),
    writeJavaString('Lorg/apache/celeborn/common/network/protocol/SerdeVersion;'),
    Buffer.from([0x78, 0x70]),
    writeI32(messageType),
    Buffer.from([0x75, 0x72]),
    writeJavaUtf('[B'),
    writeI64(BYTE_ARRAY_SUID),
    Buffer.from([0x02]),
    writeU16(0),
    Buffer.from([0x78, 0x70]),
    writeI32(data.length),
    data,
    Buffer.from([0x7e, 0x72]),
    writeJavaUtf('org.apache.celeborn.common.network.protocol.SerdeVersion'),
    writeI64(0n),
    Buffer.from([0x12]),
    writeU16(0),
    Buffer.from([0x78, 0x72]),
    writeJavaUtf('java.lang.Enum'),
    writeI64(0n),
    Buffer.from([0x12]),
    writeU16(0),
    Buffer.from([0x78, 0x70]),
    writeJavaString('V1'),
  ]);
}

export function encodeJavaCheckExistence(endpointName: string): Buffer {
  return Buffer.concat([
    JAVA_STREAM_HEADER,
    Buffer.from([0x73, 0x72]),
    writeJavaUtf('org.apache.celeborn.common.rpc.netty.RpcEndpointVerifier$CheckExistence'),
    writeI64(CHECK_EXISTENCE_SUID),
    Buffer.from([0x02]),
    writeU16(1),
    Buffer.from([0x4c]),
    writeJavaUtf('name'),
    writeJavaString('Ljava/lang/String;'),
    Buffer.from([0x78, 0x70]),
    writeJavaString(endpointName),
  ]);
}

export function encodeJavaBoolean(value: boolean): Buffer {
  return Buffer.concat([
    JAVA_STREAM_HEADER,
    Buffer.from([0x73, 0x72]),
    writeJavaUtf('java.lang.Boolean'),
    writeI64(JAVA_BOOLEAN_SUID),
    Buffer.from([0x02]),
    writeU16(1),
    Buffer.from([0x5a]),
    writeJavaUtf('value'),
    Buffer.from([0x78, 0x70]),
    Buffer.from([value ? 1 : 0]),
  ]);
}

export function wrapRpcReply(serdeVersion: string, messageType: number, payload: Uint8Array): Buffer {
  return serdeVersion === 'V2'
    ? encodeV2TransportMessage(messageType, payload)
    : encodeJavaTransportMessage(messageType, payload);
}

class JavaObjectReader {
  private readonly buffer: Buffer;
  private offset = 4;
  private readonly handles: unknown[] = [];

  constructor(buffer: Buffer) {
    this.buffer = buffer;
  }

  private u8(): number {
    if (this.offset >= this.buffer.length) throw new Error('Unexpected EOF in Java stream');
    return this.buffer[this.offset++];
  }

  private u16(): number {
    const val = this.buffer.readUInt16BE(this.offset);
    this.offset += 2;
    return val;
  }

  private i32(): number {
    const val = this.buffer.readInt32BE(this.offset);
    this.offset += 4;
    return val;
  }

  private i64(): bigint {
    const val = this.buffer.readBigInt64BE(this.offset);
    this.offset += 8;
    return val;
  }

  private bytes(length: number): Buffer {
    const slice = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  private utf(): string {
    return this.bytes(this.u16()).toString('utf8');
  }

  private skipAnnotations(): void {
    while (true) {
      const tc = this.u8();
      if (tc === 0x78) return;
      if (tc === 0x77) this.bytes(this.u8());
      else if (tc === 0x7a) this.bytes(this.i32());
      else {
        this.offset -= 1;
        this.readObject();
      }
    }
  }

  private readClassDesc(): JavaClassDesc | null {
    const tc = this.u8();
    if (tc === 0x70) return null;
    if (tc === 0x71) return this.handles[this.i32() - 0x7e0000] as JavaClassDesc;
    if (tc !== 0x72) throw new Error(`Unsupported Java classDesc tc=0x${tc.toString(16)}`);
    const name = this.utf();
    const serialVersionUID = this.i64();
    const flags = this.u8();
    const expected = EXPECTED_JAVA_CLASS_SPECS.get(name);
    if (expected) {
      if (serialVersionUID !== expected.suid) {
        throw new Error(`Invalid serialVersionUID for ${name}: expected ${expected.suid}, got ${serialVersionUID}`);
      }
      if (flags !== expected.flags) {
        throw new Error(
          `Invalid serialization flags for ${name}: expected 0x${expected.flags.toString(16)}, got 0x${flags.toString(16)}`,
        );
      }
    }
    const fieldCount = this.u16();
    const desc: JavaClassDesc = { name, serialVersionUID, flags, fields: [], superDesc: null };
    this.handles.push(desc);
    for (let i = 0; i < fieldCount; i += 1) {
      const typeCode = String.fromCharCode(this.u8());
      const fieldName = this.utf();
      if (typeCode === 'L' || typeCode === '[') this.readObject();
      desc.fields.push({ typeCode, fieldName });
    }
    this.skipAnnotations();
    desc.superDesc = this.readClassDesc();
    return desc;
  }

  private readField(typeCode: string): unknown {
    switch (typeCode) {
      case 'B':
        return this.u8();
      case 'Z':
        return this.u8() !== 0;
      case 'C':
      case 'S':
        return this.u16();
      case 'I':
      case 'F':
        return this.i32();
      case 'J':
      case 'D':
        return this.i64();
      case 'L':
      case '[':
        return this.readObject();
      default:
        throw new Error(`Unsupported Java field type ${typeCode}`);
    }
  }

  readObject(): unknown {
    const tc = this.u8();
    if (tc === 0x70) return null;
    if (tc === 0x71) return this.handles[this.i32() - 0x7e0000];
    if (tc === 0x74) {
      const str = this.utf();
      this.handles.push(str);
      return str;
    }
    if (tc === 0x7c) {
      const str = this.bytes(Number(this.i64())).toString('utf8');
      this.handles.push(str);
      return str;
    }
    if (tc === 0x7e) {
      const desc = this.readClassDesc();
      if (!desc) throw new Error('Java enum missing class descriptor');
      const entry: JavaEnum = { kind: 'enum', className: desc.name, value: null };
      this.handles.push(entry);
      entry.value = this.readObject();
      return entry;
    }
    if (tc === 0x75) {
      const desc = this.readClassDesc();
      if (!desc) throw new Error('Java array missing class descriptor');
      const length = this.i32();
      if (desc.name === '[B') {
        const buf = Buffer.from(this.bytes(length));
        this.handles.push(buf);
        return buf;
      }
      const items: unknown[] = [];
      this.handles.push(items);
      for (let i = 0; i < length; i += 1) {
        if (desc.name === '[I') items.push(this.i32());
        else if (desc.name === '[J') items.push(this.i64());
        else items.push(this.readObject());
      }
      return items;
    }
    if (tc === 0x73) {
      const desc = this.readClassDesc();
      if (!desc) throw new Error('Java object missing class descriptor');
      const hierarchy: JavaClassDesc[] = [];
      for (let cur: JavaClassDesc | null = desc; cur; cur = cur.superDesc) hierarchy.unshift(cur);
      const instance: JavaObject = { kind: 'object', className: desc.name, fields: {} };
      this.handles.push(instance);
      for (const layer of hierarchy) {
        for (const field of layer.fields) instance.fields[field.fieldName] = this.readField(field.typeCode);
        if ((layer.flags & 0x01) !== 0) this.skipAnnotations();
      }
      return instance;
    }
    throw new Error(`Unsupported Java serialization token 0x${tc.toString(16)} at offset ${this.offset - 1}`);
  }
}

function isJavaObject(value: unknown): value is JavaObject {
  return typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'object';
}

function isJavaEnum(value: unknown): value is JavaEnum {
  return typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'enum';
}

export function decodeJavaObject(buffer: Buffer): unknown {
  if (buffer.length < 4 || buffer.readUInt32BE(0) !== 0xaced0005) {
    throw new Error('Missing Java ObjectOutputStream magic header 0xaced0005');
  }
  return new JavaObjectReader(buffer).readObject();
}

export function decodeRpcContent(buffer: Buffer): RpcContent {
  if (buffer.length === 0) return { kind: 'empty' };
  if (buffer[0] === 0xff) {
    return { kind: 'transport', serdeVersion: 'V2', ...decodeTransportMessage(buffer.subarray(1)) };
  }
  if (buffer.length >= 4 && buffer.readUInt32BE(0) === 0xaced0005) {
    const obj = decodeJavaObject(buffer);
    if (isJavaObject(obj) && obj.className === 'org.apache.celeborn.common.network.protocol.TransportMessage') {
      const messageType = typeof obj.fields.messageTypeValue === 'number' ? obj.fields.messageTypeValue : 0;
      const payload = Buffer.isBuffer(obj.fields.payload) ? obj.fields.payload : Buffer.alloc(0);
      const serdeField = obj.fields.serdeVersion;
      const serdeVersion = isJavaEnum(serdeField) && typeof serdeField.value === 'string' ? serdeField.value : 'V1';
      return {
        kind: 'transport',
        serdeVersion,
        messageType,
        messageTypeName: messageTypeName(messageType),
        payload,
      };
    }
    if (isJavaObject(obj) && obj.className.endsWith('RpcEndpointVerifier$CheckExistence')) {
      return { kind: 'check-existence', name: typeof obj.fields.name === 'string' ? obj.fields.name : '' };
    }
    if (isJavaObject(obj) && obj.className === 'java.lang.Boolean') {
      return { kind: 'boolean', value: Boolean(obj.fields.value) };
    }
    if (isJavaObject(obj) && obj.className.endsWith('RpcFailure')) {
      return { kind: 'rpc-failure', cause: obj.fields.e };
    }
    return { kind: 'java-object', object: obj };
  }
  return { kind: 'transport', serdeVersion: 'RAW', ...decodeTransportMessage(buffer) };
}

export function encodeNettyRpcRequest({
  senderHost = '127.0.0.1',
  senderPort = null,
  receiverHost = '127.0.0.1',
  receiverPort,
  endpoint,
  content,
}: NettyRpcRequestParams): Buffer {
  const parts: Buffer[] = [];
  if (senderPort === null || senderPort === undefined) parts.push(Buffer.from([0]));
  else parts.push(Buffer.from([1]), writeJavaUtf(senderHost), writeI32(senderPort));
  if (receiverPort === null || receiverPort === undefined) parts.push(Buffer.from([0]));
  else parts.push(Buffer.from([1]), writeJavaUtf(receiverHost), writeI32(receiverPort));
  parts.push(writeJavaUtf(endpoint), content);
  return Buffer.concat(parts);
}

export function decodeNettyRpcRequest(body: Buffer): DecodedNettyRpcRequest {
  let offset = 0;
  let senderHost: string | null = null;
  let senderPort: number | null = null;
  if (body[offset++] === 1) {
    const host = readJavaUtf(body, offset);
    senderHost = host.value;
    senderPort = body.readInt32BE(host.next);
    offset = host.next + 4;
  }
  let receiverHost: string | null = null;
  let receiverPort: number | null = null;
  if (body[offset++] === 1) {
    const host = readJavaUtf(body, offset);
    receiverHost = host.value;
    receiverPort = body.readInt32BE(host.next);
    offset = host.next + 4;
  }
  const endpoint = readJavaUtf(body, offset);
  const contentBytes = body.subarray(endpoint.next);
  return {
    senderHost,
    senderPort,
    receiverHost,
    receiverPort,
    endpoint: endpoint.value,
    contentBytes,
    content: decodeRpcContent(contentBytes),
  };
}
