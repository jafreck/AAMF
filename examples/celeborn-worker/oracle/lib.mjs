import { createHash } from 'node:crypto';

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function readVarint(buffer, offset) {
  let value = 0n;
  let shift = 0n;
  let position = offset;
  while (position < buffer.length) {
    const byte = buffer[position];
    position += 1;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: Number(value), next: position };
    shift += 7n;
    if (shift > 63n) throw new Error('Protobuf varint overflow');
  }
  throw new Error('Truncated protobuf varint');
}

export function writeVarint(value) {
  let current = BigInt(value);
  if (current < 0n) throw new Error('Negative varint');
  const bytes = [];
  do {
    let byte = Number(current & 0x7fn);
    current >>= 7n;
    if (current > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (current > 0n);
  return Buffer.from(bytes);
}

export function parseProto(buffer) {
  const fields = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    const tag = readVarint(buffer, offset);
    offset = tag.next;
    const field = Math.floor(tag.value / 8);
    const wire = tag.value & 7;
    if (field === 0) throw new Error('Protobuf field number zero');
    if (wire === 0) {
      const value = readVarint(buffer, offset);
      offset = value.next;
      fields.push({
        field, wire, start, end: offset,
        value: value.value,
        valueBuffer: buffer.subarray(tag.next, offset),
        raw: buffer.subarray(start, offset),
      });
    } else if (wire === 2) {
      const length = readVarint(buffer, offset);
      offset = length.next;
      const end = offset + length.value;
      if (end > buffer.length) throw new Error('Truncated protobuf field');
      fields.push({
        field, wire, start, end,
        valueBuffer: buffer.subarray(offset, end),
        raw: buffer.subarray(start, end),
      });
      offset = end;
    } else if (wire === 1) {
      offset += 8;
      if (offset > buffer.length) throw new Error('Truncated protobuf fixed64');
      fields.push({ field, wire, start, end: offset, valueBuffer: buffer.subarray(start, offset), raw: buffer.subarray(start, offset) });
    } else if (wire === 5) {
      offset += 4;
      if (offset > buffer.length) throw new Error('Truncated protobuf fixed32');
      fields.push({ field, wire, start, end: offset, valueBuffer: buffer.subarray(start, offset), raw: buffer.subarray(start, offset) });
    } else {
      throw new Error(`Unsupported protobuf wire type ${wire}`);
    }
  }
  return fields;
}

function encodeVarintField(field, value) {
  return Buffer.concat([writeVarint(field * 8), writeVarint(value)]);
}

function encodeLengthField(field, payload) {
  return Buffer.concat([writeVarint(field * 8 + 2), writeVarint(payload.length), payload]);
}

export function frameOf(bytes) {
  const frame = Buffer.from(bytes);
  if (frame.length < 9) throw new Error('Frame is shorter than its header');
  const messageSize = frame.readInt32BE(0);
  const type = frame[4];
  const bodySize = frame.readInt32BE(5);
  if (frame.length !== 9 + messageSize + bodySize) throw new Error('Frame length does not match its header');
  return { frame, messageSize, type, bodySize, rest: frame.subarray(9) };
}

export function frame(type, rest, messageSize = 12) {
  if (type === 3 || type === 4) messageSize = 12;
  const header = Buffer.alloc(9);
  header.writeInt32BE(messageSize, 0);
  header[4] = type;
  header.writeInt32BE(rest.length - messageSize, 5);
  return Buffer.concat([header, rest]);
}

export function parseRpcRequest(frameBytes) {
  const { rest, type } = frameOf(frameBytes);
  if (type !== 3) throw new Error(`Not an RPC request: ${type}`);
  const requestId = rest.subarray(0, 8);
  const messageLength = rest.readInt32BE(8);
  const message = rest.subarray(12);
  if (message.length !== messageLength) throw new Error('RPC message length does not match its header');
  let offset = 0;
  function readUtf() {
    const length = message.readUInt16BE(offset);
    offset += 2;
    const text = message.toString('utf8', offset, offset + length);
    offset += length;
    return text;
  }
  const senderFlag = message[offset];
  offset += 1;
  let senderHost = null;
  let senderPort = null;
  let senderPortOffset = null;
  if (senderFlag) {
    senderHost = readUtf();
    senderPortOffset = offset;
    senderPort = message.readInt32BE(offset);
    offset += 4;
  }
  const receiverFlag = message[offset];
  offset += 1;
  let receiverHost = null;
  let receiverPort = null;
  let receiverPortOffset = null;
  if (receiverFlag) {
    receiverHost = readUtf();
    receiverPortOffset = offset;
    receiverPort = message.readInt32BE(offset);
    offset += 4;
  }
  const endpoint = readUtf();
  return {
    requestId, messageLength, message, senderHost, senderPort, senderPortOffset,
    receiverHost, receiverPort, receiverPortOffset, endpoint, contentOffset: offset,
    content: message.subarray(offset),
  };
}

export function rebuildRpcRequest(original, { senderPort, receiverPort, content } = {}) {
  const parsed = parseRpcRequest(original);
  const message = Buffer.from(parsed.message);
  if (senderPort !== undefined && parsed.senderPortOffset !== null) message.writeInt32BE(senderPort, parsed.senderPortOffset);
  if (receiverPort !== undefined && parsed.receiverPortOffset !== null) message.writeInt32BE(receiverPort, parsed.receiverPortOffset);
  const nextContent = content ?? parsed.content;
  const rebuilt = nextContent === parsed.content ? message
    : Buffer.concat([message.subarray(0, parsed.contentOffset), nextContent]);
  const rest = Buffer.alloc(12 + rebuilt.length);
  parsed.requestId.copy(rest, 0);
  rest.writeInt32BE(rebuilt.length, 8);
  rebuilt.copy(rest, 12);
  return frame(3, rest);
}

export function isDirectTransportBody(body) {
  if (body.length < 8) return false;
  const type = body.readInt32BE(0);
  const length = body.readInt32BE(4);
  return type > 0 && type <= 96 && length >= 0 && body.length === 8 + length;
}

export function parseRpcBody(frameBytes) {
  const { rest, type } = frameOf(frameBytes);
  if (type !== 3) throw new Error(`Not an RPC request: ${type}`);
  const requestId = rest.subarray(0, 8);
  const messageLength = rest.readInt32BE(8);
  const body = rest.subarray(12);
  if (body.length !== messageLength) throw new Error('RPC body length does not match its header');
  return { requestId, body };
}

export function rebuildRpcBodyFrame(original, body) {
  const parsed = parseRpcBody(original);
  const rest = Buffer.alloc(12 + body.length);
  parsed.requestId.copy(rest, 0);
  rest.writeInt32BE(body.length, 8);
  body.copy(rest, 12);
  return frame(3, rest);
}

export function parseRpcResponse(frameBytes) {
  const { rest, type } = frameOf(frameBytes);
  if (type !== 4) throw new Error(`Not an RPC response: ${type}`);
  const requestId = rest.subarray(0, 8);
  const messageLength = rest.readInt32BE(8);
  const body = rest.subarray(12);
  if (body.length !== messageLength) throw new Error('RPC response length does not match its header');
  return { requestId, body };
}

export function rebuildRpcResponse(original, body) {
  const parsed = parseRpcResponse(original);
  const rest = Buffer.alloc(12 + body.length);
  parsed.requestId.copy(rest, 0);
  rest.writeInt32BE(body.length, 8);
  body.copy(rest, 12);
  return frame(4, rest);
}

export function parseTransportMessage(buffer) {
  if (buffer.length < 8) return null;
  const type = buffer.readInt32BE(0);
  const length = buffer.readInt32BE(4);
  if (length < 0 || buffer.length !== 8 + length) return null;
  return { type, payload: buffer.subarray(8), length };
}

export function rebuildTransportMessage(type, payload) {
  const header = Buffer.alloc(8);
  header.writeInt32BE(type, 0);
  header.writeInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

export function streamIdFromStreamHandler(payload) {
  for (const item of parseProto(payload)) {
    if (item.field === 1 && item.wire === 0) return item.value;
  }
  return null;
}

export function streamHandlerFromFrame(frameBytes) {
  const parsed = frameOf(frameBytes);
  if (parsed.type !== 4) return null;
  const response = parseRpcResponse(frameBytes);
  const transport = parseTransportMessage(response.body);
  if (!transport || transport.type !== 52) return null;
  const streamId = streamIdFromStreamHandler(transport.payload);
  if (streamId === null) return null;
  return { response, transport, streamId };
}

function mapProtoFields(buffer, mapping) {
  const fields = parseProto(buffer);
  const parts = [];
  for (const item of fields) {
    const replacement = mapping(item);
    parts.push(replacement ?? item.raw);
  }
  return Buffer.concat(parts);
}

export function rewriteStreamSlicePayload(payload, oldId, newId) {
  if (oldId === newId) return payload;
  return mapProtoFields(payload, item => {
    if (item.field !== 1 || item.wire !== 2) return null;
    const nested = mapProtoFields(item.valueBuffer, inner => {
      if (inner.field === 1 && inner.wire === 0 && inner.value === oldId) return encodeVarintField(1, newId);
      return null;
    });
    return encodeLengthField(1, nested);
  });
}

export function rewriteStreamIdPayload(type, payload, oldId, newId) {
  if (oldId === newId) return payload;
  if (type === 52) {
    return mapProtoFields(payload, item =>
      item.field === 1 && item.wire === 0 && item.value === oldId ? encodeVarintField(1, newId) : null);
  }
  if (type === 63) {
    return mapProtoFields(payload, item => {
      if (item.field !== 1 || item.wire !== 2) return null;
      const nested = mapProtoFields(item.valueBuffer, inner =>
        inner.field === 1 && inner.wire === 0 && inner.value === oldId ? encodeVarintField(1, newId) : null);
      return encodeLengthField(1, nested);
    });
  }
  if (type === 60) {
    return mapProtoFields(payload, item =>
      item.field === 2 && item.wire === 0 && item.value === oldId ? encodeVarintField(2, newId) : null);
  }
  if (type === 61) {
    return mapProtoFields(payload, item =>
      item.field === 1 && item.wire === 0 && item.value === oldId ? encodeVarintField(1, newId) : null);
  }
  return payload;
}

export function rewriteStreamIdContent(content, oldId, newId) {
  const transport = parseTransportMessage(content);
  if (!transport) return content;
  const payload = rewriteStreamIdPayload(transport.type, transport.payload, oldId, newId);
  if (payload === transport.payload) return content;
  return rebuildTransportMessage(transport.type, payload);
}

export function rewriteFixedStreamIdFrame(frameBytes, oldId, newId) {
  if (oldId === newId) return frameBytes;
  const parsed = frameOf(frameBytes);
  if (parsed.type !== 1 && parsed.type !== 17 && parsed.type !== 19) return frameBytes;
  const output = Buffer.from(frameBytes);
  output.writeBigInt64BE(BigInt(newId), 9);
  return output;
}

export function rewriteChunkSuccessStreamId(frameBytes, oldId, newId) {
  const parsed = frameOf(frameBytes);
  return parsed.type === 1 ? rewriteFixedStreamIdFrame(frameBytes, oldId, newId) : frameBytes;
}

export function javaTransportType(content) {
  if (content.length < 4 || content.readUInt32BE(0) !== 0xaced0005) return null;
  let offset = 0;
  const marker = Buffer.from([0x78, 0x70]);
  while ((offset = content.indexOf(marker, offset)) >= 0) {
    if (offset + 8 <= content.length && content[offset + 6] === 0x75 && content[offset + 7] === 0x72) {
      return content.readInt32BE(offset + 2);
    }
    offset += 1;
  }
  return null;
}

export function findJavaTransportPayload(content, appId) {
  const needle = Buffer.concat([Buffer.from([0x0a]), writeVarint(Buffer.byteLength(appId)), Buffer.from(appId)]);
  const start = content.indexOf(needle);
  if (start < 4) return null;
  const length = content.readInt32BE(start - 4);
  if (length <= 0 || start + length > content.length) return null;
  return { start, length, payload: content.subarray(start, start + length) };
}

export function rebuildJavaTransportPayload(content, found, payload) {
  const head = content.subarray(0, found.start - 4);
  const length = Buffer.alloc(4);
  length.writeInt32BE(payload.length, 0);
  return Buffer.concat([head, length, payload, content.subarray(found.start + found.length)]);
}

const portRolesByField = { 5: 'rpc', 6: 'push', 7: 'fetch', 8: 'replicate' };

export function rewriteReserveSlotsPayload(payload, portPairs) {
  const candidateByRole = { rpc: new Map(), push: new Map(), fetch: new Map(), replicate: new Map() };
  const tuples = new Map();
  for (const pair of portPairs) {
    for (const role of ['rpc', 'push', 'fetch', 'replicate']) {
      candidateByRole[role].set(pair.baseline[role], pair.candidate[role]);
    }
    tuples.set(
      [pair.baseline.rpc, pair.baseline.push, pair.baseline.fetch, pair.baseline.replicate].join(':'),
      [pair.candidate.rpc, pair.candidate.push, pair.candidate.fetch, pair.candidate.replicate].join(':'));
  }
  function rewriteValueString(text) {
    const match = /^([^:]+):(\d+):(\d+):(\d+):(\d+)$/.exec(text);
    if (!match) return null;
    const replacement = tuples.get([match[2], match[3], match[4], match[5]].join(':'));
    if (replacement === undefined) return null;
    return `${match[1]}:${replacement}`;
  }
  function rewriteTree(buffer) {
    const fields = parseProto(buffer);
    const parts = [];
    let changed = false;
    for (const item of fields) {
      const role = portRolesByField[item.field];
      if (role && item.wire === 0) {
        const replacement = candidateByRole[role].get(item.value);
        if (replacement !== undefined && replacement !== item.value) {
          parts.push(encodeVarintField(item.field, replacement));
          changed = true;
          continue;
        }
      }
      if (item.wire === 2) {
        const text = item.valueBuffer.toString('utf8');
        const replaced = rewriteValueString(text);
        if (replaced !== null) {
          parts.push(encodeLengthField(item.field, Buffer.from(replaced)));
          changed = true;
          continue;
        }
        let nested = null;
        try {
          nested = rewriteTree(item.valueBuffer);
        } catch {
          nested = null;
        }
        if (nested && !nested.equals(item.valueBuffer)) {
          parts.push(encodeLengthField(item.field, nested));
          changed = true;
          continue;
        }
      }
      parts.push(item.raw);
    }
    return changed ? Buffer.concat(parts) : buffer;
  }
  return rewriteTree(payload);
}

export function rewriteContentForCandidate(content, options) {
  const { appId, portPairs, baselineStreamId, candidateStreamId } = options;
  if (content.length >= 4 && content.readUInt32BE(0) === 0xaced0005) {
    const type = javaTransportType(content);
    if (type === 28) {
      const found = findJavaTransportPayload(content, appId);
      if (!found) throw new Error('Cannot locate ReserveSlots payload in captured frame');
      const payload = rewriteReserveSlotsPayload(found.payload, portPairs);
      return rebuildJavaTransportPayload(content, found, payload);
    }
    return content;
  }
  if (baselineStreamId !== null && candidateStreamId !== null) {
    return rewriteStreamIdContent(content, baselineStreamId, candidateStreamId);
  }
  return content;
}

export function rewriteResponseForComparison(frameBytes, context) {
  const parsed = frameOf(frameBytes);
  if (parsed.type === 1 || parsed.type === 17 || parsed.type === 19) {
    if (context.baselineStreamId === null || context.candidateStreamId === null) return frameBytes;
    return rewriteFixedStreamIdFrame(frameBytes, context.baselineStreamId, context.candidateStreamId);
  }
  if (parsed.type === 3) {
    const raw = parseRpcBody(frameBytes);
    if (isDirectTransportBody(raw.body) && context.baselineStreamId !== null && context.candidateStreamId !== null) {
      const body = rewriteStreamIdContent(raw.body, context.baselineStreamId, context.candidateStreamId);
      if (body !== raw.body) return rebuildRpcBodyFrame(frameBytes, body);
    }
    return frameBytes;
  }
  if (parsed.type === 4) {
    const handler = streamHandlerFromFrame(frameBytes);
    if (handler) {
      if (context.baselineStreamId === null || context.candidateStreamId === null) return frameBytes;
      const payload = rewriteStreamIdPayload(52, handler.transport.payload, context.baselineStreamId, context.candidateStreamId);
      const body = rebuildTransportMessage(52, payload);
      return rebuildRpcResponse(frameBytes, body);
    }
  }
  return frameBytes;
}

function normalizeCommitEpochPayload(payload) {
  let changed = false;
  const parts = [];
  for (const item of parseProto(payload)) {
    if (item.field === 6 && item.wire === 0) {
      parts.push(encodeVarintField(6, 0));
      changed = true;
      continue;
    }
    parts.push(item.raw);
  }
  return changed ? Buffer.concat(parts) : payload;
}

export function normalizeTranscriptEvents(events, options) {
  const { appId, portPairs, masterIds } = options;
  const relevant = events.filter(event => !masterIds.includes(event.endpoint));
  const streamIds = new Map();
  const zeroPairs = portPairs.map(pair => ({
    baseline: pair.baseline,
    candidate: { rpc: 0, push: 0, fetch: 0, replicate: 0 },
  }));
  const result = relevant.map(event => {
    let bytes = Buffer.from(event.bytes, 'base64');
    const { direction, type } = event;
    let streamId = streamIds.get(event.connection) ?? null;
    if (direction === 's2c' && type === 4) {
      const handler = streamHandlerFromFrame(bytes);
      if (handler) {
        streamId = handler.streamId;
        streamIds.set(event.connection, streamId);
      }
    }
    if (direction === 'c2s' && type === 3) {
      const raw = parseRpcBody(bytes);
      if (isDirectTransportBody(raw.body)) {
        if (streamId !== null) {
          bytes = rebuildRpcBodyFrame(bytes, rewriteStreamIdContent(raw.body, streamId, 0));
        }
      } else {
        const parsed = parseRpcRequest(bytes);
        let content = parsed.content;
        const javaType = javaTransportType(content);
        if (javaType === 28) {
          const found = findJavaTransportPayload(content, appId);
          if (!found) throw new Error('Missing ReserveSlots payload during normalization');
          const payload = rewriteReserveSlotsPayload(found.payload, zeroPairs);
          content = rebuildJavaTransportPayload(content, found, payload);
        } else if (javaType === 30) {
          const found = findJavaTransportPayload(content, appId);
          if (!found) throw new Error('Missing CommitFiles payload during normalization');
          const payload = normalizeCommitEpochPayload(found.payload);
          content = rebuildJavaTransportPayload(content, found, payload);
        } else if (streamId !== null) {
          content = rewriteStreamIdContent(content, streamId, 0);
        }
        bytes = rebuildRpcRequest(bytes, {
          senderPort: parsed.senderPort === null ? undefined : 0,
          receiverPort: parsed.receiverPort === null ? undefined : 0,
          content,
        });
      }
    } else if (direction === 's2c' && type === 4) {
      const handler = streamHandlerFromFrame(bytes);
      if (handler && streamId !== null) {
        const payload = rewriteStreamIdPayload(52, handler.transport.payload, streamId, 0);
        const body = rebuildTransportMessage(52, payload);
        bytes = rebuildRpcResponse(bytes, body);
      }
    } else if (direction === 's2c' && (type === 1 || type === 17 || type === 19) && streamId !== null) {
      bytes = rewriteFixedStreamIdFrame(bytes, streamId, 0);
    } else if (direction === 's2c' && type === 3) {
      const raw = parseRpcBody(bytes);
      if (isDirectTransportBody(raw.body) && streamId !== null) {
        bytes = rebuildRpcBodyFrame(bytes, rewriteStreamIdContent(raw.body, streamId, 0));
      }
    }
    if (type === 3 || type === 4 || type === 11 || type === 12) {
      bytes = Buffer.from(bytes);
      bytes.fill(0, 9, 17);
    }
    return { ...event, bytes: bytes.toString('base64') };
  });
  return result;
}

function extractMasterTemplatesFor(events) {
  const frames = new Map();
  const order = new Map();
  const pending = new Map();
  for (const event of events) {
    const bytes = Buffer.from(event.bytes, 'base64');
    if (event.direction === 'c2s' && event.type === 3) {
      const parsed = parseRpcRequest(bytes);
      let key = parsed.endpoint;
      if (key === 'MasterEndpoint' || key === 'MasterInternalEndpoint') {
        const type = javaTransportType(parsed.content);
        key = `${key}:${type}`;
      }
      pending.set(parsed.requestId.toString('hex'), key);
    } else if (event.direction === 's2c' && event.type === 4) {
      const parsed = parseRpcResponse(bytes);
      const key = pending.get(parsed.requestId.toString('hex'));
      if (!key) continue;
      const template = Buffer.from(bytes);
      template.fill(0, 9, 17);
      const encoded = template.toString('base64');
      if (!frames.has(key)) { frames.set(key, []); order.set(key, []); }
      if (!order.get(key).includes(encoded)) order.get(key).push(encoded);
      pending.delete(parsed.requestId.toString('hex'));
    }
  }
  const result = {};
  const heartbeatKey = 'MasterEndpoint:2';
  for (const key of [...frames.keys()].sort()) {
    const variants = order.get(key);
    if (key === heartbeatKey) {
      if (variants.length === 1) result[key] = { registered: variants[0] };
      else if (variants.length === 2) result[key] = { unregistered: variants[0], registered: variants[1] };
      else throw new Error(`Unexpected heartbeat response variants for ${key}`);
    } else if (variants.length === 1) {
      result[key] = variants[0];
    } else {
      throw new Error(`Nondeterministic master templates for ${key}`);
    }
  }
  return result;
}

export function extractMasterTemplates(events, masterIds) {
  const result = {};
  for (const masterId of masterIds) {
    result[masterId] = extractMasterTemplatesFor(events.filter(event => event.endpoint === masterId));
  }
  return result;
}

export function canonicalRestBody(body, options) {
  let value = body;
  const { ports = {}, storages = {} } = options ?? {};
  for (const [workerId, storage] of Object.entries(storages)) {
    if (storage) value = value.split(storage).join(`{{storage:${workerId}}}`);
  }
  value = value.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '{{timestamp}}');
  value = value.replace(/\b(LastHeartbeat:\s*)\d+/g, '$1{{timestamp}}');
  value = value.replace(/\b(HeartbeatElapsedSeconds:\s*)\d+/g, '$1{{duration}}');
  value = value.replace(/\b(stateStartTime=)\d+/g, '$1{{timestamp}}');
  value = value.replace(/\b(usableSpace:\s*)[^,)\n]+/g, '$1{{diskUsableSpace}}');
  value = value.replace(/\b(totalSpace:\s*)[^,)\n]+/g, '$1{{diskTotalSpace}}');
  value = value.replace(/\b(avgFlushTime:\s*)[^,)\n]+/g, '$1{{duration}}');
  value = value.replace(/\b(avgFetchTime:\s*)[^,)\n]+/g, '$1{{duration}}');
  const replacements = [];
  for (const [role, rawPorts] of Object.entries(ports)) {
    for (const port of Array.isArray(rawPorts) ? rawPorts : [rawPorts]) {
      if (Number.isInteger(port)) replacements.push([String(port), `{{${role}}}`]);
    }
  }
  replacements.sort((left, right) => right[0].length - left[0].length);
  for (const [port, placeholder] of replacements) {
    value = value.replace(new RegExp(`(?<!\\d)${port}(?!\\d)`, 'g'), placeholder);
  }
  return value;
}

export function parsePrometheusSamples(text) {
  const samples = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{.*?\})?\s+(\S+)(?:\s+\S+)?$/.exec(line);
    if (!match) continue;
    const numeric = Number(match[3]);
    samples.push({
      name: match[1],
      labels: match[2] ?? '',
      value: Number.isFinite(numeric) ? numeric : match[3],
    });
  }
  return samples;
}

export function metricIdentity(sample) {
  return `${sample.name}${sample.labels ?? ''}`;
}

export function selectPrometheusSamples(text, names) {
  const wanted = new Set(names);
  return parsePrometheusSamples(text).filter(sample => wanted.has(sample.name));
}
