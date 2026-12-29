import { createHash } from 'node:crypto';

export const PROTOCOL_VERSION = 'geos-oracle-v1';
export const GEOS_PINNED_VERSION = '3.15.1';
export const GEOS_PINNED_COMMIT = '355bdf141fbe22ba87d80c8324fc23213bfe7bcd';

const MAX_BUFFER_RELATIVE_AREA_DIFF = 1.2e-2;
const MAX_BUFFER_HAUSDORFF_FACTOR = 100.0;
const MIN_BUFFER_DISTANCE_TOLERANCE = 1.0e-8;
const ARC_DISCRETIZATION_STEPS = 32;
const STUB_ERROR_PATTERN = /\b(?:not implemented|unimplemented|todo|unknown (?:xml |c-api )?op|unsupported op)\b/i;

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function parseTarOctal(buf, start, length) {
  if ((buf[start] & 0x80) !== 0) {
    let val = 0;
    for (let i = start + 1; i < start + length; i += 1) {
      val = val * 256 + buf[i];
    }
    return val;
  }
  const raw = buf.subarray(start, start + length).toString('ascii').replace(/\0.*$/, '').trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid tar numeric field: ${raw}`);
  }
  return parsed;
}

function parseTarString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8');
}

function parsePaxHeaders(buf) {
  const headers = {};
  let offset = 0;
  while (offset < buf.length) {
    const space = buf.indexOf(0x20, offset);
    if (space === -1) break;
    const len = Number.parseInt(buf.subarray(offset, space).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0 || offset + len > buf.length) break;
    const record = buf.subarray(space + 1, offset + len - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0) {
      headers[record.slice(0, eq)] = record.slice(eq + 1);
    }
    offset += len;
  }
  return headers;
}

function normalizeTarPath(rawPath) {
  const cleaned = rawPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\0')) {
    throw new Error(`Unsafe tar entry path: ${rawPath}`);
  }
  const parts = cleaned.split('/');
  if (parts.some(p => p === '' || p === '.' || p === '..')) {
    throw new Error(`Unsafe tar entry path: ${rawPath}`);
  }
  return cleaned;
}

export function readTarArchive(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const entries = new Map();
  let offset = 0;
  let nextPax = null;
  let nextLongName = null;

  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) { allZero = false; break; }
    }
    if (allZero) break;

    const rawName = parseTarString(header, 0, 100);
    const size = parseTarOctal(header, 124, 12);
    const typeFlag = header[156];
    const prefix = parseTarString(header, 345, 155);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) {
      throw new Error(`Truncated tar entry: ${rawName}`);
    }
    const payload = buf.subarray(dataStart, dataEnd);
    const nextOffset = dataStart + Math.ceil(size / 512) * 512;

    if (typeFlag === 0x78) {
      nextPax = parsePaxHeaders(payload);
      offset = nextOffset;
      continue;
    }
    if (typeFlag === 0x67) {
      offset = nextOffset;
      continue;
    }
    if (typeFlag === 0x4c) {
      nextLongName = payload.toString('utf8').replace(/\0+$/, '');
      offset = nextOffset;
      continue;
    }

    let fullName = nextPax?.path ?? nextLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    const effectiveSize = nextPax?.size !== undefined ? Number(nextPax.size) : size;
    nextPax = null;
    nextLongName = null;

    if (typeFlag === 0x30 || typeFlag === 0x00) {
      const normalized = normalizeTarPath(fullName);
      if (dataStart + effectiveSize > buf.length) {
        throw new Error(`Truncated tar payload for ${normalized}`);
      }
      entries.set(normalized, Buffer.from(buf.subarray(dataStart, dataStart + effectiveSize)));
    }
    offset = dataStart + Math.ceil(effectiveSize / 512) * 512;
  }
  return entries;
}

function tokenizeWkt(text) {
  const tokens = [];
  let index = 0;
  const length = text.length;
  while (index < length) {
    const ch = text[index];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      index += 1;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === ',') {
      tokens.push(ch);
      index += 1;
      continue;
    }
    const start = index;
    while (index < length) {
      const c = text[index];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '(' || c === ')' || c === ',') break;
      index += 1;
    }
    tokens.push(text.slice(start, index));
  }
  return tokens;
}

function parseNumberToken(token) {
  const upper = token.toUpperCase();
  if (upper === 'NAN') return Number.NaN;
  if (upper === 'INF' || upper === '+INF' || upper === 'INFINITY') return Number.POSITIVE_INFINITY;
  if (upper === '-INF' || upper === '-INFINITY') return Number.NEGATIVE_INFINITY;
  const value = Number(token);
  if (Number.isNaN(value)) throw new Error(`Invalid WKT number: ${token}`);
  return value === 0 ? 0 : value;
}

export function parseWkt(input) {
  const tokens = tokenizeWkt(String(input ?? ''));
  if (tokens.length === 0) throw new Error('Empty WKT input');
  let cursor = 0;
  const peek = () => tokens[cursor];
  const next = () => {
    if (cursor >= tokens.length) throw new Error('Unexpected end of WKT');
    return tokens[cursor++];
  };
  const expect = expected => {
    const actual = next();
    if (actual !== expected) throw new Error(`Expected '${expected}' in WKT, got '${actual}'`);
  };

  function readDimModifier() {
    const token = peek()?.toUpperCase();
    if (token === 'Z' || token === 'M' || token === 'ZM') {
      cursor += 1;
      return token;
    }
    return '';
  }

  function readCoord(expectedDim) {
    const coords = [];
    while (cursor < tokens.length) {
      const t = peek();
      if (t === ',' || t === ')' || t === '(') break;
      coords.push(parseNumberToken(next()));
    }
    if (coords.length < 2) throw new Error('Coordinate requires at least 2 ordinates');
    if (expectedDim && coords.length < expectedDim) {
      throw new Error(`Coordinate dimension ${coords.length} below ${expectedDim}`);
    }
    return coords;
  }

  function readCoordSeq(expectedDim) {
    expect('(');
    const seq = [readCoord(expectedDim)];
    while (peek() === ',') {
      next();
      seq.push(readCoord(expectedDim));
    }
    expect(')');
    return seq;
  }

  function readRings(expectedDim) {
    expect('(');
    const rings = [];
    while (true) {
      if (peek()?.toUpperCase() === 'EMPTY') {
        next();
        rings.push([]);
      } else {
        rings.push(readCoordSeq(expectedDim));
      }
      if (peek() !== ',') break;
      next();
    }
    expect(')');
    return rings;
  }

  function readMultiPoint(dimMod, expectedDim) {
    expect('(');
    const points = [];
    while (true) {
      if (peek()?.toUpperCase() === 'EMPTY') {
        next();
        points.push({ type: 'POINT', dimMod, empty: true, coords: null });
      } else if (peek() === '(') {
        next();
        if (peek()?.toUpperCase() === 'EMPTY') {
          next();
          points.push({ type: 'POINT', dimMod, empty: true, coords: null });
        } else {
          points.push({ type: 'POINT', dimMod, empty: false, coords: readCoord(expectedDim) });
        }
        expect(')');
      } else {
        points.push({ type: 'POINT', dimMod, empty: false, coords: readCoord(expectedDim) });
      }
      if (peek() !== ',') break;
      next();
    }
    expect(')');
    return points;
  }

  function readGeometry(defaultType) {
    let type = defaultType;
    if (!type) type = next().toUpperCase();
    const dimMod = readDimModifier();
    const expectedDim = dimMod === 'ZM' ? 4 : dimMod === 'Z' || dimMod === 'M' ? 3 : 2;
    if (peek()?.toUpperCase() === 'EMPTY') {
      next();
      return { type, dimMod, empty: true, coords: null, rings: [], geometries: [] };
    }
    if (type !== 'MULTIPOINT' && peek() === '(' &&
        tokens[cursor + 1]?.toUpperCase() === 'EMPTY' && tokens[cursor + 2] === ')') {
      cursor += 3;
      return { type, dimMod, empty: true, coords: null, rings: [], geometries: [] };
    }
    if (type === 'POINT') {
      expect('(');
      const coords = readCoord(expectedDim);
      expect(')');
      return { type, dimMod, empty: false, coords };
    }
    if (type === 'LINESTRING' || type === 'LINEARRING' || type === 'CIRCULARSTRING') {
      return { type, dimMod, empty: false, coords: readCoordSeq(expectedDim) };
    }
    if (type === 'POLYGON') {
      return { type, dimMod, empty: false, rings: readRings(expectedDim) };
    }
    if (type === 'MULTIPOINT') {
      return { type, dimMod, empty: false, geometries: readMultiPoint(dimMod, expectedDim) };
    }
    if (type === 'MULTILINESTRING') {
      expect('(');
      const geometries = [];
      while (true) {
        if (peek()?.toUpperCase() === 'EMPTY') {
          next();
          geometries.push({ type: 'LINESTRING', dimMod, empty: true, coords: null });
        } else {
          geometries.push({ type: 'LINESTRING', dimMod, empty: false, coords: readCoordSeq(expectedDim) });
        }
        if (peek() !== ',') break;
        next();
      }
      expect(')');
      return { type, dimMod, empty: false, geometries };
    }
    if (type === 'MULTIPOLYGON') {
      expect('(');
      const geometries = [];
      while (true) {
        if (peek()?.toUpperCase() === 'EMPTY') {
          next();
          geometries.push({ type: 'POLYGON', dimMod, empty: true, rings: [] });
        } else {
          geometries.push({ type: 'POLYGON', dimMod, empty: false, rings: readRings(expectedDim) });
        }
        if (peek() !== ',') break;
        next();
      }
      expect(')');
      return { type, dimMod, empty: false, geometries };
    }
    if (type === 'COMPOUNDCURVE') {
      expect('(');
      const geometries = [];
      while (true) {
        if (peek()?.toUpperCase() === 'EMPTY') {
          next();
          geometries.push({ type: 'LINESTRING', dimMod, empty: true, coords: null });
        } else if (peek() === '(') {
          geometries.push({ type: 'LINESTRING', dimMod, empty: false, coords: readCoordSeq(expectedDim) });
        } else {
          geometries.push(readGeometry());
        }
        if (peek() !== ',') break;
        next();
      }
      expect(')');
      return { type, dimMod, empty: false, geometries };
    }
    if (type === 'CURVEPOLYGON') {
      expect('(');
      const geometries = [];
      while (true) {
        if (peek()?.toUpperCase() === 'EMPTY') {
          next();
          geometries.push({ type: 'LINESTRING', dimMod, empty: true, coords: null });
        } else if (peek() === '(') {
          geometries.push({ type: 'LINESTRING', dimMod, empty: false, coords: readCoordSeq(expectedDim) });
        } else {
          geometries.push(readGeometry());
        }
        if (peek() !== ',') break;
        next();
      }
      expect(')');
      return { type, dimMod, empty: false, geometries };
    }
    if (type === 'MULTICURVE' || type === 'MULTISURFACE' || type === 'GEOMETRYCOLLECTION') {
      expect('(');
      const geometries = [];
      while (true) {
        if (peek() === '(' && type === 'MULTICURVE') {
          geometries.push({ type: 'LINESTRING', dimMod, empty: false, coords: readCoordSeq(expectedDim) });
        } else if (peek() === '(' && type === 'MULTISURFACE') {
          geometries.push({ type: 'POLYGON', dimMod, empty: false, rings: readRings(expectedDim) });
        } else {
          geometries.push(readGeometry());
        }
        if (peek() !== ',') break;
        next();
      }
      expect(')');
      return { type, dimMod, empty: false, geometries };
    }
    throw new Error(`Unsupported WKT geometry type: ${type}`);
  }

  const geom = readGeometry();
  if (cursor !== tokens.length) {
    throw new Error(`Trailing WKT token: ${tokens[cursor]}`);
  }
  return geom;
}

function circularArcSpec(p0, p1, p2) {
  const ax = p0[0];
  const ay = p0[1];
  const bx = p1[0];
  const by = p1[1];
  const cx = p2[0];
  const cy = p2[1];
  if (Math.abs(ax - cx) < 1e-12 && Math.abs(ay - cy) < 1e-12) {
    const mx = 0.5 * (ax + bx);
    const my = 0.5 * (ay + by);
    const r = Math.hypot(ax - mx, ay - my);
    return { kind: 'full-circle', cx: mx, cy: my, radius: r, startAngle: Math.atan2(ay - my, ax - mx) };
  }
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-12) {
    return { kind: 'linear' };
  }
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cx * cx + cy * cy;
  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const radius = Math.hypot(ax - ux, ay - uy);
  const a0 = Math.atan2(ay - uy, ax - ux);
  const a1 = Math.atan2(by - uy, bx - ux);
  const a2Ang = Math.atan2(cy - uy, cx - ux);
  const norm = ang => ((ang % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  const ccw01 = norm(a1 - a0);
  const ccw02 = norm(a2Ang - a0);
  const isCcw = ccw01 < ccw02;
  const sweep = isCcw ? ccw02 : -(2 * Math.PI - ccw02);
  return { kind: 'arc', cx: ux, cy: uy, radius, startAngle: a0, sweep, isCcw };
}

function angleInArcSweep(angle, startAngle, sweep) {
  const twoPi = 2 * Math.PI;
  const norm = a => ((a % twoPi) + twoPi) % twoPi;
  if (sweep >= 0) {
    return norm(angle - startAngle) <= sweep + 1e-12;
  }
  return norm(startAngle - angle) <= (-sweep) + 1e-12;
}

function circularArcLength(p0, p1, p2) {
  const spec = circularArcSpec(p0, p1, p2);
  if (spec.kind === 'linear') {
    return Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) + Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
  }
  if (spec.kind === 'full-circle') return 2 * Math.PI * spec.radius;
  return spec.radius * Math.abs(spec.sweep);
}

function circularArcSignedAreaContribution(p0, p1, p2) {
  const spec = circularArcSpec(p0, p1, p2);
  if (spec.kind === 'linear') {
    return 0.5 * ((p0[0] * p1[1] - p1[0] * p0[1]) + (p1[0] * p2[1] - p2[0] * p1[1]));
  }
  if (spec.kind === 'full-circle') {
    return Math.PI * spec.radius * spec.radius;
  }
  const chordArea = 0.5 * (p0[0] * p2[1] - p2[0] * p0[1]);
  const segArea = 0.5 * spec.radius * spec.radius * (spec.sweep - Math.sin(spec.sweep));
  return chordArea + segArea;
}

function updateBboxWithArc(bbox, p0, p1, p2) {
  const spec = circularArcSpec(p0, p1, p2);
  updateBbox(bbox, p0);
  updateBbox(bbox, p1);
  updateBbox(bbox, p2);
  if (spec.kind === 'linear') return;
  if (spec.kind === 'full-circle') {
    updateBbox(bbox, [spec.cx - spec.radius, spec.cy - spec.radius]);
    updateBbox(bbox, [spec.cx + spec.radius, spec.cy + spec.radius]);
    return;
  }
  const cardinals = [
    [0, spec.cx + spec.radius, spec.cy],
    [Math.PI / 2, spec.cx, spec.cy + spec.radius],
    [Math.PI, spec.cx - spec.radius, spec.cy],
    [-Math.PI / 2, spec.cx, spec.cy - spec.radius],
  ];
  for (const [ang, x, y] of cardinals) {
    if (angleInArcSweep(ang, spec.startAngle, spec.sweep)) {
      updateBbox(bbox, [x, y]);
    }
  }
}

function pointToArcDistSq(px, py, p0, p1, p2) {
  const spec = circularArcSpec(p0, p1, p2);
  if (spec.kind === 'linear') {
    return Math.min(
      pointToSegmentDistSq(px, py, p0[0], p0[1], p1[0], p1[1]),
      pointToSegmentDistSq(px, py, p1[0], p1[1], p2[0], p2[1]),
    );
  }
  const distToCenter = Math.hypot(px - spec.cx, py - spec.cy);
  if (spec.kind === 'full-circle') {
    const diff = distToCenter - spec.radius;
    return diff * diff;
  }
  const ang = Math.atan2(py - spec.cy, px - spec.cx);
  if (distToCenter > 0 && angleInArcSweep(ang, spec.startAngle, spec.sweep)) {
    const diff = distToCenter - spec.radius;
    return diff * diff;
  }
  const d0 = (px - p0[0]) ** 2 + (py - p0[1]) ** 2;
  const d2 = (px - p2[0]) ** 2 + (py - p2[1]) ** 2;
  return Math.min(d0, d2);
}

function minorArcWindingContribution(px, py, p0, p2, spec, subSweep) {
  const vx0 = p0[0] - px;
  const vy0 = p0[1] - py;
  const vx2 = p2[0] - px;
  const vy2 = p2[1] - py;
  const cross = vx0 * vy2 - vy0 * vx2;
  const dot = vx0 * vx2 + vy0 * vy2;
  const alpha = Math.atan2(cross, dot);
  const dx = px - spec.cx;
  const dy = py - spec.cy;
  if (dx * dx + dy * dy < spec.radius * spec.radius) {
    const side = (p2[0] - p0[0]) * (py - p0[1]) - (p2[1] - p0[1]) * (px - p0[0]);
    if (subSweep > 0) {
      if (side < 0) return alpha + 2 * Math.PI;
      if (side === 0 && dot < 0) return Math.PI;
    } else {
      if (side > 0) return alpha - 2 * Math.PI;
      if (side === 0 && dot < 0) return -Math.PI;
    }
  }
  return alpha;
}

function arcWindingContribution(px, py, p0, p1, p2) {
  const spec = circularArcSpec(p0, p1, p2);
  if (spec.kind === 'linear') {
    const a1 = Math.atan2(
      (p0[0] - px) * (p1[1] - py) - (p0[1] - py) * (p1[0] - px),
      (p0[0] - px) * (p1[0] - px) + (p0[1] - py) * (p1[1] - py),
    );
    const a2 = Math.atan2(
      (p1[0] - px) * (p2[1] - py) - (p1[1] - py) * (p2[0] - px),
      (p1[0] - px) * (p2[0] - px) + (p1[1] - py) * (p2[1] - py),
    );
    return a1 + a2;
  }
  if (spec.kind === 'full-circle') {
    const dx = px - spec.cx;
    const dy = py - spec.cy;
    return dx * dx + dy * dy < spec.radius * spec.radius ? 2 * Math.PI : 0;
  }
  if (Math.abs(spec.sweep) < Math.PI - 1e-9) {
    return minorArcWindingContribution(px, py, p0, p2, spec, spec.sweep);
  }
  const midAngle = spec.startAngle + 0.5 * spec.sweep;
  const mid = [spec.cx + spec.radius * Math.cos(midAngle), spec.cy + spec.radius * Math.sin(midAngle)];
  return minorArcWindingContribution(px, py, p0, mid, spec, 0.5 * spec.sweep) +
    minorArcWindingContribution(px, py, mid, p2, spec, 0.5 * spec.sweep);
}

function curveRingSignedArea(g) {
  if (g.empty) return 0;
  if (g.type === 'LINESTRING' || g.type === 'LINEARRING') return signedRingArea(g.coords);
  if (g.type === 'CIRCULARSTRING') {
    let sum = 0;
    for (let i = 0; i + 2 < g.coords.length; i += 2) {
      sum += circularArcSignedAreaContribution(g.coords[i], g.coords[i + 1], g.coords[i + 2]);
    }
    return sum;
  }
  if (g.type === 'COMPOUNDCURVE') {
    let sum = 0;
    for (const part of g.geometries ?? []) sum += curveRingSignedArea(part);
    return sum;
  }
  return 0;
}

function curveLengthExact(g) {
  if (g.empty) return 0;
  if (g.type === 'LINESTRING' || g.type === 'LINEARRING') return seqLength(g.coords);
  if (g.type === 'CIRCULARSTRING') {
    let total = 0;
    for (let i = 0; i + 2 < g.coords.length; i += 2) {
      total += circularArcLength(g.coords[i], g.coords[i + 1], g.coords[i + 2]);
    }
    return total;
  }
  if (g.type === 'COMPOUNDCURVE') {
    let total = 0;
    for (const part of g.geometries ?? []) total += curveLengthExact(part);
    return total;
  }
  return 0;
}

function pointInCurveRingExact(px, py, g) {
  let totalAngle = 0;
  function visitRingPart(part) {
    if (part.empty) return;
    if (part.type === 'LINESTRING' || part.type === 'LINEARRING') {
      const seq = part.coords;
      for (let i = 0; i + 1 < seq.length; i += 1) {
        const ax = seq[i][0] - px;
        const ay = seq[i][1] - py;
        const bx = seq[i + 1][0] - px;
        const by = seq[i + 1][1] - py;
        totalAngle += Math.atan2(ax * by - ay * bx, ax * bx + ay * by);
      }
    } else if (part.type === 'CIRCULARSTRING') {
      for (let i = 0; i + 2 < part.coords.length; i += 2) {
        totalAngle += arcWindingContribution(px, py, part.coords[i], part.coords[i + 1], part.coords[i + 2]);
      }
    } else if (part.type === 'COMPOUNDCURVE') {
      for (const child of part.geometries ?? []) visitRingPart(child);
    }
  }
  visitRingPart(g);
  return Math.abs(Math.round(totalAngle / (2 * Math.PI))) > 0;
}

function sampleCircularArc(p0, p1, p2, steps = ARC_DISCRETIZATION_STEPS) {
  const spec = circularArcSpec(p0, p1, p2);
  if (spec.kind === 'linear') return [p0, p1, p2];
  const out = [];
  const totalSweep = spec.kind === 'full-circle' ? 2 * Math.PI : spec.sweep;
  const count = spec.kind === 'full-circle' ? steps * 2 : steps;
  for (let i = 0; i <= count; i += 1) {
    if (i === 0) { out.push(p0); continue; }
    if (i === count) { out.push(p2); continue; }
    const ang = spec.startAngle + (totalSweep * i) / count;
    const x = spec.cx + spec.radius * Math.cos(ang);
    const y = spec.cy + spec.radius * Math.sin(ang);
    const coord = [x, y];
    for (let k = 2; k < p0.length; k += 1) {
      const f = i / count;
      coord.push(p0[k] + (p2[k] - p0[k]) * f);
    }
    out.push(coord);
  }
  return out;
}

function linearizeCircularString(coords) {
  if (!coords || coords.length < 3) return coords ?? [];
  const out = [];
  for (let i = 0; i + 2 < coords.length; i += 2) {
    const pts = sampleCircularArc(coords[i], coords[i + 1], coords[i + 2]);
    for (let j = i === 0 ? 0 : 1; j < pts.length; j += 1) out.push(pts[j]);
  }
  return out;
}

function linearizeCurveRing(g) {
  if (g.empty) return [];
  if (g.type === 'LINESTRING' || g.type === 'LINEARRING') return g.coords;
  if (g.type === 'CIRCULARSTRING') return linearizeCircularString(g.coords);
  if (g.type === 'COMPOUNDCURVE') {
    const pts = [];
    for (const part of g.geometries ?? []) {
      const sub = linearizeCurveRing(part);
      for (let i = pts.length === 0 ? 0 : 1; i < sub.length; i += 1) pts.push(sub[i]);
    }
    return pts;
  }
  return [];
}

function signedRingArea(ring) {
  let sum = 0;
  for (let i = 0; i + 1 < ring.length; i += 1) {
    sum += (ring[i][0] * ring[i + 1][1]) - (ring[i + 1][0] * ring[i][1]);
  }
  return 0.5 * sum;
}

function seqLength(seq) {
  let total = 0;
  for (let i = 0; i + 1 < seq.length; i += 1) {
    total += Math.hypot(seq[i + 1][0] - seq[i][0], seq[i + 1][1] - seq[i][1]);
  }
  return total;
}

function updateBbox(bbox, coord) {
  const x = coord[0];
  const y = coord[1];
  if (x < bbox[0]) bbox[0] = x;
  if (y < bbox[1]) bbox[1] = y;
  if (x > bbox[2]) bbox[2] = x;
  if (y > bbox[3]) bbox[3] = y;
}

function isCurvedType(type) {
  return type === 'CIRCULARSTRING' || type === 'COMPOUNDCURVE' || type === 'CURVEPOLYGON' ||
    type === 'MULTICURVE' || type === 'MULTISURFACE';
}

function topoDimension(geom) {
  if (geom.empty) {
    if (geom.type === 'POINT' || geom.type === 'MULTIPOINT') return 0;
    if (geom.type === 'LINESTRING' || geom.type === 'LINEARRING' || geom.type === 'MULTILINESTRING' ||
        geom.type === 'CIRCULARSTRING' || geom.type === 'COMPOUNDCURVE' || geom.type === 'MULTICURVE') return 1;
    if (geom.type === 'POLYGON' || geom.type === 'MULTIPOLYGON' ||
        geom.type === 'CURVEPOLYGON' || geom.type === 'MULTISURFACE') return 2;
    return -1;
  }
  if (geom.type === 'POINT' || geom.type === 'MULTIPOINT') return 0;
  if (geom.type === 'LINESTRING' || geom.type === 'LINEARRING' || geom.type === 'MULTILINESTRING' ||
      geom.type === 'CIRCULARSTRING' || geom.type === 'COMPOUNDCURVE' || geom.type === 'MULTICURVE') return 1;
  if (geom.type === 'POLYGON' || geom.type === 'MULTIPOLYGON' ||
      geom.type === 'CURVEPOLYGON' || geom.type === 'MULTISURFACE') return 2;
  let maxDim = -1;
  for (const child of geom.geometries ?? []) {
    maxDim = Math.max(maxDim, topoDimension(child));
  }
  return maxDim;
}

export function geometryStats(geom) {
  const bbox = [Infinity, Infinity, -Infinity, -Infinity];
  let area = 0;
  let length = 0;
  let coordCount = 0;
  let coordDim = geom.dimMod === 'ZM' ? 4 : geom.dimMod === 'Z' || geom.dimMod === 'M' ? 3 : 2;
  let hasCurved = false;
  let finite = true;
  let ringsClosed = true;
  let invalidHoleArea = false;

  function checkCoord(c) {
    coordCount += 1;
    if (c.length > coordDim) coordDim = c.length;
    for (const v of c) {
      if (!Number.isFinite(v)) finite = false;
    }
    if (Number.isFinite(c[0]) && Number.isFinite(c[1])) updateBbox(bbox, c);
  }

  function visitCurveCoordsAndBbox(g) {
    if (g.empty) return;
    if (g.type === 'LINESTRING' || g.type === 'LINEARRING') {
      for (const c of g.coords) checkCoord(c);
    } else if (g.type === 'CIRCULARSTRING') {
      for (const c of g.coords) checkCoord(c);
      for (let i = 0; i + 2 < g.coords.length; i += 2) {
        if (Number.isFinite(g.coords[i][0]) && Number.isFinite(g.coords[i + 1][0]) && Number.isFinite(g.coords[i + 2][0])) {
          updateBboxWithArc(bbox, g.coords[i], g.coords[i + 1], g.coords[i + 2]);
        }
      }
    } else if (g.type === 'COMPOUNDCURVE') {
      for (const child of g.geometries ?? []) visitCurveCoordsAndBbox(child);
    }
  }

  function visit(g) {
    if (isCurvedType(g.type)) hasCurved = true;
    if (g.empty) return;
    if (g.type === 'POINT') {
      checkCoord(g.coords);
    } else if (g.type === 'LINESTRING' || g.type === 'LINEARRING') {
      for (const c of g.coords) checkCoord(c);
      length += seqLength(g.coords);
      if (g.type === 'LINEARRING' && g.coords.length >= 2) {
        const a = g.coords[0];
        const b = g.coords[g.coords.length - 1];
        if (a[0] !== b[0] || a[1] !== b[1]) ringsClosed = false;
      }
    } else if (g.type === 'CIRCULARSTRING') {
      visitCurveCoordsAndBbox(g);
      length += curveLengthExact(g);
    } else if (g.type === 'COMPOUNDCURVE') {
      visitCurveCoordsAndBbox(g);
      length += curveLengthExact(g);
    } else if (g.type === 'CURVEPOLYGON') {
      const rings = g.geometries ?? [];
      let shellArea = 0;
      let holesArea = 0;
      for (let r = 0; r < rings.length; r += 1) {
        if (rings[r].empty) continue;
        visitCurveCoordsAndBbox(rings[r]);
        length += curveLengthExact(rings[r]);
        const a = Math.abs(curveRingSignedArea(rings[r]));
        if (r === 0) shellArea = a;
        else holesArea += a;
      }
      if (holesArea > shellArea + 1e-9) invalidHoleArea = true;
      area += shellArea - holesArea;
    } else if (g.type === 'POLYGON') {
      let shellArea = 0;
      let holesArea = 0;
      for (let r = 0; r < g.rings.length; r += 1) {
        const ring = g.rings[r];
        if (ring.length === 0) continue;
        for (const c of ring) checkCoord(c);
        length += seqLength(ring);
        if (ring.length < 4 || ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1]) {
          ringsClosed = false;
        }
        const a = Math.abs(signedRingArea(ring));
        if (r === 0) shellArea = a;
        else holesArea += a;
      }
      if (holesArea > shellArea + 1e-9) invalidHoleArea = true;
      area += shellArea - holesArea;
    } else if (g.geometries) {
      for (const child of g.geometries) visit(child);
    }
  }

  visit(geom);
  return {
    type: geom.type,
    dimMod: geom.dimMod ?? '',
    topoDim: topoDimension(geom),
    coordDim,
    empty: geom.empty || (coordCount === 0 && !(geom.type === 'MULTIPOINT' && (geom.geometries?.length ?? 0) > 0)),
    area: Math.max(0, area),
    length,
    coordCount,
    hasCurved,
    finite,
    ringsClosed,
    invalidHoleArea,
    bbox: Number.isFinite(bbox[0]) ? bbox : null,
  };
}

function compareScalarLex(a, b) {
  const aNan = Number.isNaN(a);
  const bNan = Number.isNaN(b);
  if (aNan && bNan) return 0;
  if (aNan) return 1;
  if (bNan) return -1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareCoordsLex(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const cmp = compareScalarLex(a[i], b[i]);
    if (cmp !== 0) return cmp;
  }
  return a.length - b.length;
}

function compareSeqLex(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const cmp = compareCoordsLex(a[i], b[i]);
    if (cmp !== 0) return cmp;
  }
  return a.length - b.length;
}

function canonicalizeRing(ring, wantClockwise) {
  if (ring.length <= 2) return ring.map(c => [...c]);
  const closed = ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];
  const pts = closed ? ring.slice(0, -1).map(c => [...c]) : ring.map(c => [...c]);
  const area = signedRingArea(ring);
  const isClockwise = area < 0;
  if (wantClockwise !== null && area !== 0 && isClockwise !== wantClockwise) {
    pts.reverse();
  }
  let minIdx = 0;
  for (let i = 1; i < pts.length; i += 1) {
    if (compareCoordsLex(pts[i], pts[minIdx]) < 0) minIdx = i;
  }
  const rotated = [...pts.slice(minIdx), ...pts.slice(0, minIdx)];
  if (closed) rotated.push([...rotated[0]]);
  return rotated;
}

function canonicalizeLine(seq) {
  if (seq.length <= 1) return seq.map(c => [...c]);
  const fwd = seq.map(c => [...c]);
  const rev = [...fwd].reverse();
  return compareSeqLex(fwd, rev) <= 0 ? fwd : rev;
}

function cloneGeomWithoutMutating(g) {
  return JSON.parse(JSON.stringify(g));
}

function reverseCurveComponent(g) {
  if (g.empty) return cloneGeomWithoutMutating(g);
  if (g.type === 'LINESTRING' || g.type === 'LINEARRING' || g.type === 'CIRCULARSTRING') {
    return { ...g, coords: [...g.coords].reverse().map(c => [...c]) };
  }
  if (g.type === 'COMPOUNDCURVE') {
    return { ...g, geometries: [...g.geometries].reverse().map(reverseCurveComponent) };
  }
  return cloneGeomWithoutMutating(g);
}

function geomSortKey(g) {
  return JSON.stringify(g);
}

export function canonicalizeGeometry(geom) {
  const dimMod = geom.dimMod ?? '';
  if (geom.empty) return { type: geom.type, dimMod, empty: true };
  if (geom.type === 'POINT') {
    return { type: 'POINT', dimMod, empty: false, coords: [...geom.coords] };
  }
  if (geom.type === 'LINESTRING' || geom.type === 'CIRCULARSTRING') {
    return { type: geom.type, dimMod, empty: false, coords: canonicalizeLine(geom.coords) };
  }
  if (geom.type === 'LINEARRING') {
    return { type: 'LINEARRING', dimMod, empty: false, coords: canonicalizeRing(geom.coords, true) };
  }
  if (geom.type === 'POLYGON') {
    const exterior = canonicalizeRing(geom.rings[0], true);
    const holes = geom.rings.slice(1).map(r => (r.length ? canonicalizeRing(r, false) : []));
    holes.sort(compareSeqLex);
    return { type: 'POLYGON', dimMod, empty: false, rings: [exterior, ...holes] };
  }
  if (geom.type === 'COMPOUNDCURVE') {
    const fwd = { type: 'COMPOUNDCURVE', dimMod, empty: false, geometries: geom.geometries.map(cloneGeomWithoutMutating) };
    const rev = reverseCurveComponent(fwd);
    return geomSortKey(fwd).localeCompare(geomSortKey(rev)) <= 0 ? fwd : rev;
  }
  if (geom.type === 'CURVEPOLYGON') {
    const rings = geom.geometries.map(cloneGeomWithoutMutating);
    const shell = rings[0];
    const holes = rings.slice(1).sort((a, b) => geomSortKey(a).localeCompare(geomSortKey(b)));
    return { type: 'CURVEPOLYGON', dimMod, empty: false, geometries: [shell, ...holes] };
  }
  if (geom.geometries) {
    const children = geom.geometries.map(canonicalizeGeometry);
    children.sort((a, b) => geomSortKey(a).localeCompare(geomSortKey(b)));
    return { type: geom.type, dimMod, empty: false, geometries: children };
  }
  return geom;
}

function coordsEqual(a, b, tol) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (Number.isNaN(a[i]) && Number.isNaN(b[i])) continue;
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) {
      if (a[i] !== b[i]) return false;
      continue;
    }
    if (Math.abs(a[i] - b[i]) > tol) return false;
  }
  return true;
}

function seqsEqual(a, b, tol) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!coordsEqual(a[i], b[i], tol)) return false;
  }
  return true;
}

function structuralGeomEqual(a, b, tol) {
  if (a.type !== b.type) return false;
  if ((a.dimMod ?? '') !== (b.dimMod ?? '')) return false;
  if (Boolean(a.empty) !== Boolean(b.empty)) return false;
  if (a.empty) return true;
  if (a.type === 'POINT') return coordsEqual(a.coords, b.coords, tol);
  if (a.type === 'LINESTRING' || a.type === 'LINEARRING' || a.type === 'CIRCULARSTRING') {
    return seqsEqual(a.coords, b.coords, tol);
  }
  if (a.type === 'POLYGON') {
    if (a.rings.length !== b.rings.length) return false;
    for (let i = 0; i < a.rings.length; i += 1) {
      if (!seqsEqual(a.rings[i], b.rings[i], tol)) return false;
    }
    return true;
  }
  if (a.geometries && b.geometries) {
    if (a.geometries.length !== b.geometries.length) return false;
    for (let i = 0; i < a.geometries.length; i += 1) {
      if (!structuralGeomEqual(a.geometries[i], b.geometries[i], tol)) return false;
    }
    return true;
  }
  return false;
}

function extractAllCoords(geom) {
  const coords = [];
  function visit(g) {
    if (g.empty) return;
    if (g.type === 'POINT') coords.push(g.coords);
    else if (g.type === 'LINESTRING' || g.type === 'LINEARRING' || g.type === 'CIRCULARSTRING') {
      for (const c of g.coords) coords.push(c);
    } else if (g.type === 'POLYGON') {
      for (const ring of g.rings) for (const c of ring) coords.push(c);
    } else if (g.geometries) {
      for (const child of g.geometries) visit(child);
    }
  }
  visit(geom);
  return coords;
}

function extractBoundarySegments(geom) {
  const segments = [];
  function addSeq(seq) {
    for (let i = 0; i + 1 < seq.length; i += 1) {
      segments.push([seq[i][0], seq[i][1], seq[i + 1][0], seq[i + 1][1]]);
    }
  }
  function visit(g) {
    if (g.empty) return;
    if (g.type === 'LINESTRING' || g.type === 'LINEARRING') {
      addSeq(g.coords);
    } else if (g.type === 'CIRCULARSTRING') {
      addSeq(linearizeCircularString(g.coords));
    } else if (g.type === 'COMPOUNDCURVE') {
      addSeq(linearizeCurveRing(g));
    } else if (g.type === 'CURVEPOLYGON') {
      for (const ring of g.geometries ?? []) addSeq(linearizeCurveRing(ring));
    } else if (g.type === 'POLYGON') {
      for (const ring of g.rings) addSeq(ring);
    } else if (g.type === 'POINT') {
      segments.push([g.coords[0], g.coords[1], g.coords[0], g.coords[1]]);
    } else if (g.geometries) {
      for (const child of g.geometries) visit(child);
    }
  }
  visit(geom);
  return segments;
}

function pointToSegmentDistSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  const ex = px - projX;
  const ey = py - projY;
  return ex * ex + ey * ey;
}

function pointToAabbDistSq(px, py, minX, minY, maxX, maxY) {
  let dx = 0;
  if (px < minX) dx = minX - px;
  else if (px > maxX) dx = px - maxX;
  let dy = 0;
  if (py < minY) dy = minY - py;
  else if (py > maxY) dy = py - maxY;
  return dx * dx + dy * dy;
}

function buildSegmentBvh(segs) {
  if (segs.length < 32) return null;
  const items = Array.from({ length: segs.length });
  for (let i = 0; i < segs.length; i += 1) {
    const [ax, ay, bx, by] = segs[i];
    items[i] = {
      index: i,
      minX: ax < bx ? ax : bx,
      minY: ay < by ? ay : by,
      maxX: ax > bx ? ax : bx,
      maxY: ay > by ? ay : by,
      cx: 0.5 * (ax + bx),
      cy: 0.5 * (ay + by),
    };
  }
  function build(slice) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let cMinX = Infinity;
    let cMinY = Infinity;
    let cMaxX = -Infinity;
    let cMaxY = -Infinity;
    for (let i = 0; i < slice.length; i += 1) {
      const it = slice[i];
      if (it.minX < minX) minX = it.minX;
      if (it.minY < minY) minY = it.minY;
      if (it.maxX > maxX) maxX = it.maxX;
      if (it.maxY > maxY) maxY = it.maxY;
      if (it.cx < cMinX) cMinX = it.cx;
      if (it.cy < cMinY) cMinY = it.cy;
      if (it.cx > cMaxX) cMaxX = it.cx;
      if (it.cy > cMaxY) cMaxY = it.cy;
    }
    if (slice.length <= 8) {
      return { minX, minY, maxX, maxY, indices: slice.map(it => it.index), left: null, right: null };
    }
    const splitX = (cMaxX - cMinX) >= (cMaxY - cMinY);
    slice.sort((a, b) => (splitX ? a.cx - b.cx : a.cy - b.cy));
    const mid = slice.length >> 1;
    return {
      minX, minY, maxX, maxY,
      indices: null,
      left: build(slice.slice(0, mid)),
      right: build(slice.slice(mid)),
    };
  }
  return build(items);
}

function nearestSegDistSq(px, py, segs, bvh, pruneSq) {
  if (!bvh) {
    let minSq = Infinity;
    for (let j = 0; j < segs.length; j += 1) {
      const [cx, cy, dx, dy] = segs[j];
      const dSq = pointToSegmentDistSq(px, py, cx, cy, dx, dy);
      if (dSq < minSq) {
        minSq = dSq;
        if (minSq <= pruneSq) return minSq;
      }
    }
    return minSq;
  }
  let minSq = Infinity;
  const stack = [bvh];
  while (stack.length > 0) {
    const node = stack.pop();
    if (pointToAabbDistSq(px, py, node.minX, node.minY, node.maxX, node.maxY) >= minSq) continue;
    if (node.indices) {
      for (let k = 0; k < node.indices.length; k += 1) {
        const [cx, cy, dx, dy] = segs[node.indices[k]];
        const dSq = pointToSegmentDistSq(px, py, cx, cy, dx, dy);
        if (dSq < minSq) {
          minSq = dSq;
          if (minSq <= pruneSq) return minSq;
        }
      }
    } else {
      const dLeft = pointToAabbDistSq(px, py, node.left.minX, node.left.minY, node.left.maxX, node.left.maxY);
      const dRight = pointToAabbDistSq(px, py, node.right.minX, node.right.minY, node.right.maxX, node.right.maxY);
      if (dLeft <= dRight) {
        if (dRight < minSq) stack.push(node.right);
        if (dLeft < minSq) stack.push(node.left);
      } else {
        if (dLeft < minSq) stack.push(node.left);
        if (dRight < minSq) stack.push(node.right);
      }
    }
  }
  return minSq;
}

function orientedDensifiedHausdorff(srcSegs, dstSegs, densifyFraction) {
  if (srcSegs.length === 0 && dstSegs.length === 0) return 0;
  if (srcSegs.length === 0 || dstSegs.length === 0) return Infinity;
  const bvh = buildSegmentBvh(dstSegs);
  const baseSteps = Math.max(8, Math.round(1 / densifyFraction));
  let maxMinSq = 0;
  for (let i = 0; i < srcSegs.length; i += 1) {
    const [ax, ay, bx, by] = srcSegs[i];
    for (let s = 0; s <= baseSteps; s += 1) {
      const f = s / baseSteps;
      const px = ax + (bx - ax) * f;
      const py = ay + (by - ay) * f;
      const minSq = nearestSegDistSq(px, py, dstSegs, bvh, maxMinSq);
      if (minSq > maxMinSq) maxMinSq = minSq;
    }
  }
  return Math.sqrt(maxMinSq);
}

function pointInRing(px, py, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = ((yi > py) !== (yj > py)) &&
      (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInPolygonRings(px, py, rings) {
  if (!rings.length || !rings[0].length) return false;
  if (!pointInRing(px, py, rings[0])) return false;
  for (let r = 1; r < rings.length; r += 1) {
    if (rings[r].length && pointInRing(px, py, rings[r])) return false;
  }
  return true;
}

function pointInCurvePolygonExact(px, py, rings) {
  if (!rings.length || rings[0].empty) return false;
  if (!pointInCurveRingExact(px, py, rings[0])) return false;
  for (let r = 1; r < rings.length; r += 1) {
    if (!rings[r].empty && pointInCurveRingExact(px, py, rings[r])) return false;
  }
  return true;
}

function pointInGeometry(px, py, geom) {
  if (geom.empty) return false;
  if (geom.type === 'POLYGON') return pointInPolygonRings(px, py, geom.rings);
  if (geom.type === 'CURVEPOLYGON') {
    return pointInCurvePolygonExact(px, py, geom.geometries ?? []);
  }
  if (geom.geometries) return geom.geometries.some(child => pointInGeometry(px, py, child));
  return false;
}

function pointToCurveBoundaryDistSq(px, py, g) {
  if (g.empty) return Infinity;
  let minSq = Infinity;
  function visit(node) {
    if (node.empty) return;
    if (node.type === 'POINT') {
      const dx = px - node.coords[0];
      const dy = py - node.coords[1];
      const d = dx * dx + dy * dy;
      if (d < minSq) minSq = d;
    } else if (node.type === 'LINESTRING' || node.type === 'LINEARRING') {
      for (let i = 0; i + 1 < node.coords.length; i += 1) {
        const d = pointToSegmentDistSq(
          px, py,
          node.coords[i][0], node.coords[i][1],
          node.coords[i + 1][0], node.coords[i + 1][1],
        );
        if (d < minSq) minSq = d;
      }
    } else if (node.type === 'CIRCULARSTRING') {
      for (let i = 0; i + 2 < node.coords.length; i += 2) {
        const d = pointToArcDistSq(px, py, node.coords[i], node.coords[i + 1], node.coords[i + 2]);
        if (d < minSq) minSq = d;
      }
    } else if (node.type === 'POLYGON') {
      for (const ring of node.rings) {
        for (let i = 0; i + 1 < ring.length; i += 1) {
          const d = pointToSegmentDistSq(px, py, ring[i][0], ring[i][1], ring[i + 1][0], ring[i + 1][1]);
          if (d < minSq) minSq = d;
        }
      }
    } else if (node.geometries) {
      for (const child of node.geometries) visit(child);
    }
  }
  visit(g);
  return minSq;
}

function pointToGeometryDist(px, py, geom) {
  if (geom.empty) return Infinity;
  if (pointInGeometry(px, py, geom)) return 0;
  return pointToBoundaryDist(px, py, geom);
}

function pointToBoundaryDist(px, py, geom) {
  if (geometryStats(geom).hasCurved) {
    return Math.sqrt(pointToCurveBoundaryDistSq(px, py, geom));
  }
  const segs = extractBoundarySegments(geom);
  if (segs.length === 0) return Infinity;
  return Math.sqrt(nearestSegDistSq(px, py, segs, buildSegmentBvh(segs), 0));
}

function sizeBasedSnapTolerance(stats) {
  if (!stats.bbox) return 1e-10;
  const maxDim = Math.max(
    Math.abs(stats.bbox[2] - stats.bbox[0]),
    Math.abs(stats.bbox[3] - stats.bbox[1]),
    Math.abs(stats.bbox[0]),
    Math.abs(stats.bbox[1]),
    Math.abs(stats.bbox[2]),
    Math.abs(stats.bbox[3]),
  );
  return Math.max(maxDim * 1e-10, 1e-10);
}

function bboxEqual(a, b, tol) {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  for (let i = 0; i < 4; i += 1) {
    if (Math.abs(a[i] - b[i]) > tol) return false;
  }
  return true;
}

function cross2D(o, a, b) {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function convexHull2D(coords) {
  const pts = coords
    .filter(c => c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]))
    .map(c => [c[0], c[1]])
    .sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const uniq = [];
  for (const p of pts) {
    const prev = uniq[uniq.length - 1];
    if (!prev || prev[0] !== p[0] || prev[1] !== p[1]) uniq.push(p);
  }
  if (uniq.length < 3) return uniq;
  const lower = [];
  for (const p of uniq) {
    while (lower.length >= 2 && cross2D(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper = [];
  for (let i = uniq.length - 1; i >= 0; i -= 1) {
    const p = uniq[i];
    while (upper.length >= 2 && cross2D(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  const hull = [...lower, ...upper];
  if (hull.length >= 3) hull.push(hull[0]);
  return hull;
}

function segmentsIntersect2D(ax, ay, bx, by, cx, cy, dx, dy) {
  const orient = (px, py, qx, qy, rx, ry) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const onSeg = (px, py, qx, qy, rx, ry) =>
    rx >= Math.min(px, qx) - 1e-12 && rx <= Math.max(px, qx) + 1e-12 &&
    ry >= Math.min(py, qy) - 1e-12 && ry <= Math.max(py, qy) + 1e-12;
  const o1 = orient(ax, ay, bx, by, cx, cy);
  const o2 = orient(ax, ay, bx, by, dx, dy);
  const o3 = orient(cx, cy, dx, dy, ax, ay);
  const o4 = orient(cx, cy, dx, dy, bx, by);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) {
    return true;
  }
  if (Math.abs(o1) <= 1e-12 && onSeg(ax, ay, bx, by, cx, cy)) return true;
  if (Math.abs(o2) <= 1e-12 && onSeg(ax, ay, bx, by, dx, dy)) return true;
  if (Math.abs(o3) <= 1e-12 && onSeg(cx, cy, dx, dy, ax, ay)) return true;
  if (Math.abs(o4) <= 1e-12 && onSeg(cx, cy, dx, dy, bx, by)) return true;
  return false;
}

function geomDistance2D(gA, gB) {
  if (gA.empty || gB.empty) return Infinity;
  const aCoords = extractAllCoords(gA);
  const bCoords = extractAllCoords(gB);
  for (const c of aCoords) {
    if (pointInGeometry(c[0], c[1], gB)) return 0;
  }
  for (const c of bCoords) {
    if (pointInGeometry(c[0], c[1], gA)) return 0;
  }
  const aSegs = extractBoundarySegments(gA);
  const bSegs = extractBoundarySegments(gB);
  if (aSegs.length === 0 || bSegs.length === 0) return Infinity;
  let minSq = Infinity;
  for (const [ax, ay, bx, by] of aSegs) {
    for (const [cx, cy, dx, dy] of bSegs) {
      if (segmentsIntersect2D(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
      const d1 = pointToSegmentDistSq(ax, ay, cx, cy, dx, dy);
      const d2 = pointToSegmentDistSq(bx, by, cx, cy, dx, dy);
      const d3 = pointToSegmentDistSq(cx, cy, ax, ay, bx, by);
      const d4 = pointToSegmentDistSq(dx, dy, ax, ay, bx, by);
      const d = Math.min(d1, d2, d3, d4);
      if (d < minSq) minSq = d;
    }
  }
  return Math.sqrt(minSq);
}

function collectComponentsByDim(geom) {
  const byDim = [[], [], []];
  function visit(g) {
    if (g.empty) return;
    if (g.type === 'GEOMETRYCOLLECTION') {
      for (const child of g.geometries ?? []) visit(child);
      return;
    }
    const d = topoDimension(g);
    if (d >= 0 && d <= 2) byDim[d].push(g);
  }
  visit(geom);
  return byDim;
}

function extractFullDimSegments(geom) {
  const segs = [];
  function addSeq(seq) {
    for (let i = 0; i + 1 < seq.length; i += 1) {
      segs.push([seq[i], seq[i + 1]]);
    }
  }
  function visit(g) {
    if (g.empty) return;
    if (g.type === 'POINT') segs.push([g.coords, g.coords]);
    else if (g.type === 'LINESTRING' || g.type === 'LINEARRING') addSeq(g.coords);
    else if (g.type === 'CIRCULARSTRING') addSeq(linearizeCircularString(g.coords));
    else if (g.type === 'COMPOUNDCURVE') addSeq(linearizeCurveRing(g));
    else if (g.type === 'CURVEPOLYGON') {
      for (const ring of g.geometries ?? []) addSeq(linearizeCurveRing(ring));
    } else if (g.type === 'POLYGON') {
      for (const ring of g.rings) addSeq(ring);
    } else if (g.geometries) {
      for (const child of g.geometries) visit(child);
    }
  }
  visit(geom);
  return segs;
}

function ordinatesMatch(a, b, ordTol) {
  if (a.length !== b.length) return false;
  for (let k = 2; k < a.length; k += 1) {
    if (Number.isNaN(a[k]) && Number.isNaN(b[k])) continue;
    if (Number.isNaN(a[k]) || Number.isNaN(b[k]) || Math.abs(a[k] - b[k]) > ordTol) {
      return false;
    }
  }
  return true;
}

function verifyHigherDimsOneWay(srcCoords, dstCoords, dstSegs, dstBvh, dstSegs2d, tol, requireAllHigherDim) {
  const ordTol = Math.max(tol, 1e-5);
  const tolSq = tol * tol;
  for (const sc of srcCoords) {
    if (sc.length < 3) {
      if (requireAllHigherDim) return 'Candidate dropped Z/M ordinates';
      continue;
    }
    let matchedVertex = false;
    let foundNearVertex = false;
    let sampleMismatch = null;
    for (let i = 0; i < dstCoords.length; i += 1) {
      const dc = dstCoords[i];
      const dx = sc[0] - dc[0];
      const dy = sc[1] - dc[1];
      if (dx * dx + dy * dy <= tolSq) {
        foundNearVertex = true;
        if (ordinatesMatch(sc, dc, ordTol)) {
          matchedVertex = true;
          break;
        }
        if (!sampleMismatch) sampleMismatch = dc;
      }
    }
    if (matchedVertex) continue;
    if (foundNearVertex) {
      return `Z/M ordinate mismatch at (${sc[0]}, ${sc[1]}): ${JSON.stringify(sc.slice(2))} vs ${JSON.stringify(sampleMismatch.slice(2))}`;
    }
    if (dstSegs.length === 0) continue;
    let matchedSegment = false;
    let nearSegmentMismatch = null;
    const minSq = nearestSegDistSq(sc[0], sc[1], dstSegs2d, dstBvh, 0);
    if (minSq <= tolSq) {
      for (let i = 0; i < dstSegs.length; i += 1) {
        const [a, b] = dstSegs[i];
        if (a.length !== sc.length || b.length !== sc.length) continue;
        const dSq = pointToSegmentDistSq(sc[0], sc[1], a[0], a[1], b[0], b[1]);
        if (dSq > tolSq) continue;
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const lenSq = dx * dx + dy * dy;
        const t = lenSq === 0 ? 0 : Math.min(1, Math.max(0, ((sc[0] - a[0]) * dx + (sc[1] - a[1]) * dy) / lenSq));
        const interp = [sc[0], sc[1]];
        let allFinite = true;
        for (let k = 2; k < a.length; k += 1) {
          if (Number.isNaN(a[k]) || Number.isNaN(b[k])) {
            allFinite = false;
            interp.push(Number.NaN);
          } else {
            interp.push(a[k] + (b[k] - a[k]) * t);
          }
        }
        if (!allFinite) {
          matchedSegment = true;
          break;
        }
        if (ordinatesMatch(sc, interp, Math.max(ordTol, 1e-4))) {
          matchedSegment = true;
          break;
        }
        if (!nearSegmentMismatch) nearSegmentMismatch = interp;
      }
      if (!matchedSegment && nearSegmentMismatch) {
        return `Interpolated Z/M ordinate mismatch at (${sc[0]}, ${sc[1]}): ${JSON.stringify(sc.slice(2))} vs ${JSON.stringify(nearSegmentMismatch.slice(2))}`;
      }
    }
  }
  return null;
}

function verifyHigherDimsMatch(actualGeom, expectedGeom, tol) {
  const aCoords = extractAllCoords(actualGeom);
  const eCoords = extractAllCoords(expectedGeom);
  const allExpectedHigherDim = eCoords.length > 0 && eCoords.every(c => c.length >= 3);
  const eSegs = extractFullDimSegments(expectedGeom);
  const eSegs2d = eSegs.map(([a, b]) => [a[0], a[1], b[0], b[1]]);
  const eBvh = buildSegmentBvh(eSegs2d);
  const fwd = verifyHigherDimsOneWay(aCoords, eCoords, eSegs, eBvh, eSegs2d, tol, allExpectedHigherDim);
  if (fwd) return fwd;
  const aSegs = extractFullDimSegments(actualGeom);
  const aSegs2d = aSegs.map(([a, b]) => [a[0], a[1], b[0], b[1]]);
  const aBvh = buildSegmentBvh(aSegs2d);
  return verifyHigherDimsOneWay(eCoords, aCoords, aSegs, aBvh, aSegs2d, tol, allExpectedHigherDim);
}

function compareCircularArcGeoms(actual, expected, tol) {
  if (actual.type !== expected.type || (actual.dimMod ?? '') !== (expected.dimMod ?? '')) {
    return { ok: false, reason: `Curved type mismatch: ${actual.type} vs ${expected.type}` };
  }
  if (actual.empty !== expected.empty) return { ok: false, reason: 'Curved emptiness mismatch' };
  if (actual.empty) return { ok: true };
  if (actual.type === 'CIRCULARSTRING') {
    const aPts = actual.coords;
    const ePts = expected.coords;
    if (aPts.length < 3 || ePts.length < 3) {
      return seqsEqual(aPts, ePts, tol) ? { ok: true } : { ok: false, reason: 'CircularString coord mismatch' };
    }
    if (!coordsEqual(aPts[0], ePts[0], tol) || !coordsEqual(aPts[aPts.length - 1], ePts[ePts.length - 1], tol)) {
      return { ok: false, reason: 'CircularString endpoints differ' };
    }
    const aSegs = extractBoundarySegments(actual);
    const eSegs = extractBoundarySegments(expected);
    const h = Math.max(
      orientedDensifiedHausdorff(aSegs, eSegs, 0.5),
      orientedDensifiedHausdorff(eSegs, aSegs, 0.5),
    );
    return h <= Math.max(tol, 1e-2)
      ? { ok: true }
      : { ok: false, reason: `CircularString arc Hausdorff ${h} > ${Math.max(tol, 1e-2)}` };
  }
  if (actual.geometries && expected.geometries) {
    if (actual.geometries.length !== expected.geometries.length) {
      return { ok: false, reason: `Curved component count mismatch: ${actual.geometries.length} vs ${expected.geometries.length}` };
    }
    for (let i = 0; i < actual.geometries.length; i += 1) {
      const sub = compareCircularArcGeoms(actual.geometries[i], expected.geometries[i], tol);
      if (!sub.ok) return sub;
    }
    return { ok: true };
  }
  return structuralGeomEqual(actual, expected, tol)
    ? { ok: true }
    : { ok: false, reason: 'Curved linear sub-component mismatch' };
}

export function compareGeometries(actualWkt, expectedWkt, mode = 'exact', options = {}) {
  let actual;
  let expected;
  try { actual = parseWkt(actualWkt); }
  catch (err) { return { ok: false, reason: `Invalid candidate WKT: ${err.message}` }; }
  try { expected = parseWkt(expectedWkt); }
  catch (err) { return { ok: false, reason: `Invalid baseline WKT: ${err.message}` }; }

  const actualStats = geometryStats(actual);
  const expectedStats = geometryStats(expected);
  if (!actualStats.finite && expectedStats.finite) {
    return { ok: false, reason: 'Candidate WKT contains non-finite coordinates' };
  }
  if (!actualStats.ringsClosed && expectedStats.ringsClosed) {
    return { ok: false, reason: 'Candidate WKT contains an unclosed polygon ring' };
  }
  if (actualStats.invalidHoleArea && !expectedStats.invalidHoleArea) {
    return { ok: false, reason: 'Candidate WKT polygon hole area exceeds exterior ring area' };
  }

  const sizeTol = sizeBasedSnapTolerance(expectedStats);

  if (mode === 'curved-arc') {
    return compareCircularArcGeoms(actual, expected, options.tol ?? Math.max(sizeTol * 100, 1e-3));
  }

  if (mode === 'exact-unnormalized') {
    const tol = options.tol ?? Math.max(sizeTol, 1e-9);
    if (structuralGeomEqual(actual, expected, tol)) return { ok: true };
    return { ok: false, reason: `Unnormalized geometry mismatch: actual=${actualWkt} expected=${expectedWkt}` };
  }

  if (mode === 'ordered-collection') {
    if (actual.type !== expected.type || actualStats.dimMod !== expectedStats.dimMod) {
      return { ok: false, reason: `Collection type mismatch: ${actual.type} vs ${expected.type}` };
    }
    if (actualStats.empty !== expectedStats.empty) {
      return { ok: false, reason: `Collection emptiness mismatch` };
    }
    if (actualStats.empty) return { ok: true };
    const aParts = actual.geometries ?? [];
    const eParts = expected.geometries ?? [];
    if (aParts.length !== eParts.length) {
      return { ok: false, reason: `Ordered collection length mismatch: ${aParts.length} vs ${eParts.length}` };
    }
    for (let i = 0; i < eParts.length; i += 1) {
      const subMode = options.elementMode ?? 'overlay';
      const aCanon = canonicalizeGeometry(aParts[i]);
      const eCanon = canonicalizeGeometry(eParts[i]);
      if (structuralGeomEqual(aCanon, eCanon, Math.max(sizeTol, 1e-9))) continue;
      if (subMode === 'exact') {
        return { ok: false, reason: `Element[${i}] mismatch` };
      }
      const aSubStats = geometryStats(aParts[i]);
      const eSubStats = geometryStats(eParts[i]);
      if (aParts[i].type !== eParts[i].type || aSubStats.dimMod !== eSubStats.dimMod || aSubStats.empty !== eSubStats.empty) {
        return { ok: false, reason: `Element[${i}] type/dim/emptiness mismatch` };
      }
      if (eSubStats.empty) continue;
      const subTol = Math.max(sizeBasedSnapTolerance(eSubStats) * 100, 1e-5);
      if (eSubStats.area > 0 || aSubStats.area > 0) {
        const relArea = Math.abs(aSubStats.area - eSubStats.area) / Math.max(eSubStats.area, 1e-12);
        if (relArea > 1e-4) return { ok: false, reason: `Element[${i}] area mismatch (${aSubStats.area} vs ${eSubStats.area})` };
      }
      const aSegs = extractBoundarySegments(aParts[i]);
      const eSegs = extractBoundarySegments(eParts[i]);
      const h = Math.max(
        orientedDensifiedHausdorff(aSegs, eSegs, 0.5),
        orientedDensifiedHausdorff(eSegs, aSegs, 0.5),
      );
      if (h > subTol) return { ok: false, reason: `Element[${i}] Hausdorff ${h} > ${subTol}` };
      if (eSubStats.coordDim >= 3) {
        const zmErr = verifyHigherDimsMatch(aParts[i], eParts[i], subTol);
        if (zmErr) return { ok: false, reason: `Element[${i}] ${zmErr}` };
      }
    }
    return { ok: true };
  }

  const canonActual = canonicalizeGeometry(actual);
  const canonExpected = canonicalizeGeometry(expected);

  if (mode === 'buffer') {
    if (actual.type !== expected.type || actualStats.dimMod !== expectedStats.dimMod) {
      return { ok: false, reason: `Buffer type/dim mismatch: ${actual.type} ${actualStats.dimMod} vs ${expected.type} ${expectedStats.dimMod}` };
    }
    if (actualStats.empty && expectedStats.empty) return { ok: true };
    if (actualStats.empty !== expectedStats.empty) {
      return { ok: false, reason: `Buffer emptiness mismatch: actual=${actualStats.empty} expected=${expectedStats.empty}` };
    }
    if (structuralGeomEqual(canonActual, canonExpected, Math.max(sizeTol, 1e-9))) return { ok: true };
    const areaRef = expectedStats.area;
    const areaDiff = Math.abs(actualStats.area - areaRef);
    const relAreaDiff = areaRef > 0 ? areaDiff / areaRef : areaDiff;
    if (relAreaDiff >= MAX_BUFFER_RELATIVE_AREA_DIFF) {
      return {
        ok: false,
        reason: `Buffer relative area diff ${relAreaDiff} >= ${MAX_BUFFER_RELATIVE_AREA_DIFF} (actual=${actualStats.area}, expected=${areaRef})`,
      };
    }
    const dist = Math.abs(Number(options.distance ?? 0));
    const hausTol = Math.max(dist / MAX_BUFFER_HAUSDORFF_FACTOR, MIN_BUFFER_DISTANCE_TOLERANCE, sizeTol * 10);
    if (!bboxEqual(actualStats.bbox, expectedStats.bbox, hausTol)) {
      return { ok: false, reason: `Buffer bbox differs beyond ${hausTol}` };
    }
    const actualSegs = extractBoundarySegments(actual);
    const expectedSegs = extractBoundarySegments(expected);
    const h1 = orientedDensifiedHausdorff(actualSegs, expectedSegs, 0.25);
    const h2 = orientedDensifiedHausdorff(expectedSegs, actualSegs, 0.25);
    const h = Math.max(h1, h2);
    if (h > hausTol) {
      return { ok: false, reason: `Buffer boundary Hausdorff distance ${h} > ${hausTol}` };
    }
    return { ok: true };
  }

  if (mode === 'single-sided-buffer') {
    if (actual.type !== expected.type || actualStats.dimMod !== expectedStats.dimMod) {
      return { ok: false, reason: `Single-sided buffer type/dim mismatch: ${actual.type} vs ${expected.type}` };
    }
    if (actualStats.empty && expectedStats.empty) return { ok: true };
    if (actualStats.empty !== expectedStats.empty) {
      return { ok: false, reason: `Single-sided buffer emptiness mismatch` };
    }
    if (structuralGeomEqual(canonActual, canonExpected, Math.max(sizeTol, 1e-9))) return { ok: true };
    const dist = Math.abs(Number(options.distance ?? 0));
    const hausTol = Math.max(dist / MAX_BUFFER_HAUSDORFF_FACTOR, MIN_BUFFER_DISTANCE_TOLERANCE, sizeTol * 10);
    const actualSegs = extractBoundarySegments(actual);
    const expectedSegs = extractBoundarySegments(expected);
    const h1 = orientedDensifiedHausdorff(actualSegs, expectedSegs, 0.25);
    const h2 = orientedDensifiedHausdorff(expectedSegs, actualSegs, 0.25);
    const h = Math.max(h1, h2);
    if (h > hausTol) {
      return { ok: false, reason: `Single-sided buffer Hausdorff distance ${h} > ${hausTol}` };
    }
    return { ok: true };
  }

  const exactTol = options.tol ?? Math.max(sizeTol, 1e-9);
  if (structuralGeomEqual(canonActual, canonExpected, exactTol)) return { ok: true };

  if (mode === 'overlay' || mode === 'topological') {
    if (actualStats.empty !== expectedStats.empty) {
      return { ok: false, reason: `Emptiness mismatch: actual=${actualWkt} expected=${expectedWkt}` };
    }
    if (actualStats.empty && expectedStats.empty) {
      if (!options.allowEmptyTypeDiff && (actual.type !== expected.type || actualStats.dimMod !== expectedStats.dimMod)) {
        return { ok: false, reason: `Empty type/dim mismatch: ${actual.type} ${actualStats.dimMod} vs ${expected.type} ${expectedStats.dimMod}` };
      }
      return { ok: true };
    }
    if (actualStats.dimMod !== expectedStats.dimMod || actualStats.coordDim !== expectedStats.coordDim) {
      return { ok: false, reason: `Coordinate dimension mismatch: ${actualStats.dimMod}(${actualStats.coordDim}) vs ${expectedStats.dimMod}(${expectedStats.coordDim})` };
    }
    if (actualStats.topoDim !== expectedStats.topoDim) {
      return { ok: false, reason: `Topological dimension mismatch: ${actualStats.topoDim} vs ${expectedStats.topoDim}` };
    }
    if (!options.allowMultiWrapperDiff && actual.type !== expected.type) {
      return { ok: false, reason: `Geometry type mismatch: ${actual.type} vs ${expected.type}` };
    }
    const tol = Math.max(sizeTol * 100, expectedStats.hasCurved ? 1e-4 : 1e-6);
    if (actualStats.area > 0 || expectedStats.area > 0) {
      const relArea = Math.abs(actualStats.area - expectedStats.area) / Math.max(expectedStats.area, 1e-12);
      if (relArea > (expectedStats.hasCurved ? 1e-3 : 1e-5)) {
        return { ok: false, reason: `Area mismatch (${actualStats.area} vs ${expectedStats.area})` };
      }
    }
    if (!options.allowLengthDiff && expectedStats.topoDim === 1 && (actualStats.length > 0 || expectedStats.length > 0)) {
      const relLen = Math.abs(actualStats.length - expectedStats.length) / Math.max(expectedStats.length, 1e-12);
      if (relLen > (expectedStats.hasCurved ? 1e-3 : 1e-4)) {
        return { ok: false, reason: `Linear length mismatch (${actualStats.length} vs ${expectedStats.length})` };
      }
    }
    if (options.expectedMeta && expectedStats.hasCurved) {
      if (options.expectedMeta.area !== undefined) {
        const refArea = decodeNumber(options.expectedMeta.area);
        if (refArea > 0 && Math.abs(actualStats.area - refArea) / refArea > 1e-3) {
          return { ok: false, reason: `Curved area diverges from C++ reference (${actualStats.area} vs ${refArea})` };
        }
      }
      if (!options.allowLengthDiff && options.expectedMeta.length !== undefined && expectedStats.topoDim === 1) {
        const refLen = decodeNumber(options.expectedMeta.length);
        if (refLen > 0 && Math.abs(actualStats.length - refLen) / refLen > 1e-3) {
          return { ok: false, reason: `Curved length diverges from C++ reference (${actualStats.length} vs ${refLen})` };
        }
      }
      if (Array.isArray(options.expectedMeta.bbox) && options.expectedMeta.bbox.length === 4) {
        const refBbox = options.expectedMeta.bbox.map(decodeNumber);
        if (!bboxEqual(actualStats.bbox, refBbox, tol)) {
          return { ok: false, reason: `Curved bbox diverges from C++ reference` };
        }
      }
    }
    if (!bboxEqual(actualStats.bbox, expectedStats.bbox, tol)) {
      return { ok: false, reason: `Bbox mismatch: actual=${JSON.stringify(actualStats.bbox)} expected=${JSON.stringify(expectedStats.bbox)}` };
    }
    if (!options.allowMultiWrapperDiff && actual.type === 'GEOMETRYCOLLECTION' && expected.type === 'GEOMETRYCOLLECTION') {
      const aByDim = collectComponentsByDim(actual);
      const eByDim = collectComponentsByDim(expected);
      for (let d = 0; d <= 2; d += 1) {
        if ((aByDim[d].length > 0) !== (eByDim[d].length > 0)) {
          return { ok: false, reason: `GeometryCollection dimension-${d} component presence mismatch` };
        }
        if (eByDim[d].length === 0) continue;
        const aWrap = { type: 'GEOMETRYCOLLECTION', empty: false, geometries: aByDim[d] };
        const eWrap = { type: 'GEOMETRYCOLLECTION', empty: false, geometries: eByDim[d] };
        const aSegsD = extractBoundarySegments(aWrap);
        const eSegsD = extractBoundarySegments(eWrap);
        const hD = Math.max(
          orientedDensifiedHausdorff(aSegsD, eSegsD, 0.5),
          orientedDensifiedHausdorff(eSegsD, aSegsD, 0.5),
        );
        if (hD > tol) {
          return { ok: false, reason: `GeometryCollection dimension-${d} Hausdorff mismatch ${hD} > ${tol}` };
        }
        if (d === 1) {
          const aLenD = geometryStats(aWrap).length;
          const eLenD = geometryStats(eWrap).length;
          const relLenD = Math.abs(aLenD - eLenD) / Math.max(eLenD, 1e-12);
          if (relLenD > (expectedStats.hasCurved ? 1e-3 : 1e-4)) {
            return { ok: false, reason: `GeometryCollection dimension-1 length mismatch (${aLenD} vs ${eLenD})` };
          }
        }
      }
    }
    const actualSegs = extractBoundarySegments(actual);
    const expectedSegs = extractBoundarySegments(expected);
    const h1 = orientedDensifiedHausdorff(actualSegs, expectedSegs, 0.5);
    const h2 = orientedDensifiedHausdorff(expectedSegs, actualSegs, 0.5);
    const h = Math.max(h1, h2);
    if (h > tol) {
      return { ok: false, reason: `Boundary Hausdorff mismatch ${h} > ${tol}` };
    }
    if (expectedStats.coordDim >= 3) {
      const zmErr = verifyHigherDimsMatch(actual, expected, tol);
      if (zmErr) return { ok: false, reason: zmErr };
    }
    return { ok: true };
  }

  return { ok: false, reason: `Geometry mismatch: actual=${actualWkt.slice(0, 240)} expected=${expectedWkt.slice(0, 240)}` };
}

function decodeNumber(value) {
  if (value === 'NaN') return Number.NaN;
  if (value === 'Inf') return Number.POSITIVE_INFINITY;
  if (value === '-Inf') return Number.NEGATIVE_INFINITY;
  return Number(value);
}

export function compareNumbers(actual, expected, relTol = 1e-6, absTol = 1e-9) {
  const a = decodeNumber(actual);
  const e = decodeNumber(expected);
  if (Number.isNaN(e)) return Number.isNaN(a);
  if (Number.isNaN(a)) return false;
  if (!Number.isFinite(e) || !Number.isFinite(a)) return a === e;
  if (e === 0) return Math.abs(a) <= absTol;
  return Math.abs(a - e) <= Math.max(absTol, Math.abs(e) * relTol);
}

function canonicalPartition(clusters) {
  return clusters
    .map(group => [...group].sort((a, b) => a - b))
    .sort((a, b) => (a[0] ?? -1) - (b[0] ?? -1));
}

function partitionFromAssignments(assignments) {
  const map = new Map();
  for (let i = 0; i < assignments.length; i += 1) {
    const cid = assignments[i];
    if (cid === -1) continue;
    let group = map.get(cid);
    if (!group) { group = []; map.set(cid, group); }
    group.push(i);
  }
  return canonicalPartition([...map.values()]);
}

function extractValidityCategory(reason) {
  const trimmed = String(reason ?? '').trim();
  const bracket = trimmed.indexOf('[');
  return (bracket >= 0 ? trimmed.slice(0, bracket) : trimmed).trim().toLowerCase();
}

function deepCompareJson(actual, expected, path = '$', relTol = 1e-6, absTol = 1e-9) {
  if (expected === null || actual === null) {
    return actual === expected ? null : `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
  }
  if (typeof expected === 'number' || expected === 'NaN' || expected === 'Inf' || expected === '-Inf') {
    return compareNumbers(actual, expected, relTol, absTol)
      ? null
      : `${path}: expected ${expected}, got ${actual}`;
  }
  if (typeof expected === 'boolean' || typeof expected === 'string') {
    return actual === expected ? null : `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) {
      return `${path}: array length mismatch (${Array.isArray(actual) ? actual.length : typeof actual} vs ${expected.length})`;
    }
    for (let i = 0; i < expected.length; i += 1) {
      const diff = deepCompareJson(actual[i], expected[i], `${path}[${i}]`, relTol, absTol);
      if (diff) return diff;
    }
    return null;
  }
  if (typeof expected === 'object') {
    if (typeof actual !== 'object' || Array.isArray(actual)) {
      return `${path}: expected object, got ${typeof actual}`;
    }
    const expectedKeys = Object.keys(expected).sort();
    const actualKeys = Object.keys(actual).sort();
    for (const key of actualKeys) {
      if (!Object.hasOwn(expected, key)) return `${path}.${key}: unexpected extra key`;
    }
    for (const key of expectedKeys) {
      if (!Object.hasOwn(actual, key)) return `${path}.${key}: missing key`;
      const diff = deepCompareJson(actual[key], expected[key], `${path}.${key}`, relTol, absTol);
      if (diff) return diff;
    }
    return null;
  }
  return null;
}

function validateNearestPointsPair(req, actualArr, expectedArr) {
  if (!Array.isArray(actualArr) || actualArr.length !== 4 || actualArr.some(v => !Number.isFinite(decodeNumber(v)))) {
    return { ok: false, reason: 'nearest_points must be 4 finite numbers' };
  }
  const ax = decodeNumber(actualArr[0]);
  const ay = decodeNumber(actualArr[1]);
  const bx = decodeNumber(actualArr[2]);
  const by = decodeNumber(actualArr[3]);
  const dA = Math.hypot(bx - ax, by - ay);
  const dE = Math.hypot(
    decodeNumber(expectedArr[2]) - decodeNumber(expectedArr[0]),
    decodeNumber(expectedArr[3]) - decodeNumber(expectedArr[1]),
  );
  if (!compareNumbers(dA, dE, 1e-6, 1e-7)) {
    return { ok: false, reason: `nearest_points distance mismatch (${dA} vs ${dE})` };
  }
  const isWktInput = (raw, fmt) => {
    if (typeof raw !== 'string' || !raw.trim()) return false;
    const f = fmt ?? 'auto';
    if (f === 'hexwkb' || f === 'geojson') return false;
    if (f === 'auto' && raw.trim().startsWith('0')) return false;
    return true;
  };
  if (isWktInput(req.a, req.formatA) && isWktInput(req.b, req.formatB)) {
    const gA = parseWkt(req.a);
    const gB = parseWkt(req.b);
    const tol = Math.max(sizeBasedSnapTolerance(geometryStats(gA)), sizeBasedSnapTolerance(geometryStats(gB)), 1e-5);
    const da = pointToGeometryDist(ax, ay, gA);
    const db = pointToGeometryDist(bx, by, gB);
    if (da > tol) return { ok: false, reason: `nearest_points[0] not on/in A (dist=${da})` };
    if (db > tol) return { ok: false, reason: `nearest_points[1] not on/in B (dist=${db})` };
  }
  return { ok: true };
}

function validateStrtreeScenario(req, actualVal, expectedVal) {
  for (const field of ['removed', 'queries', 'remaining']) {
    const diff = deepCompareJson(actualVal?.[field], expectedVal?.[field], `$.${field}`, 1e-6, 1e-9);
    if (diff) return { ok: false, reason: `strtree_scenario ${diff}` };
  }
  const aNearest = actualVal?.nearest;
  const eNearest = expectedVal?.nearest;
  if (!Array.isArray(aNearest) || !Array.isArray(eNearest) || aNearest.length !== eNearest.length) {
    return { ok: false, reason: 'strtree_scenario nearest length mismatch' };
  }
  const remainingSet = new Set(expectedVal?.remaining ?? []);
  const rawGeoms = req.geoms ?? [];
  const rawQueries = req.params?.nearestQueries ?? [];
  let parsedGeoms = null;
  for (let i = 0; i < eNearest.length; i += 1) {
    const eIdx = eNearest[i];
    const aIdx = aNearest[i];
    if (eIdx === null) {
      if (aIdx !== null) return { ok: false, reason: `strtree_scenario.nearest[${i}]: expected null, got ${aIdx}` };
      continue;
    }
    if (!Number.isInteger(aIdx) || !remainingSet.has(aIdx)) {
      return { ok: false, reason: `strtree_scenario.nearest[${i}]: index ${aIdx} is not in remaining items` };
    }
    if (aIdx === eIdx) continue;
    if (!parsedGeoms) parsedGeoms = rawGeoms.map(wkt => parseWkt(wkt));
    const qGeom = parseWkt(rawQueries[i]);
    const dActual = geomDistance2D(parsedGeoms[aIdx], qGeom);
    const dExpected = geomDistance2D(parsedGeoms[eIdx], qGeom);
    if (!compareNumbers(dActual, dExpected, 1e-6, 1e-7)) {
      return { ok: false, reason: `strtree_scenario.nearest[${i}]: item ${aIdx} dist ${dActual} != expected item ${eIdx} dist ${dExpected}` };
    }
  }
  return { ok: true };
}

function validateSpanningForest(req, actualVal, expectedVal) {
  const geoms = req.geoms ?? [];
  const selected = actualVal?.selected;
  if (!Array.isArray(selected) || selected.length !== expectedVal?.selectedCount) {
    return { ok: false, reason: `MST selectedCount mismatch: ${Array.isArray(selected) ? selected.length : 'missing'} vs ${expectedVal?.selectedCount}` };
  }
  if (actualVal?.selectedCount !== selected.length) {
    return { ok: false, reason: 'MST selectedCount disagrees with selected.length' };
  }
  const seen = new Set();
  const parsedEdges = geoms.map(wkt => parseWkt(wkt));
  let recomputedLen = 0;
  for (const idx of selected) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= parsedEdges.length || seen.has(idx)) {
      return { ok: false, reason: `MST invalid or duplicate edge index: ${idx}` };
    }
    seen.add(idx);
    recomputedLen += geometryStats(parsedEdges[idx]).length;
  }
  if (!compareNumbers(recomputedLen, expectedVal?.totalLength, 1e-6, 1e-7) ||
      !compareNumbers(actualVal?.totalLength, recomputedLen, 1e-6, 1e-7)) {
    return { ok: false, reason: `MST totalLength mismatch: recomputed=${recomputedLen} actual=${actualVal?.totalLength} expected=${expectedVal?.totalLength}` };
  }
  const parent = new Map();
  const find = k => {
    let cur = k;
    while (parent.get(cur) !== cur) cur = parent.get(cur);
    return cur;
  };
  const keyOf = coord => `${coord[0]},${coord[1]}`;
  for (const idx of selected) {
    const coords = parsedEdges[idx].coords;
    if (!coords || coords.length < 2) continue;
    const u = keyOf(coords[0]);
    const v = keyOf(coords[coords.length - 1]);
    if (!parent.has(u)) parent.set(u, u);
    if (!parent.has(v)) parent.set(v, v);
    const ru = find(u);
    const rv = find(v);
    if (ru === rv) return { ok: false, reason: `MST selected edge ${idx} closes a cycle` };
    parent.set(ru, rv);
  }
  const groups = actualVal?.componentGroups;
  if (!Array.isArray(groups)) return { ok: false, reason: 'MST missing componentGroups' };
  const flatGroups = groups.flat();
  if (flatGroups.length !== selected.length ||
      JSON.stringify([...flatGroups].sort((a, b) => a - b)) !== JSON.stringify([...selected].sort((a, b) => a - b))) {
    return { ok: false, reason: 'MST componentGroups does not partition selected edges' };
  }
  if (groups.length !== (expectedVal?.componentGroups?.length ?? 0)) {
    return { ok: false, reason: `MST component count mismatch: ${groups.length} vs ${expectedVal?.componentGroups?.length}` };
  }
  const actualCompPartition = new Map();
  for (const idx of selected) {
    const coords = parsedEdges[idx].coords;
    if (!coords || coords.length < 2) continue;
    const root = find(keyOf(coords[0]));
    let list = actualCompPartition.get(root);
    if (!list) { list = []; actualCompPartition.set(root, list); }
    list.push(idx);
  }
  const expectedFromForest = canonicalPartition([...actualCompPartition.values()]);
  const reportedGroups = canonicalPartition(groups);
  if (JSON.stringify(reportedGroups) !== JSON.stringify(expectedFromForest)) {
    return { ok: false, reason: 'MST componentGroups does not match connected components of selected edges' };
  }
  return { ok: true };
}

function geometryCompareModeFor(req) {
  const op = String(req.op ?? '').toLowerCase();
  if (op === 'buffer' || op === 'buffermitredjoin' || op === 'buffer_params') return 'buffer';
  if (op === 'buffersinglesided') return 'single-sided-buffer';
  if (op === 'line_to_curve') return 'curved-arc';
  if (op === 'shared_paths' || op === 'coverage_clean' || op === 'coverage_simplify_vw') {
    return 'ordered-collection';
  }
  if (op === 'voronoi_diagram' && req.params?.preserveOrder) {
    return 'ordered-collection';
  }
  if (op === 'reverse' || op === 'orient_polygons' || op === 'normalize' ||
      op === 'transform_xy' || op === 'transform_xyz' || op === 'line_substring' ||
      op === 'curve_to_line') {
    return 'exact-unnormalized';
  }
  if (op === 'union' || op === 'unionng' || op === 'unionsr' || op === 'union_prec' ||
      op === 'unary_union_prec' || op === 'union_cascaded' || op === 'disjoint_subset_union' ||
      op === 'intersection' || op === 'intersectionng' || op === 'intersectionsin' ||
      op === 'intersectionsr' || op === 'intersection_prec' ||
      op === 'difference' || op === 'differenceng' || op === 'differencesr' || op === 'difference_prec' ||
      op === 'symdifference' || op === 'symdifferenceng' || op === 'symdifferencesr' || op === 'symdifference_prec' ||
      op === 'delaunay_triangulation' || op === 'constrained_delaunay_triangulation' ||
      op === 'voronoi_diagram' || op === 'concave_hull' || op === 'concave_hull_by_length' ||
      op === 'concave_hull_of_polygons' || op === 'makevalid' || op === 'make_valid_params' ||
      op === 'coverage_union' || op === 'minimum_rotated_rectangle' || op === 'offset_curve' ||
      op === 'polygonize' || op === 'polygonize_capi' || op === 'polygonize_valid' || op === 'buildarea' ||
      op === 'split' || op === 'clip_by_rect' || op === 'subdivide_by_grid') {
    return 'overlay';
  }
  return 'exact';
}

export function compareResponse(req, actual, expected) {
  if (!actual || typeof actual !== 'object') {
    return { ok: false, reason: 'Candidate emitted non-object response' };
  }
  if (actual.id !== expected.id) {
    return { ok: false, reason: `Response id mismatch: ${actual.id} vs ${expected.id}` };
  }
  if (Boolean(actual.ok) !== Boolean(expected.ok)) {
    return {
      ok: false,
      reason: `Expected ok=${expected.ok} (${expected.error ?? expected.kind}), got ok=${actual.ok} (${actual.error ?? actual.kind})`,
    };
  }
  if (!expected.ok) {
    if (typeof actual.error !== 'string' || actual.error.trim().length === 0) {
      return { ok: false, reason: 'Error response must include a non-empty error string' };
    }
    if (STUB_ERROR_PATTERN.test(actual.error)) {
      return { ok: false, reason: `Error response indicates unimplemented/unknown op: ${actual.error}` };
    }
    return { ok: true };
  }
  if (actual.kind !== expected.kind) {
    return { ok: false, reason: `Kind mismatch: ${actual.kind} vs ${expected.kind}` };
  }
  if (req.checkValidOutput && expected.outputValid === true && actual.outputValid !== true) {
    return { ok: false, reason: `Output validity check failed (outputValid=${actual.outputValid})` };
  }

  const op = String(req.op ?? '').toLowerCase();

  if (expected.kind === 'bool' || expected.kind === 'int') {
    return actual.value === expected.value
      ? { ok: true }
      : { ok: false, reason: `Value mismatch: actual=${actual.value} expected=${expected.value}` };
  }
  if (expected.kind === 'string') {
    if (op === 'is_valid_reason') {
      const aCat = extractValidityCategory(actual.value);
      const eCat = extractValidityCategory(expected.value);
      if (!aCat || aCat !== eCat) {
        return { ok: false, reason: `Validity reason category mismatch: actual=${JSON.stringify(actual.value)} expected=${JSON.stringify(expected.value)}` };
      }
      return { ok: true };
    }
    return actual.value === expected.value
      ? { ok: true }
      : { ok: false, reason: `String mismatch: actual=${JSON.stringify(actual.value)} expected=${JSON.stringify(expected.value)}` };
  }
  if (expected.kind === 'number') {
    const relTol = op === 'unionarea' || op === 'unionlength' || op === 'minclearance' ? 1e-4 : 1e-6;
    const absTol = op === 'unionarea' || op === 'unionlength' ? 1e-7 : 1e-9;
    return compareNumbers(actual.value, expected.value, relTol, absTol)
      ? { ok: true }
      : { ok: false, reason: `Numeric mismatch: actual=${actual.value} expected=${expected.value}` };
  }
  if (expected.kind === 'number_array') {
    if (op === 'nearest_points') {
      return validateNearestPointsPair(req, actual.value, expected.value);
    }
    const relTol = op === 'grid_intersection_fractions' ? 1e-4 : 1e-6;
    const absTol = op === 'grid_intersection_fractions' ? 1e-5 : 1e-7;
    const diff = deepCompareJson(actual.value, expected.value, '$', relTol, absTol);
    return diff ? { ok: false, reason: diff } : { ok: true };
  }
  if (expected.kind === 'geometry') {
    if (op === 'maximum_inscribed_circle' || op === 'largest_empty_circle') {
      let aGeom;
      let eGeom;
      try { aGeom = parseWkt(actual.wkt); }
      catch (err) { return { ok: false, reason: `Invalid candidate circle WKT: ${err.message}` }; }
      try { eGeom = parseWkt(expected.wkt); }
      catch (err) { return { ok: false, reason: `Invalid baseline circle WKT: ${err.message}` }; }
      const rawTol = Number(req.params?.tolerance ?? 1e-3);
      let effectiveTol = rawTol;
      if (!(effectiveTol > 0) && req.a) {
        const srcStats = geometryStats(parseWkt(req.a));
        if (srcStats.bbox) {
          const span = Math.max(srcStats.bbox[2] - srcStats.bbox[0], srcStats.bbox[3] - srcStats.bbox[1]);
          effectiveTol = span / 1000;
        }
      }
      const tol = Math.max(effectiveTol, 1e-4);
      if (aGeom.type !== eGeom.type || aGeom.empty !== eGeom.empty) {
        return { ok: false, reason: `${op} type/emptiness mismatch` };
      }
      if (eGeom.empty) return { ok: true };
      if (!aGeom.coords || aGeom.coords.length !== 2) {
        return { ok: false, reason: `${op} must be a 2-point LineString` };
      }
      const aLen = geometryStats(aGeom).length;
      const eLen = geometryStats(eGeom).length;
      if (!compareNumbers(aLen, eLen, 1e-2, tol * 4)) {
        return { ok: false, reason: `${op} radius mismatch: ${aLen} vs ${eLen}` };
      }
      const [cx, cy] = aGeom.coords[0];
      const [bx, by] = aGeom.coords[1];
      if (op === 'maximum_inscribed_circle' && req.a) {
        const poly = parseWkt(req.a);
        if (!pointInGeometry(cx, cy, poly) && pointToBoundaryDist(cx, cy, poly) > tol * 2) {
          return { ok: false, reason: 'maximum_inscribed_circle center outside polygon' };
        }
        const bDist = pointToBoundaryDist(cx, cy, poly);
        if (Math.abs(bDist - aLen) > tol * 4) {
          return { ok: false, reason: `maximum_inscribed_circle center-to-boundary dist ${bDist} != radius ${aLen}` };
        }
        if (pointToBoundaryDist(bx, by, poly) > tol * 4) {
          return { ok: false, reason: 'maximum_inscribed_circle radius point not on polygon boundary' };
        }
      } else if (op === 'largest_empty_circle' && req.a) {
        const obstacles = parseWkt(req.a);
        const obsDist = pointToGeometryDist(cx, cy, obstacles);
        if (Math.abs(obsDist - aLen) > tol * 4) {
          return { ok: false, reason: `largest_empty_circle center-to-obstacle dist ${obsDist} != radius ${aLen}` };
        }
        if (pointToGeometryDist(bx, by, obstacles) > tol * 4) {
          return { ok: false, reason: 'largest_empty_circle radius point not on obstacle' };
        }
        if (req.b) {
          const boundary = parseWkt(req.b);
          if (!pointInGeometry(cx, cy, boundary) && pointToBoundaryDist(cx, cy, boundary) > tol * 4) {
            return { ok: false, reason: 'largest_empty_circle center outside boundary polygon' };
          }
        } else {
          const hull = convexHull2D(extractAllCoords(obstacles));
          if (hull.length >= 4) {
            const hullPoly = { type: 'POLYGON', empty: false, rings: [hull] };
            if (!pointInGeometry(cx, cy, hullPoly) && pointToBoundaryDist(cx, cy, hullPoly) > tol * 4) {
              return { ok: false, reason: 'largest_empty_circle center outside obstacle convex hull' };
            }
          }
        }
      }
      return { ok: true };
    }
    if (op === 'minimum_width') {
      const exact = compareGeometries(actual.wkt, expected.wkt, 'exact', { tol: 1e-6 });
      if (exact.ok) return exact;
      let aGeom;
      let eGeom;
      try { aGeom = parseWkt(actual.wkt); eGeom = parseWkt(expected.wkt); }
      catch (err) { return { ok: false, reason: `Invalid minimum_width WKT: ${err.message}` }; }
      if (aGeom.type !== 'LINESTRING' || !aGeom.coords || aGeom.coords.length !== 2) return exact;
      const aLen = geometryStats(aGeom).length;
      const eLen = geometryStats(eGeom).length;
      if (!compareNumbers(aLen, eLen, 1e-6, 1e-7) || aLen <= 1e-12) return exact;
      const src = parseWkt(req.a);
      const coords = extractAllCoords(src);
      if (coords.length === 0) return exact;
      const [p0, p1] = aGeom.coords;
      const ux = (p1[0] - p0[0]) / aLen;
      const uy = (p1[1] - p0[1]) / aLen;
      const p0Proj = p0[0] * ux + p0[1] * uy;
      const p1Proj = p1[0] * ux + p1[1] * uy;
      const lo = Math.min(p0Proj, p1Proj);
      const hi = Math.max(p0Proj, p1Proj);
      let minProj = Infinity;
      let maxProj = -Infinity;
      for (const c of coords) {
        const proj = c[0] * ux + c[1] * uy;
        if (proj < minProj) minProj = proj;
        if (proj > maxProj) maxProj = proj;
      }
      const stripTol = Math.max(aLen * 1e-5, 1e-5);
      if (Math.abs((maxProj - minProj) - aLen) > stripTol || minProj < lo - stripTol || maxProj > hi + stripTol) {
        return { ok: false, reason: `minimum_width segment does not span enclosing strip (${maxProj - minProj} vs ${aLen})` };
      }
      const hull = convexHull2D(coords);
      const refGeom = hull.length >= 4 ? { type: 'POLYGON', empty: false, rings: [hull] } : src;
      const d0 = pointToBoundaryDist(p0[0], p0[1], refGeom);
      const d1 = pointToBoundaryDist(p1[0], p1[1], refGeom);
      if (d0 <= 1e-5 && d1 <= 1e-5) return { ok: true };
      return exact;
    }
    const mode = geometryCompareModeFor(req);
    const distance = req.params?.distance ?? req.params?.width ?? 0;
    const allowMultiWrapperDiff = op === 'union' || op === 'unionng' || op === 'coverage_union';
    return compareGeometries(actual.wkt, expected.wkt, mode, {
      distance,
      expectedMeta: expected.meta,
      allowMultiWrapperDiff,
    });
  }
  if (expected.kind === 'json') {
    if (op === 'overlayareatest' || op === 'areatest') {
      const tol = op === 'overlayareatest' ? 1e-6 : Number(req.params?.toleratedDiff ?? 1e-6);
      const score = decodeNumber(actual.value?.score);
      if (!Number.isFinite(score) || score < 0 || score > tol) {
        return { ok: false, reason: `${op} score ${score} outside [0, ${tol}]` };
      }
      if (op === 'overlayareatest' && actual.value?.valid !== expected.value?.valid) {
        return { ok: false, reason: `overlayareatest valid mismatch: ${actual.value?.valid} vs ${expected.value?.valid}` };
      }
      for (const field of ['areaU', 'areaI', 'areaDab', 'areaDba', 'areaSD']) {
        if (!compareNumbers(actual.value?.[field], expected.value?.[field], 1e-5, 1e-7)) {
          return { ok: false, reason: `${op}.${field} mismatch: ${actual.value?.[field]} vs ${expected.value?.[field]}` };
        }
      }
      return { ok: true };
    }
    if (op.startsWith('cluster_')) {
      const aClusters = canonicalPartition(actual.value?.clusters ?? []);
      const eClusters = canonicalPartition(expected.value?.clusters ?? []);
      if (JSON.stringify(aClusters) !== JSON.stringify(eClusters)) {
        return { ok: false, reason: `Cluster partition mismatch: actual=${JSON.stringify(aClusters)} expected=${JSON.stringify(eClusters)}` };
      }
      if (actual.value?.numClusters !== expected.value?.numClusters) {
        return { ok: false, reason: `Cluster count mismatch: ${actual.value?.numClusters} vs ${expected.value?.numClusters}` };
      }
      const aAssign = actual.value?.assignments;
      const eAssign = expected.value?.assignments;
      if (!Array.isArray(aAssign) || aAssign.length !== eAssign.length) {
        return { ok: false, reason: `Cluster assignments length mismatch` };
      }
      for (let i = 0; i < eAssign.length; i += 1) {
        if ((eAssign[i] === -1) !== (aAssign[i] === -1)) {
          return { ok: false, reason: `Cluster noise mismatch at index ${i}` };
        }
      }
      if (JSON.stringify(partitionFromAssignments(aAssign)) !== JSON.stringify(eClusters)) {
        return { ok: false, reason: `Cluster assignments partition disagrees with clusters` };
      }
      return { ok: true };
    }
    if (op === 'strtree_scenario') {
      return validateStrtreeScenario(req, actual.value, expected.value);
    }
    if (op === 'minimum_spanning_tree') {
      return validateSpanningForest(req, actual.value, expected.value);
    }
    if (op === 'wkb_roundtrip') {
      if (String(actual.value?.hexwkb ?? '').toUpperCase() !== String(expected.value?.hexwkb ?? '').toUpperCase()) {
        return { ok: false, reason: `WKB HEX mismatch: actual=${actual.value?.hexwkb} expected=${expected.value?.hexwkb}` };
      }
      for (const field of ['srid', 'hasZ', 'hasM', 'coordDim']) {
        if (actual.value?.[field] !== expected.value?.[field]) {
          return { ok: false, reason: `WKB metadata ${field} mismatch: ${actual.value?.[field]} vs ${expected.value?.[field]}` };
        }
      }
      return compareGeometries(actual.value?.wkt, expected.value?.wkt, 'exact-unnormalized');
    }
    if (op === 'geojson_roundtrip') {
      const gjDiff = deepCompareJson(actual.value?.geojson, expected.value?.geojson, '$.geojson', 1e-7, 1e-9);
      if (gjDiff) return { ok: false, reason: gjDiff };
      if (expected.value?.raw !== undefined) {
        if (typeof actual.value?.raw !== 'string' || !actual.value.raw.includes('\n')) {
          return { ok: false, reason: 'GeoJSON indented output missing multiline formatting in raw field' };
        }
        let parsedRaw;
        try { parsedRaw = JSON.parse(actual.value.raw); }
        catch (err) { return { ok: false, reason: `GeoJSON raw field is invalid JSON: ${err.message}` }; }
        const rawDiff = deepCompareJson(parsedRaw, expected.value.geojson, '$.raw', 1e-7, 1e-9);
        if (rawDiff) return { ok: false, reason: rawDiff };
        const indent = Number(req.params?.indent ?? -1);
        if (indent > 0) {
          const lines = actual.value.raw.split('\n');
          const expectedPrefix = ' '.repeat(indent);
          if (!lines.some(line => line.startsWith(expectedPrefix) && line[indent] !== ' ')) {
            return { ok: false, reason: `GeoJSON raw field does not match indent=${indent}` };
          }
        }
      }
      return compareGeometries(actual.value?.wkt, expected.value?.wkt, 'exact-unnormalized');
    }
    if (op === 'is_valid_detail') {
      if (actual.value?.valid !== expected.value?.valid) {
        return { ok: false, reason: `isValidDetail valid mismatch: ${actual.value?.valid} vs ${expected.value?.valid}` };
      }
      if (expected.value?.valid) {
        if ((actual.value?.reason ?? '') !== '' || (actual.value?.location ?? '') !== '') {
          return { ok: false, reason: `isValidDetail for valid geometry must have empty reason and location` };
        }
        return { ok: true };
      }
      const aCat = extractValidityCategory(actual.value?.reason);
      const eCat = extractValidityCategory(expected.value?.reason);
      if (!aCat || aCat !== eCat) {
        return { ok: false, reason: `isValidDetail reason mismatch: ${JSON.stringify(actual.value?.reason)} vs ${JSON.stringify(expected.value?.reason)}` };
      }
      if (expected.value?.location) {
        return compareGeometries(actual.value?.location, expected.value?.location, 'exact', { tol: 1e-6 });
      }
      return { ok: true };
    }
    if (op === 'is_simple_detail') {
      if (actual.value?.simple !== expected.value?.simple) {
        return { ok: false, reason: `isSimpleDetail simple mismatch: ${actual.value?.simple} vs ${expected.value?.simple}` };
      }
      if (expected.value?.simple && (actual.value?.location ?? '') !== '') {
        return { ok: false, reason: 'isSimpleDetail for simple geometry must have empty location' };
      }
      if (!expected.value?.simple && expected.value?.location) {
        return compareGeometries(actual.value?.location, expected.value?.location, 'exact', { tol: 1e-6 });
      }
      return { ok: true };
    }
    if (op === 'polygonize_full') {
      for (const field of ['polygons', 'cuts', 'dangles', 'invalidRings']) {
        if (expected.value?.[field] === '') {
          if ((actual.value?.[field] ?? '') !== '') {
            return { ok: false, reason: `polygonize_full.${field}: expected empty string` };
          }
        } else if (expected.value?.[field]) {
          const cmp = compareGeometries(actual.value?.[field], expected.value?.[field], 'exact');
          if (!cmp.ok) return { ok: false, reason: `polygonize_full.${field}: ${cmp.reason}` };
        }
      }
      return { ok: true };
    }
    if (op === 'coverage_is_valid') {
      if (actual.value?.valid !== expected.value?.valid) {
        return { ok: false, reason: `coverage_is_valid mismatch: ${actual.value?.valid} vs ${expected.value?.valid}` };
      }
      if (expected.value?.invalidEdges) {
        return compareGeometries(actual.value?.invalidEdges, expected.value?.invalidEdges, 'ordered-collection');
      }
      return { ok: true };
    }
    if (op === 'minimum_bounding_circle') {
      if (!compareNumbers(actual.value?.radius, expected.value?.radius, 1e-5, 1e-7)) {
        return { ok: false, reason: `minimum_bounding_circle radius mismatch: ${actual.value?.radius} vs ${expected.value?.radius}` };
      }
      if (expected.value?.center) {
        const cCmp = compareGeometries(actual.value?.center, expected.value?.center, 'exact', { tol: 1e-5 });
        if (!cCmp.ok) return cCmp;
      }
      if (expected.value?.circle) {
        let circ;
        try { circ = parseWkt(actual.value?.circle); }
        catch (err) { return { ok: false, reason: `Invalid minimum_bounding_circle polygon WKT: ${err.message}` }; }
        const stats = geometryStats(circ);
        const r = decodeNumber(expected.value.radius);
        if (r > 0) {
          const expectedArea = Math.PI * r * r;
          if (stats.type !== 'POLYGON' || Math.abs(stats.area - expectedArea) / expectedArea > 0.03) {
            return { ok: false, reason: `minimum_bounding_circle polygon area mismatch (${stats.area} vs ~${expectedArea})` };
          }
          const cGeom = parseWkt(expected.value.center);
          const [cx, cy] = cGeom.coords;
          if (!bboxEqual(stats.bbox, [cx - r, cy - r, cx + r, cy + r], Math.max(r * 0.03, 1e-4))) {
            return { ok: false, reason: 'minimum_bounding_circle polygon bbox mismatch' };
          }
          const ring = circ.rings?.[0] ?? [];
          const radTol = Math.max(r * 0.02, 1e-4);
          for (const pt of ring) {
            const dist = Math.hypot(pt[0] - cx, pt[1] - cy);
            if (Math.abs(dist - r) > radTol) {
              return { ok: false, reason: `minimum_bounding_circle vertex radius ${dist} deviates from ${r}` };
            }
          }
        } else {
          const cmp = compareGeometries(actual.value?.circle, expected.value?.circle, 'exact');
          if (!cmp.ok) return cmp;
        }
      }
      return { ok: true };
    }
    if (op === 'prepared_suite') {
      const actualKeys = Object.keys(actual.value ?? {});
      for (const key of actualKeys) {
        if (!Object.hasOwn(expected.value ?? {}, key)) {
          return { ok: false, reason: `prepared_suite.$.${key}: unexpected extra key` };
        }
      }
      for (const key of Object.keys(expected.value ?? {})) {
        if (key === 'nearestPoints') {
          const aNp = actual.value?.nearestPoints;
          const eNp = expected.value?.nearestPoints;
          if (aNp === null && eNp === null) continue;
          const cmp = validateNearestPointsPair(req, aNp, eNp);
          if (!cmp.ok) return { ok: false, reason: `prepared_suite.${cmp.reason}` };
          continue;
        }
        const diff = deepCompareJson(actual.value?.[key], expected.value?.[key], `$.${key}`, 1e-6, 1e-9);
        if (diff) return { ok: false, reason: `prepared_suite ${diff}` };
      }
      return { ok: true };
    }
    if (op === 'prepared_batch') {
      const diff = deepCompareJson(actual.value, expected.value, '$', 1e-6, 1e-9);
      return diff ? { ok: false, reason: `prepared_batch ${diff}` } : { ok: true };
    }
    const diff = deepCompareJson(actual.value, expected.value, '$', 1e-6, 1e-9);
    return diff ? { ok: false, reason: diff } : { ok: true };
  }
  return { ok: false, reason: `Unsupported response kind: ${expected.kind}` };
}
