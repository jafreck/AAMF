import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { SaxesParser } from 'saxes';

const UNARY_XML_OPS = new Set([
  'isvalid', 'issimple', 'getboundary', 'getcentroid', 'getinteriorpoint',
  'convexhull', 'buffer', 'buffermitredjoin', 'buffersinglesided', 'densify', 'polygonize',
  'linemerge', 'line_dissolve', 'unionlength', 'unionarea', 'minclearance', 'minclearanceline',
  'buildarea', 'makevalid', 'simplifydp', 'simplifytp',
]);

export function parseXmlTestFile(xmlText, suiteId, relativeFile) {
  let precision = { type: 'FLOATING' };
  let prepared = false;
  const requests = [];

  const parser = new SaxesParser({ xmlns: false });
  const stack = [];
  let caseIndex = 0;
  let currentCase = null;
  let currentTest = null;
  let currentOp = null;
  let textBuf = '';

  parser.on('opentag', tag => {
    const name = tag.name.toLowerCase();
    stack.push(name);
    if (name === 'precisionmodel') {
      const attrs = {};
      for (const [k, v] of Object.entries(tag.attributes)) {
        attrs[k.toLowerCase()] = String(v);
      }
      if (attrs.scale !== undefined) {
        precision = { type: 'FIXED', scale: Number(attrs.scale) };
        if (attrs.offsetx !== undefined) precision.offsetX = Number(attrs.offsetx);
        if (attrs.offsety !== undefined) precision.offsetY = Number(attrs.offsety);
      } else if ((attrs.type ?? '').toUpperCase() === 'FLOATING_SINGLE') {
        precision = { type: 'FLOATING_SINGLE' };
      }
    } else if (name === 'geometryoperation') {
      textBuf = '';
    } else if (name === 'case') {
      caseIndex += 1;
      currentCase = { index: caseIndex, a: null, b: null, testIndex: 0 };
    } else if (currentCase && (name === 'a' || name === 'b')) {
      textBuf = '';
    } else if (currentCase && name === 'test') {
      currentCase.testIndex += 1;
      currentTest = { index: currentCase.testIndex };
    } else if (currentTest && name === 'op') {
      const attrs = {};
      for (const [k, v] of Object.entries(tag.attributes)) {
        attrs[k.toLowerCase()] = String(v);
      }
      currentOp = { attrs, text: '' };
    }
  });

  parser.on('text', chunk => {
    const top = stack[stack.length - 1];
    if (currentOp && top === 'op') {
      currentOp.text += chunk;
    } else if (top === 'geometryoperation' || (currentCase && (top === 'a' || top === 'b'))) {
      textBuf += chunk;
    }
  });

  parser.on('cdata', chunk => {
    const top = stack[stack.length - 1];
    if (currentOp && top === 'op') {
      currentOp.text += chunk;
    } else if (top === 'geometryoperation' || (currentCase && (top === 'a' || top === 'b'))) {
      textBuf += chunk;
    }
  });

  parser.on('closetag', tag => {
    const name = tag.name.toLowerCase();
    stack.pop();
    if (name === 'geometryoperation') {
      if (textBuf.toLowerCase().includes('prepared')) prepared = true;
      textBuf = '';
    } else if (currentCase && name === 'a') {
      currentCase.a = textBuf.trim();
      textBuf = '';
    } else if (currentCase && name === 'b') {
      currentCase.b = textBuf.trim();
      textBuf = '';
    } else if (currentOp && name === 'op') {
      const attrs = currentOp.attrs;
      const opName = (attrs.name ?? '').trim().toLowerCase();
      const expectedText = currentOp.text.trim();
      currentOp = null;
      if (!opName || currentCase.a === null) return;

      const arg1 = (attrs.arg1 ?? '').trim().toUpperCase();
      const arg2 = (attrs.arg2 ?? '').trim();
      const arg2Upper = arg2.toUpperCase();
      const arg3 = (attrs.arg3 ?? '').trim();
      const arg4 = (attrs.arg4 ?? '').trim();

      let a = currentCase.a;
      let b = currentCase.b;
      if (arg1 === 'B') {
        a = currentCase.b;
        b = currentCase.a;
      }
      if (a === null) return;

      const params = {};
      if (opName === 'relate') {
        params.pattern = arg3;
      } else if (opName === 'equalsexact') {
        if (arg3) params.tolerance = Number(arg3);
      } else if (opName === 'intersectionsr' || opName === 'differencesr' || opName === 'symdifferencesr') {
        params.scale = arg3 ? Number(arg3) : 1.0;
      } else if (opName === 'unionsr') {
        if ((arg2Upper === 'B' || arg2Upper === 'A') && b !== null) {
          params.scale = arg3 ? Number(arg3) : 1.0;
        } else {
          params.scale = arg2 ? Number(arg2) : 1.0;
        }
      } else if (opName === 'densify' || opName === 'simplifydp' || opName === 'simplifytp') {
        params.tolerance = Number(arg2);
      } else if (opName === 'iswithindistance') {
        params.distance = Number(arg3);
      } else if (opName === 'buffer' || opName === 'buffermitredjoin') {
        params.distance = Number(arg2);
        if (arg3) params.quadrantSegments = Number.parseInt(arg3, 10);
      } else if (opName === 'buffersinglesided') {
        params.distance = Number(arg2);
        if (arg3) params.quadrantSegments = Number.parseInt(arg3, 10);
        params.leftSide = arg4.toLowerCase() !== 'right';
      } else if (opName === 'areatest') {
        params.toleratedDiff = Number(expectedText);
      }

      const needsB = !UNARY_XML_OPS.has(opName);
      const isUnaryUnion = (opName === 'union' || opName === 'unionng' || opName === 'unionsr') &&
        ((arg2Upper !== 'B' && arg2Upper !== 'A') || b === null);

      const req = {
        id: `${suiteId}:${relativeFile}:c${currentCase.index}:t${currentTest.index}`,
        op: opName,
        a,
        formatA: 'auto',
        precision,
        prepared,
        checkValidOutput: true,
        params,
      };
      if (needsB && !isUnaryUnion && b !== null) {
        req.b = b;
        req.formatB = 'auto';
      }
      requests.push({ req, xmlExpected: expectedText });
    } else if (name === 'test') {
      currentTest = null;
    } else if (name === 'case') {
      currentCase = null;
    }
  });

  parser.write(xmlText).close();
  return requests;
}

async function walkXml(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walkXml(full));
    else if (entry.isFile() && entry.name.endsWith('.xml')) out.push(full);
  }
  return out;
}

function classifyGeneralXml(name) {
  if (/Overlay|UnaryUnion/i.test(name)) return 'xml-general-overlay';
  if (/Relate|Intersects|Prepared|RectanglePredicate|EqualsExact|Simple|WithinDistance/i.test(name)) {
    return 'xml-general-predicates';
  }
  return 'xml-general-buffer-construct';
}

export async function discoverXmlSuites(sourceDir) {
  const root = join(sourceDir, 'tests', 'xmltester', 'tests');
  const buckets = new Map([
    ['xml-general-overlay', []],
    ['xml-general-predicates', []],
    ['xml-general-buffer-construct', []],
    ['xml-validate-relate', []],
    ['xml-issue-regressions', []],
    ['xml-misc', []],
    ['xml-robust', []],
  ]);

  const dirs = [
    ['general', null],
    ['validate', 'xml-validate-relate'],
    ['issue', 'xml-issue-regressions'],
    ['misc', 'xml-misc'],
    ['robust', 'xml-robust'],
  ];

  for (const [sub, fixedSuite] of dirs) {
    const files = await walkXml(join(root, sub));
    for (const file of files) {
      const rel = relative(root, file).split(sep).join('/');
      const suite = fixedSuite ?? classifyGeneralXml(rel);
      const xml = await readFile(file, 'utf8');
      const parsed = parseXmlTestFile(xml, suite, rel);
      buckets.get(suite).push(...parsed);
    }
  }
  return buckets;
}

function item(suite, name, op, rest = {}) {
  return { id: `${suite}:${name}`, op, ...rest };
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildWavyPolygonWkt(vertices, cx, cy, baseRadius, amp, freq, holes = []) {
  const ring = (n, x0, y0, r, a, f, reverse) => {
    const pts = [];
    for (let i = 0; i < n; i += 1) {
      const idx = reverse ? n - i : i;
      const theta = (2 * Math.PI * idx) / n;
      const rad = r + a * Math.sin(f * theta);
      const x = Number((x0 + rad * Math.cos(theta)).toFixed(4));
      const y = Number((y0 + rad * Math.sin(theta)).toFixed(4));
      pts.push(`${x} ${y}`);
    }
    pts.push(pts[0]);
    return `(${pts.join(', ')})`;
  };
  const rings = [ring(vertices, cx, cy, baseRadius, amp, freq, false)];
  for (const h of holes) {
    rings.push(ring(h.n, h.x, h.y, h.r, h.a, h.f, true));
  }
  return `POLYGON (${rings.join(', ')})`;
}

function buildGridCoverageWkt(nx, ny, overlap = 0) {
  const polys = [];
  for (let ix = 0; ix < nx; ix += 1) {
    for (let iy = 0; iy < ny; iy += 1) {
      const x0 = ix * 10;
      const y0 = iy * 10;
      const x1 = (ix + 1) * 10 + (ix + 1 < nx ? overlap : 0);
      const y1 = (iy + 1) * 10 + (iy + 1 < ny ? overlap : 0);
      polys.push(`POLYGON ((${x0} ${y0}, ${x1} ${y0}, ${x1} ${y1}, ${x0} ${y1}, ${x0} ${y0}))`);
    }
  }
  return `GEOMETRYCOLLECTION (${polys.join(', ')})`;
}

function buildGridMultiPolygonWkt(nx, ny) {
  const polys = [];
  for (let ix = 0; ix < nx; ix += 1) {
    for (let iy = 0; iy < ny; iy += 1) {
      const x0 = ix * 10;
      const y0 = iy * 10;
      const x1 = (ix + 1) * 10;
      const y1 = (iy + 1) * 10;
      polys.push(`((${x0} ${y0}, ${x1} ${y0}, ${x1} ${y1}, ${x0} ${y1}, ${x0} ${y0}))`);
    }
  }
  return `MULTIPOLYGON (${polys.join(', ')})`;
}

function buildScalingSuite() {
  const rng = mulberry32(20250315);
  const treeGeoms = [];
  for (let i = 0; i < 5000; i += 1) {
    const x = Number((rng() * 1000).toFixed(3));
    const y = Number((rng() * 1000).toFixed(3));
    const w = Number((1 + rng() * 15).toFixed(3));
    const h = Number((1 + rng() * 15).toFixed(3));
    treeGeoms.push(`POLYGON ((${x} ${y}, ${Number((x + w).toFixed(3))} ${y}, ${Number((x + w).toFixed(3))} ${Number((y + h).toFixed(3))}, ${x} ${Number((y + h).toFixed(3))}, ${x} ${y}))`);
  }
  const treeQueries = [];
  for (let i = 0; i < 500; i += 1) {
    const x = Number((rng() * 950).toFixed(3));
    const y = Number((rng() * 950).toFixed(3));
    treeQueries.push(`POLYGON ((${x} ${y}, ${Number((x + 50).toFixed(3))} ${y}, ${Number((x + 50).toFixed(3))} ${Number((y + 50).toFixed(3))}, ${x} ${Number((y + 50).toFixed(3))}, ${x} ${y}))`);
  }
  const treeNearest = [];
  for (let i = 0; i < 100; i += 1) {
    const x = Number((rng() * 1000).toFixed(3));
    const y = Number((rng() * 1000).toFixed(3));
    treeNearest.push(`POINT (${x} ${y})`);
  }
  const treeRemoves = [];
  for (let i = 0; i < 500; i += 1) {
    treeRemoves.push(i * 10);
  }

  const bigPolyWith5Holes = buildWavyPolygonWkt(1600, 500, 500, 400, 25, 11, [
    { n: 80, x: 350, y: 350, r: 45, a: 4, f: 5 },
    { n: 80, x: 650, y: 350, r: 45, a: 4, f: 5 },
    { n: 80, x: 350, y: 650, r: 45, a: 4, f: 5 },
    { n: 80, x: 650, y: 650, r: 45, a: 4, f: 5 },
    { n: 80, x: 500, y: 500, r: 50, a: 5, f: 7 },
  ]);

  const preparedBatchGeoms = [];
  const preparedBatchXy = [];
  for (let i = 0; i < 1000; i += 1) {
    const x = Number((rng() * 1000).toFixed(3));
    const y = Number((rng() * 1000).toFixed(3));
    preparedBatchXy.push([x, y]);
    if (i % 4 === 0) {
      preparedBatchGeoms.push(`LINESTRING (${x} ${y}, ${Number((x + 30).toFixed(3))} ${Number((y + 20).toFixed(3))})`);
    } else if (i % 4 === 1) {
      preparedBatchGeoms.push(`POLYGON ((${x} ${y}, ${Number((x + 15).toFixed(3))} ${y}, ${Number((x + 15).toFixed(3))} ${Number((y + 15).toFixed(3))}, ${x} ${Number((y + 15).toFixed(3))}, ${x} ${y}))`);
    } else {
      preparedBatchGeoms.push(`POINT (${x} ${y})`);
    }
  }

  const wavyPoly1000 = buildWavyPolygonWkt(1000, 0, 0, 100, 12, 17);
  const gridMultiPoly = buildGridMultiPolygonWkt(20, 20);
  const gridValidCoverage = buildGridCoverageWkt(20, 20, 0);
  const gridOverlapCoverage = buildGridCoverageWkt(12, 12, 0.2);

  const pts1500 = [];
  const gcPts1500 = [];
  for (let i = 0; i < 1500; i += 1) {
    const cluster = i % 15;
    const bx = (cluster % 5) * 40;
    const by = Math.floor(cluster / 5) * 40;
    const x = Number((bx + rng() * 12).toFixed(3));
    const y = Number((by + rng() * 12).toFixed(3));
    pts1500.push(`(${x} ${y})`);
    gcPts1500.push(`POINT (${x} ${y})`);
  }
  const multiPoint1500 = `MULTIPOINT (${pts1500.join(', ')})`;
  const gcPoint1500 = `GEOMETRYCOLLECTION (${gcPts1500.join(', ')})`;

  return [
    item('scaling-and-stress', 'strtree-5000-query-remove', 'strtree_scenario', {
      geoms: treeGeoms,
      params: { nodeCapacity: 10, removes: treeRemoves, queries: treeQueries },
    }),
    item('scaling-and-stress', 'strtree-5000-nearest', 'strtree_scenario', {
      geoms: treeGeoms,
      params: { nodeCapacity: 10, nearestQueries: treeNearest },
    }),
    item('scaling-and-stress', 'prepared-2000v-5holes-batch-1000', 'prepared_batch', {
      a: bigPolyWith5Holes,
      params: { queries: preparedBatchGeoms, xyQueries: preparedBatchXy },
    }),
    item('scaling-and-stress', 'prepared-2000v-5holes-interior', 'prepared_suite', {
      a: bigPolyWith5Holes,
      b: 'POINT (500 250)',
      params: { x: 500, y: 250, distance: 10.0, pattern: '0F2FF1FF2' },
    }),
    item('scaling-and-stress', 'prepared-2000v-5holes-in-hole', 'prepared_suite', {
      a: bigPolyWith5Holes,
      b: 'POINT (500 500)',
      params: { x: 500, y: 500, distance: 60.0, pattern: 'FF2FF10F2' },
    }),
    item('scaling-and-stress', 'prepared-2000v-5holes-crossing-line', 'prepared_suite', {
      a: bigPolyWith5Holes,
      b: 'LINESTRING (0 500, 1000 500)',
      params: { x: 200, y: 500, distance: 0.0, pattern: '1020F1102' },
    }),
    item('scaling-and-stress', 'prepared-2000v-5holes-overlap-poly', 'prepared_suite', {
      a: bigPolyWith5Holes,
      b: 'POLYGON ((480 480, 950 480, 950 950, 480 950, 480 480))',
      params: { x: 600, y: 600, distance: 0.0, pattern: '212101212' },
    }),
    item('scaling-and-stress', 'grid-400-union-cascaded', 'union_cascaded', { a: gridMultiPoly, checkValidOutput: true }),
    item('scaling-and-stress', 'grid-400-coverage-union', 'coverage_union', { a: gridValidCoverage, checkValidOutput: true }),
    item('scaling-and-stress', 'grid-400-coverage-simplify', 'coverage_simplify_vw', { a: gridValidCoverage, params: { tolerance: 0.5, preserveBoundary: false }, checkValidOutput: true }),
    item('scaling-and-stress', 'grid-144-coverage-clean', 'coverage_clean', { a: gridOverlapCoverage, params: { snappingDistance: 0.0, gapMaximumWidth: 0.0, overlapMergeStrategy: 'longest_border' }, checkValidOutput: true }),
    item('scaling-and-stress', 'points-1500-delaunay', 'delaunay_triangulation', { a: multiPoint1500, params: { tolerance: 0.0, onlyEdges: false }, checkValidOutput: true }),
    item('scaling-and-stress', 'points-1500-voronoi', 'voronoi_diagram', { a: multiPoint1500, b: 'POLYGON ((-10 -10, 220 -10, 220 140, -10 140, -10 -10))', params: { tolerance: 0.0, onlyEdges: false }, checkValidOutput: true }),
    item('scaling-and-stress', 'points-1500-dbscan', 'cluster_dbscan', { a: gcPoint1500, params: { eps: 4.5, minPoints: 4 } }),
    item('scaling-and-stress', 'poly-1000v-distance-indexed', 'distance_indexed', { a: wavyPoly1000, b: 'POLYGON ((150 -20, 180 -20, 180 20, 150 20, 150 -20))' }),
    item('scaling-and-stress', 'poly-1000v-buffer', 'buffer_params', { a: wavyPoly1000, params: { distance: 5.0, quadrantSegments: 8 }, checkValidOutput: true }),
    item('scaling-and-stress', 'poly-1000v-simplifytp', 'simplifytp', { a: wavyPoly1000, params: { tolerance: 1.5 }, checkValidOutput: true }),
    item('scaling-and-stress', 'poly-1000v-make-valid', 'make_valid_params', { a: wavyPoly1000, params: { method: 'structure', keepCollapsed: false } }),
  ];
}

export function buildCapiSuites() {
  const ioCases = [
    item('capi-io-dimensions', 'wkt-point-2d', 'wkt_roundtrip', { a: 'POINT (1.25 -2.5)', params: { trim: true, roundingPrecision: 16 } }),
    item('capi-io-dimensions', 'wkt-point-z-iso', 'wkt_roundtrip', { a: 'POINT Z (1 2 3.5)', params: { outputDim: 3, old3d: false, trim: true } }),
    item('capi-io-dimensions', 'wkt-point-z-old3d', 'wkt_roundtrip', { a: 'POINT Z (1 2 3.5)', params: { outputDim: 3, old3d: true, trim: true } }),
    item('capi-io-dimensions', 'wkt-point-m', 'wkt_roundtrip', { a: 'POINT M (1 2 4.25)', params: { outputDim: 3, trim: true } }),
    item('capi-io-dimensions', 'wkt-point-zm', 'wkt_roundtrip', { a: 'POINT ZM (1 2 3 4)', params: { outputDim: 4, trim: true } }),
    item('capi-io-dimensions', 'wkt-linestring-zm', 'wkt_roundtrip', { a: 'LINESTRING ZM (0 0 1 10, 5 5 2 20, 10 0 3 30)', params: { outputDim: 4, trim: true } }),
    item('capi-io-dimensions', 'wkt-polygon-hole', 'wkt_roundtrip', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (2 2, 2 8, 8 8, 8 2, 2 2))', params: { trim: true } }),
    item('capi-io-dimensions', 'wkt-rounding-2-pad', 'wkt_roundtrip', { a: 'POINT (1.2 9)', params: { roundingPrecision: 2, trim: false } }),
    item('capi-io-dimensions', 'wkt-rounding-2-trim', 'wkt_roundtrip', { a: 'POINT (1.23456789 9.87654321)', params: { roundingPrecision: 2, trim: true } }),
    item('capi-io-dimensions', 'wkt-fix-structure-unclosed', 'wkt_roundtrip', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10))', params: { fixStructure: true, trim: true } }),
    item('capi-io-dimensions', 'wkt-empty-point', 'wkt_roundtrip', { a: 'POINT EMPTY', params: { trim: true } }),
    item('capi-io-dimensions', 'wkt-empty-linestring-z', 'wkt_roundtrip', { a: 'LINESTRING Z EMPTY', params: { outputDim: 3, trim: true } }),
    item('capi-io-dimensions', 'wkt-empty-polygon-zm', 'wkt_roundtrip', { a: 'POLYGON ZM EMPTY', params: { outputDim: 4, trim: true } }),
    item('capi-io-dimensions', 'wkt-empty-multipoint', 'wkt_roundtrip', { a: 'MULTIPOINT EMPTY', params: { trim: true } }),
    item('capi-io-dimensions', 'wkt-empty-collection', 'wkt_roundtrip', { a: 'GEOMETRYCOLLECTION EMPTY', params: { trim: true } }),
    item('capi-io-dimensions', 'wkt-circularstring', 'wkt_roundtrip', { a: 'CIRCULARSTRING (0 0, 1 1, 2 0)', params: { trim: true } }),
    item('capi-io-dimensions', 'wkt-compoundcurve', 'wkt_roundtrip', { a: 'COMPOUNDCURVE (CIRCULARSTRING (0 0, 1 1, 2 0), (2 0, 4 0))', params: { trim: true } }),
    item('capi-io-dimensions', 'wkt-curvepolygon', 'wkt_roundtrip', { a: 'CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0))', params: { trim: true } }),
    item('capi-io-dimensions', 'wkt-multicurve', 'wkt_roundtrip', { a: 'MULTICURVE ((0 0, 5 5), CIRCULARSTRING (4 0, 4 4, 8 4))', params: { trim: true } }),
    item('capi-io-dimensions', 'wkt-multisurface', 'wkt_roundtrip', { a: 'MULTISURFACE (CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0)), ((10 10, 14 10, 14 14, 10 14, 10 10)))', params: { trim: true } }),
    item('capi-io-dimensions', 'wkb-ndr-iso-2d', 'wkb_roundtrip', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (2 2, 2 8, 8 8, 8 2, 2 2))', params: { byteOrder: 1, flavor: 2, outputDim: 2 } }),
    item('capi-io-dimensions', 'wkb-xdr-iso-2d', 'wkb_roundtrip', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (2 2, 2 8, 8 8, 8 2, 2 2))', params: { byteOrder: 0, flavor: 2, outputDim: 2 } }),
    item('capi-io-dimensions', 'wkb-ndr-ewkb-srid-z', 'wkb_roundtrip', { a: 'LINESTRING Z (0 0 10, 5 5 20, 10 0 30)', params: { byteOrder: 1, flavor: 1, includeSrid: true, srid: 4326, outputDim: 3 } }),
    item('capi-io-dimensions', 'wkb-xdr-ewkb-srid-zm', 'wkb_roundtrip', { a: 'POINT ZM (-122.4194 37.7749 15.5 100.25)', params: { byteOrder: 0, flavor: 1, includeSrid: true, srid: 3857, outputDim: 4 } }),
    item('capi-io-dimensions', 'wkb-ndr-iso-m', 'wkb_roundtrip', { a: 'LINESTRING M (0 0 1, 10 10 2)', params: { byteOrder: 1, flavor: 2, outputDim: 3 } }),
    item('capi-io-dimensions', 'wkb-ndr-iso-zm', 'wkb_roundtrip', { a: 'MULTIPOINT ZM ((1 2 3 4), (5 6 7 8))', params: { byteOrder: 1, flavor: 2, outputDim: 4 } }),
    item('capi-io-dimensions', 'wkb-curved-compound', 'wkb_roundtrip', { a: 'COMPOUNDCURVE (CIRCULARSTRING (0 0, 1 1, 2 0), (2 0, 4 0))', params: { byteOrder: 1, flavor: 2, outputDim: 2 } }),
    item('capi-io-dimensions', 'wkb-empty-point', 'wkb_roundtrip', { a: 'POINT EMPTY', params: { byteOrder: 1, flavor: 2, outputDim: 2 } }),
    item('capi-io-dimensions', 'wkb-collection-mixed', 'wkb_roundtrip', { a: 'GEOMETRYCOLLECTION (POINT (1 2), LINESTRING (0 0, 1 1), POLYGON ((0 0, 2 0, 2 2, 0 2, 0 0)))', params: { byteOrder: 1, flavor: 1, includeSrid: true, srid: 4326, outputDim: 2 } }),
    item('capi-io-dimensions', 'geojson-point-2d', 'geojson_roundtrip', { a: 'POINT (10.5 -20.25)', params: { outputDim: 2 } }),
    item('capi-io-dimensions', 'geojson-linestring-3d', 'geojson_roundtrip', { a: 'LINESTRING Z (0 0 1, 5 5 2, 10 0 3)', params: { outputDim: 3 } }),
    item('capi-io-dimensions', 'geojson-polygon-hole', 'geojson_roundtrip', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (2 2, 2 8, 8 8, 8 2, 2 2))', params: { outputDim: 2, indent: 2 } }),
    item('capi-io-dimensions', 'geojson-collection', 'geojson_roundtrip', { a: 'GEOMETRYCOLLECTION (POINT (1 2), MULTILINESTRING ((0 0, 1 1), (2 2, 3 3)))', params: { outputDim: 2 } }),
    item('capi-io-dimensions', 'geojson-read-direct', 'geojson_roundtrip', { a: '{"type":"MultiPolygon","coordinates":[[[[0,0],[4,0],[4,4],[0,4],[0,0]],[[1,1],[1,3],[3,3],[3,1],[1,1]]]]}', formatA: 'geojson', params: { outputDim: 2 } }),
    item('capi-io-dimensions', 'info-polygon-zm-srid', 'geom_info', { a: 'POLYGON ZM ((0 0 1 2, 10 0 1 2, 10 10 1 2, 0 10 1 2, 0 0 1 2), (2 2 1 2, 2 4 1 2, 4 4 1 2, 4 2 1 2, 2 2 1 2))', params: { sridA: 4326 } }),
    item('capi-io-dimensions', 'info-ccw-ring', 'geom_info', { a: 'LINESTRING (0 0, 10 0, 10 10, 0 10, 0 0)' }),
    item('capi-io-dimensions', 'info-cw-ring', 'geom_info', { a: 'LINESTRING (0 0, 0 10, 10 10, 10 0, 0 0)' }),
    item('capi-io-dimensions', 'info-curvepolygon', 'geom_info', { a: 'CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0))' }),
    item('capi-io-dimensions', 'info-empty-polygon', 'geom_info', { a: 'POLYGON EMPTY' }),
    item('capi-io-dimensions', 'envelope-poly', 'envelope', { a: 'POLYGON ((1 2, 5 1, 8 9, 2 7, 1 2))' }),
    item('capi-io-dimensions', 'normalize-multipoly', 'normalize', { a: 'MULTIPOLYGON (((10 10, 10 20, 20 20, 20 10, 10 10)), ((0 0, 5 0, 5 5, 0 5, 0 0), (1 1, 2 1, 2 2, 1 2, 1 1)))' }),
    item('capi-io-dimensions', 'reverse-linestring-z', 'reverse', { a: 'LINESTRING Z (0 0 1, 5 5 2, 10 0 3)' }),
    item('capi-io-dimensions', 'orient-polygons-cw', 'orient_polygons', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (2 2, 8 2, 8 8, 2 8, 2 2))', params: { exteriorCw: true } }),
    item('capi-io-dimensions', 'orient-polygons-ccw', 'orient_polygons', { a: 'POLYGON ((0 0, 0 10, 10 10, 10 0, 0 0), (2 2, 2 8, 8 8, 8 2, 2 2))', params: { exteriorCw: false } }),
    item('capi-io-dimensions', 'extract-unique-points', 'extract_unique_points', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (0 0, 5 0, 5 5, 0 5, 0 0))' }),
    item('capi-io-dimensions', 'remove-repeated-points', 'remove_repeated_points', { a: 'LINESTRING (0 0, 0 0, 1 0, 1.01 0, 5 0, 5 0)', params: { tolerance: 0.05 } }),
    item('capi-io-dimensions', 'transform-xy', 'transform_xy', { a: 'POLYGON ((0 0, 2 0, 2 3, 0 3, 0 0))', params: { ax: 2, bx: 10, cy: -1, dy: 5 } }),
    item('capi-io-dimensions', 'transform-xyz', 'transform_xyz', { a: 'LINESTRING Z (1 2 3, 4 5 6)', params: { ax: 2, bx: 1, cy: 3, dy: -2, ez: 0.5, fz: 10 } }),
    item('capi-io-dimensions', 'equals-exact-tol-pass', 'equals_exact', { a: 'LINESTRING (0 0, 10 10)', b: 'LINESTRING (0 0, 10.0001 9.9999)', params: { tolerance: 0.001 } }),
    item('capi-io-dimensions', 'equals-exact-tol-fail', 'equals_exact', { a: 'LINESTRING (0 0, 10 10)', b: 'LINESTRING (0 0, 10.01 10)', params: { tolerance: 0.001 } }),
    item('capi-io-dimensions', 'equals-identical-z-diff', 'equals_identical', { a: 'POINT Z (1 2 3)', b: 'POINT Z (1 2 4)' }),
    item('capi-io-dimensions', 'equals-identical-nan-z', 'equals_identical', { a: 'POINT Z (1 2 NaN)', b: 'POINT Z (1 2 NaN)' }),
  ];

  const polyWithHole = 'POLYGON ((0 0, 20 0, 20 20, 0 20, 0 0), (5 5, 5 15, 15 15, 15 5, 5 5))';
  const multiPoly = 'MULTIPOLYGON (((0 0, 10 0, 10 10, 0 10, 0 0)), ((20 0, 30 0, 30 10, 20 10, 20 0)))';
  const selfTouchLines = 'MULTILINESTRING ((0 0, 10 0), (10 0, 10 10), (10 0, 20 0))';
  const ringLine = 'LINESTRING (0 0, 10 0, 10 10, 0 10, 0 0)';

  const predicateCases = [
    item('capi-predicates-prepared', 'relate-matrix-poly-overlap', 'relate_matrix', { a: polyWithHole, b: 'POLYGON ((10 10, 25 10, 25 25, 10 25, 10 10))' }),
    item('capi-predicates-prepared', 'relate-matrix-poly-in-hole', 'relate_matrix', { a: polyWithHole, b: 'POLYGON ((7 7, 13 7, 13 13, 7 13, 7 7))' }),
    item('capi-predicates-prepared', 'relate-matrix-line-cross-ring', 'relate_matrix', { a: ringLine, b: 'LINESTRING (-5 5, 15 5)' }),
    item('capi-predicates-prepared', 'relate-bnr-mod2-ring-point', 'relate_boundary_node_rule', { a: ringLine, b: 'POINT (0 0)', params: { rule: 'mod2' } }),
    item('capi-predicates-prepared', 'relate-bnr-endpoint-ring-point', 'relate_boundary_node_rule', { a: ringLine, b: 'POINT (0 0)', params: { rule: 'endpoint' } }),
    item('capi-predicates-prepared', 'relate-bnr-multivalent-t-junction', 'relate_boundary_node_rule', { a: selfTouchLines, b: 'POINT (10 0)', params: { rule: 'multivalent_endpoint' } }),
    item('capi-predicates-prepared', 'relate-bnr-monovalent-t-junction', 'relate_boundary_node_rule', { a: selfTouchLines, b: 'POINT (10 0)', params: { rule: 'monovalent_endpoint' } }),
    item('capi-predicates-prepared', 'relate-bnr-ogc-t-junction', 'relate_boundary_node_rule', { a: selfTouchLines, b: 'POINT (10 0)', params: { rule: 'ogc' } }),
    item('capi-predicates-prepared', 'relate-pattern-match-true', 'relate_pattern_match', { params: { mat: '212101212', pat: 'T*T***T**' } }),
    item('capi-predicates-prepared', 'relate-pattern-match-false', 'relate_pattern_match', { params: { mat: 'FF2FF1212', pat: 'T********' } }),
    item('capi-predicates-prepared', 'prep-poly-hole-interior-pt', 'prepared_suite', { a: polyWithHole, b: 'POINT (2 2)', params: { x: 2, y: 2, distance: 0.5, pattern: '0F2FF1FF2' } }),
    item('capi-predicates-prepared', 'prep-poly-hole-in-hole-pt', 'prepared_suite', { a: polyWithHole, b: 'POINT (10 10)', params: { x: 10, y: 10, distance: 6.0, pattern: 'FF2FF10F2' } }),
    item('capi-predicates-prepared', 'prep-poly-hole-boundary-pt', 'prepared_suite', { a: polyWithHole, b: 'POINT (5 10)', params: { x: 5, y: 10, distance: 0.0, pattern: 'F02FF1FF2' } }),
    item('capi-predicates-prepared', 'prep-poly-hole-crossing-line', 'prepared_suite', { a: polyWithHole, b: 'LINESTRING (-2 10, 22 10)', params: { x: 18, y: 10, distance: 0.0, pattern: '1020F1102' } }),
    item('capi-predicates-prepared', 'prep-poly-hole-inner-poly', 'prepared_suite', { a: polyWithHole, b: 'POLYGON ((1 1, 4 1, 4 4, 1 4, 1 1))', params: { x: 2, y: 2, distance: 0.0, pattern: '212FF1FF2' } }),
    item('capi-predicates-prepared', 'prep-poly-within-and-coveredby', 'prepared_suite', { a: 'POLYGON ((2 2, 4 2, 4 4, 2 4, 2 2))', b: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', params: { x: 3, y: 3, distance: 0.0, pattern: '2FF1FF212' } }),
    item('capi-predicates-prepared', 'prep-poly-contains-not-properly', 'prepared_suite', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', b: 'POLYGON ((0 0, 5 0, 5 5, 0 5, 0 0))', params: { x: 2, y: 2, distance: 0.0, pattern: '212F11FF2' } }),
    item('capi-predicates-prepared', 'prep-poly-hole-touch-poly', 'prepared_suite', { a: polyWithHole, b: 'POLYGON ((20 0, 30 0, 30 10, 20 10, 20 0))', params: { x: 20, y: 5, distance: 0.0, pattern: 'FF2F11212' } }),
    item('capi-predicates-prepared', 'prep-poly-hole-disjoint-poly', 'prepared_suite', { a: polyWithHole, b: 'POLYGON ((25 0, 35 0, 35 10, 25 10, 25 0))', params: { x: 30, y: 5, distance: 4.9, pattern: 'FF2FF1212' } }),
    item('capi-predicates-prepared', 'prep-poly-hole-disjoint-within', 'prepared_suite', { a: polyWithHole, b: 'POLYGON ((25 0, 35 0, 35 10, 25 10, 25 0))', params: { x: 30, y: 5, distance: 5.1, pattern: 'FF2FF1212' } }),
    item('capi-predicates-prepared', 'prep-multipoly-overlapping', 'prepared_suite', { a: multiPoly, b: 'POLYGON ((8 2, 22 2, 22 8, 8 8, 8 2))', params: { x: 5, y: 5, distance: 0.0, pattern: '212101212' } }),
    item('capi-predicates-prepared', 'prep-multipoly-contained', 'prepared_suite', { a: multiPoly, b: 'MULTIPOINT ((5 5), (25 5))', params: { x: 15, y: 5, distance: 0.0, pattern: '0F2FF1FF2' } }),
    item('capi-predicates-prepared', 'prep-line-vs-line-cross', 'prepared_suite', { a: 'LINESTRING (0 0, 10 10, 20 0)', b: 'LINESTRING (0 10, 10 0, 20 10)', params: { x: 5, y: 5, distance: 0.0, pattern: '0F1FF0102' } }),
    item('capi-predicates-prepared', 'prep-line-vs-line-overlap', 'prepared_suite', { a: 'LINESTRING (0 0, 10 0, 20 0)', b: 'LINESTRING (5 0, 15 0)', params: { x: 10, y: 0, distance: 0.0, pattern: '101FF0FF2' } }),
    item('capi-predicates-prepared', 'prep-collection-vs-poly', 'prepared_suite', { a: 'GEOMETRYCOLLECTION (POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0)), LINESTRING (10 5, 20 5), POINT (25 5))', b: 'POLYGON ((5 5, 15 5, 15 15, 5 15, 5 5))', params: { x: 25, y: 5, distance: 1.0, pattern: 'T********' } }),
    item('capi-predicates-prepared', 'prep-empty-a', 'prepared_suite', { a: 'POLYGON EMPTY', b: 'POINT (1 1)', params: { x: 1, y: 1, distance: 1.0, pattern: 'FFFFFFFF2' } }),
    item('capi-predicates-prepared', 'prep-empty-b', 'prepared_suite', { a: polyWithHole, b: 'LINESTRING EMPTY', params: { x: 1, y: 1, distance: 1.0, pattern: 'FF2FF1FF2' } }),
  ];

  const overlayCases = [
    item('capi-overlay-precision-grid', 'intersection-prec', 'intersection_prec', { a: 'POLYGON ((0 0, 10.3 0, 10.3 10.7, 0 10.7, 0 0))', b: 'POLYGON ((5.2 5.4, 15 5.4, 15 15, 5.2 15, 5.2 5.4))', params: { gridSize: 0.5 }, checkValidOutput: true }),
    item('capi-overlay-precision-grid', 'union-prec', 'union_prec', { a: 'POLYGON ((0 0, 10.1 0, 10.1 10.1, 0 10.1, 0 0))', b: 'POLYGON ((9.9 0, 20 0, 20 10.1, 9.9 10.1, 9.9 0))', params: { gridSize: 1.0 }, checkValidOutput: true }),
    item('capi-overlay-precision-grid', 'unary-union-prec', 'unary_union_prec', { a: 'MULTIPOLYGON (((0 0, 5.1 0, 5.1 5, 0 5, 0 0)), ((4.9 0, 10 0, 10 5, 4.9 5, 4.9 0)))', params: { gridSize: 0.5 }, checkValidOutput: true }),
    item('capi-overlay-precision-grid', 'difference-prec', 'difference_prec', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', b: 'POLYGON ((2.3 2.3, 7.7 2.3, 7.7 7.7, 2.3 7.7, 2.3 2.3))', params: { gridSize: 0.5 }, checkValidOutput: true }),
    item('capi-overlay-precision-grid', 'symdifference-prec', 'symdifference_prec', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', b: 'POLYGON ((5.2 0, 15.2 0, 15.2 10, 5.2 10, 5.2 0))', params: { gridSize: 1.0 }, checkValidOutput: true }),
    item('capi-overlay-precision-grid', 'union-cascaded', 'union_cascaded', { a: 'MULTIPOLYGON (((0 0, 4 0, 4 4, 0 4, 0 0)), ((3 0, 7 0, 7 4, 3 4, 3 0)), ((6 2, 10 2, 10 6, 6 6, 6 2)))', checkValidOutput: true }),
    item('capi-overlay-precision-grid', 'disjoint-subset-union', 'disjoint_subset_union', { a: 'MULTIPOLYGON (((0 0, 4 0, 4 4, 0 4, 0 0)), ((3 0, 7 0, 7 4, 3 4, 3 0)), ((20 20, 24 20, 24 24, 20 24, 20 20)))', checkValidOutput: true }),
    item('capi-overlay-precision-grid', 'set-precision-valid', 'set_precision', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (5 5, 5.1 5, 5.1 5.1, 5 5.1, 5 5))', params: { gridSize: 1.0, flags: 'valid_output' }, checkValidOutput: true }),
    item('capi-overlay-precision-grid', 'set-precision-no-topo', 'set_precision', { a: 'LINESTRING (0.1 0.2, 1.4 1.6, 1.49 1.51)', params: { gridSize: 1.0, flags: 'no_topo' } }),
    item('capi-overlay-precision-grid', 'set-precision-keep-collapsed', 'set_precision', { a: 'LINESTRING (0.1 0.1, 0.2 0.2)', params: { gridSize: 1.0, flags: 'keep_collapsed' } }),
    item('capi-overlay-precision-grid', 'snap-polygons', 'snap', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', b: 'POLYGON ((10.1 0, 20 0, 20 10, 10.1 10, 10.1 0))', params: { tolerance: 0.2 }, checkValidOutput: true }),
    item('capi-overlay-precision-grid', 'node-crossing-lines', 'node', { a: 'MULTILINESTRING ((0 0, 10 10), (0 10, 10 0), (5 -5, 5 15))' }),
    item('capi-overlay-precision-grid', 'clip-by-rect-poly', 'clip_by_rect', { a: polyWithHole, params: { xmin: 2, ymin: 2, xmax: 18, ymax: 12 }, checkValidOutput: true }),
    item('capi-overlay-precision-grid', 'clip-by-rect-line', 'clip_by_rect', { a: 'LINESTRING (-5 5, 5 5, 15 15, 25 5)', params: { xmin: 0, ymin: 0, xmax: 20, ymax: 10 } }),
    item('capi-overlay-precision-grid', 'subdivide-by-grid-inner', 'subdivide_by_grid', { a: 'POLYGON ((1 1, 9 1, 9 9, 1 9, 1 1))', params: { xmin: 0, ymin: 0, xmax: 10, ymax: 10, nx: 2, ny: 2, includeExterior: false }, checkValidOutput: true }),
    item('capi-overlay-precision-grid', 'subdivide-by-grid-exterior', 'subdivide_by_grid', { a: 'POLYGON ((-2 2, 12 2, 12 8, -2 8, -2 2))', params: { xmin: 0, ymin: 0, xmax: 10, ymax: 10, nx: 2, ny: 2, includeExterior: true }, checkValidOutput: true }),
    item('capi-overlay-precision-grid', 'grid-intersection-fractions-poly', 'grid_intersection_fractions', { a: 'POLYGON ((0 0, 5 0, 5 10, 0 10, 0 0))', params: { xmin: 0, ymin: 0, xmax: 10, ymax: 10, nx: 2, ny: 2 } }),
    item('capi-overlay-precision-grid', 'grid-intersection-fractions-diag', 'grid_intersection_fractions', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 0))', params: { xmin: 0, ymin: 0, xmax: 10, ymax: 10, nx: 2, ny: 2 } }),
    item('capi-overlay-precision-grid', 'shared-paths-mixed-dir', 'shared_paths', { a: 'MULTILINESTRING ((0 0, 10 0), (20 0, 30 0))', b: 'MULTILINESTRING ((0 0, 10 0), (30 0, 20 0))' }),
    item('capi-overlay-precision-grid', 'line-merge-directed', 'line_merge_directed', { a: 'MULTILINESTRING ((0 0, 5 0), (5 0, 10 0), (15 0, 10 0))' }),
    item('capi-overlay-precision-grid', 'polygonize-valid-nested', 'polygonize_valid', { a: 'MULTILINESTRING ((0 0, 10 0, 10 10, 0 10, 0 0), (2 2, 8 2, 8 8, 2 8, 2 2))', checkValidOutput: true }),
    item('capi-overlay-precision-grid', 'polygonize-full-cuts-dangles', 'polygonize_full', {
      a: 'MULTILINESTRING ((0 0, 10 0, 10 10, 0 10, 0 0), (2 2, 4 2, 4 4, 2 4, 2 2), (0 0, 2 2), (10 10, 15 15), (20 0, 25 5, 25 0, 20 5, 20 0))',
    }),
    item('capi-overlay-precision-grid', 'split-poly-by-line', 'split', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', b: 'LINESTRING (-1 5, 11 5)', checkValidOutput: true }),
    item('capi-overlay-precision-grid', 'split-line-by-point', 'split', { a: 'LINESTRING (0 0, 10 0)', b: 'POINT (4 0)' }),
  ];

  const bufferCurveDistanceCases = [
    item('capi-buffer-curves-distance', 'buffer-round-pos', 'buffer_params', { a: 'LINESTRING (0 0, 10 0, 10 10)', params: { distance: 2.0, capStyle: 'round', joinStyle: 'round', quadrantSegments: 8 }, checkValidOutput: true }),
    item('capi-buffer-curves-distance', 'buffer-flat-mitre', 'buffer_params', { a: 'LINESTRING (0 0, 10 0, 10 10)', params: { distance: 2.0, capStyle: 'flat', joinStyle: 'mitre', mitreLimit: 5.0, quadrantSegments: 8 }, checkValidOutput: true }),
    item('capi-buffer-curves-distance', 'buffer-square-bevel', 'buffer_params', { a: 'LINESTRING (0 0, 10 0, 10 10)', params: { distance: 2.0, capStyle: 'square', joinStyle: 'bevel', quadrantSegments: 8 }, checkValidOutput: true }),
    item('capi-buffer-curves-distance', 'buffer-negative-erode', 'buffer_params', { a: 'POLYGON ((0 0, 20 0, 20 20, 0 20, 0 0))', params: { distance: -3.0, joinStyle: 'mitre', mitreLimit: 5.0 }, checkValidOutput: true }),
    item('capi-buffer-curves-distance', 'buffer-negative-collapse', 'buffer_params', { a: 'POLYGON ((0 0, 4 0, 4 4, 0 4, 0 0))', params: { distance: -3.0 }, checkValidOutput: true }),
    item('capi-buffer-curves-distance', 'buffer-zero-clean', 'buffer_params', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', params: { distance: 0.0 }, checkValidOutput: true }),
    item('capi-buffer-curves-distance', 'buffer-single-sided-left', 'buffer_params', { a: 'LINESTRING (0 0, 10 0, 10 10)', params: { distance: 2.0, singleSided: true, joinStyle: 'round', quadrantSegments: 8 }, checkValidOutput: true }),
    item('capi-buffer-curves-distance', 'buffer-single-sided-right', 'buffer_params', { a: 'LINESTRING (0 0, 10 0, 10 10)', params: { distance: -2.0, singleSided: true, joinStyle: 'mitre', mitreLimit: 5.0 }, checkValidOutput: true }),
    item('capi-buffer-curves-distance', 'offset-curve-left', 'offset_curve', { a: 'LINESTRING (0 0, 10 0, 10 10)', params: { width: 2.0, quadrantSegments: 8, joinStyle: 'round', mitreLimit: 5.0 } }),
    item('capi-buffer-curves-distance', 'offset-curve-right-mitre', 'offset_curve', { a: 'LINESTRING (0 0, 10 0, 10 10)', params: { width: -2.0, quadrantSegments: 8, joinStyle: 'mitre', mitreLimit: 5.0 } }),
    item('capi-buffer-curves-distance', 'curve-to-line-step', 'curve_to_line', { a: 'CIRCULARSTRING (0 0, 100 100, 200 0)', params: { maxStepDegrees: 30.0 } }),
    item('capi-buffer-curves-distance', 'curve-to-line-deviation', 'curve_to_line', { a: 'CIRCULARSTRING (0 0, 100 100, 200 0)', params: { maxStepDegrees: 90.0, maxDeviation: 10.0 } }),
    item('capi-buffer-curves-distance', 'curve-to-line-curvepolygon', 'curve_to_line', { a: 'CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0))', params: { maxStepDegrees: 45.0 }, checkValidOutput: true }),
    item('capi-buffer-curves-distance', 'line-to-curve-semicircle', 'line_to_curve', { a: 'LINESTRING (0 0, 13.397459621556135 50, 50 86.60254037844386, 100 100, 150 86.60254037844386, 186.60254037844386 50, 200 0)', params: { radiusTolerance: 1e-4 } }),
    item('capi-buffer-curves-distance', 'distance-indexed-polys', 'distance_indexed', { a: polyWithHole, b: 'POLYGON ((25 10, 35 10, 35 20, 25 20, 25 10))' }),
    item('capi-buffer-curves-distance', 'nearest-points-poly-line', 'nearest_points', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', b: 'LINESTRING (15 3, 20 12)' }),
    item('capi-buffer-curves-distance', 'hausdorff-basic', 'hausdorff_distance', { a: 'LINESTRING (0 0, 100 0, 10 100, 10 100)', b: 'LINESTRING (0 100, 0 10, 80 10)' }),
    item('capi-buffer-curves-distance', 'hausdorff-densify', 'hausdorff_distance_densify', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', b: 'POLYGON ((0 0, 10 0, 10 5, 0 5, 0 0))', params: { densifyFrac: 0.25 } }),
    item('capi-buffer-curves-distance', 'hausdorff-with-points', 'hausdorff_distance_with_points', { a: 'LINESTRING (0 0, 10 0)', b: 'LINESTRING (0 2, 10 5)' }),
    item('capi-buffer-curves-distance', 'hausdorff-densify-with-points', 'hausdorff_distance_densify_with_points', { a: 'LINESTRING (0 0, 10 0)', b: 'LINESTRING (0 1, 5 4, 10 1)', params: { densifyFrac: 0.2 } }),
    item('capi-buffer-curves-distance', 'frechet-basic', 'frechet_distance', { a: 'LINESTRING (0 0, 50 200, 100 0, 150 200, 200 0)', b: 'LINESTRING (0 200, 200 150, 0 100, 200 50, 0 0)' }),
    item('capi-buffer-curves-distance', 'frechet-densify', 'frechet_distance_densify', { a: 'LINESTRING (0 0, 10 0)', b: 'LINESTRING (0 1, 10 2)', params: { densifyFrac: 0.25 } }),
    item('capi-buffer-curves-distance', 'project-line', 'project', { a: 'LINESTRING (0 0, 10 0, 10 10)', b: 'POINT (10 4)' }),
    item('capi-buffer-curves-distance', 'project-normalized-multiline', 'project_normalized', { a: 'MULTILINESTRING ((0 0, 10 0), (10 0, 10 10))', b: 'POINT (10 5)' }),
    item('capi-buffer-curves-distance', 'interpolate-pos', 'interpolate', { a: 'LINESTRING (0 0, 10 0, 10 10)', params: { distance: 15.0 } }),
    item('capi-buffer-curves-distance', 'interpolate-neg', 'interpolate', { a: 'LINESTRING (0 0, 10 0, 10 10)', params: { distance: -5.0 } }),
    item('capi-buffer-curves-distance', 'interpolate-normalized', 'interpolate_normalized', { a: 'LINESTRING (0 0, 10 0, 10 10)', params: { fraction: 0.75 } }),
    item('capi-buffer-curves-distance', 'line-substring-mid', 'line_substring', { a: 'LINESTRING (0 0, 10 0, 10 10)', params: { startFraction: 0.25, endFraction: 0.75 } }),
    item('capi-buffer-curves-distance', 'line-substring-multiline', 'line_substring', { a: 'MULTILINESTRING ((0 0, 10 0), (20 0, 30 0))', params: { startFraction: 0.25, endFraction: 0.75 } }),
  ];

  const bowtie = 'POLYGON ((0 0, 10 10, 10 0, 0 10, 0 0))';
  const esriSelfTouchHole = 'POLYGON ((0 0, 0 340, 320 340, 320 0, 120 0, 180 100, 60 100, 120 0, 0 0))';
  const overlappingHoles = 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (2 2, 6 2, 6 6, 2 6, 2 2), (4 4, 8 4, 8 8, 4 8, 4 4))';
  const selfTouchHole = 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (2 2, 8 2, 8 8, 2 8, 2 2), (4 4, 6 4, 6 6, 4 6, 4 4))';
  const pinchRing = 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (2 0, 5 5, 8 0, 2 0))';
  const starPoly = 'POLYGON ((5 0, 6 4, 10 5, 6 6, 5 10, 4 6, 0 5, 4 4, 5 0))';

  const validHullCases = [
    item('capi-valid-simplify-hulls-construct', 'is-valid-reason-ok', 'is_valid_reason', { a: polyWithHole }),
    item('capi-valid-simplify-hulls-construct', 'is-valid-reason-bowtie', 'is_valid_reason', { a: bowtie }),
    item('capi-valid-simplify-hulls-construct', 'is-valid-detail-bowtie', 'is_valid_detail', { a: bowtie }),
    item('capi-valid-simplify-hulls-construct', 'is-valid-detail-esri-flag-off', 'is_valid_detail', { a: esriSelfTouchHole, params: { allowSelfTouchingRingFormingHole: false } }),
    item('capi-valid-simplify-hulls-construct', 'is-valid-detail-esri-flag-on', 'is_valid_detail', { a: esriSelfTouchHole, params: { allowSelfTouchingRingFormingHole: true } }),
    item('capi-valid-simplify-hulls-construct', 'is-simple-detail-self-cross', 'is_simple_detail', { a: 'LINESTRING (0 0, 10 10, 10 0, 0 10)', params: { findAllLocations: true } }),
    item('capi-valid-simplify-hulls-construct', 'is-simple-detail-multi-cross', 'is_simple_detail', { a: 'LINESTRING (0 0, 4 4, 4 0, 0 4, 8 4, 8 0, 4 4)', params: { findAllLocations: true } }),
    item('capi-valid-simplify-hulls-construct', 'make-valid-linework-bowtie', 'make_valid_params', { a: bowtie, params: { method: 'linework', keepCollapsed: false } }),
    item('capi-valid-simplify-hulls-construct', 'make-valid-structure-bowtie', 'make_valid_params', { a: bowtie, params: { method: 'structure', keepCollapsed: false } }),
    item('capi-valid-simplify-hulls-construct', 'make-valid-linework-overlap-holes', 'make_valid_params', { a: overlappingHoles, params: { method: 'linework', keepCollapsed: false } }),
    item('capi-valid-simplify-hulls-construct', 'make-valid-structure-overlap-holes', 'make_valid_params', { a: overlappingHoles, params: { method: 'structure', keepCollapsed: false } }),
    item('capi-valid-simplify-hulls-construct', 'make-valid-structure-keep-collapsed', 'make_valid_params', { a: 'POLYGON ((0 0, 10 0, 10 0, 0 0))', params: { method: 'structure', keepCollapsed: true } }),
    item('capi-valid-simplify-hulls-construct', 'make-valid-structure-drop-collapsed', 'make_valid_params', { a: 'POLYGON ((0 0, 10 0, 10 0, 0 0))', params: { method: 'structure', keepCollapsed: false } }),
    item('capi-valid-simplify-hulls-construct', 'make-valid-nested-shells', 'make_valid_params', { a: selfTouchHole, params: { method: 'structure', keepCollapsed: false } }),
    item('capi-valid-simplify-hulls-construct', 'make-valid-pinch-ring', 'make_valid_params', { a: pinchRing, params: { method: 'linework', keepCollapsed: false } }),
    item('capi-valid-simplify-hulls-construct', 'concave-hull-points', 'concave_hull', { a: 'MULTIPOINT ((0 0), (10 0), (10 10), (0 10), (5 2), (2 5), (8 5), (5 8), (5 5))', params: { ratio: 0.5, allowHoles: false }, checkValidOutput: true }),
    item('capi-valid-simplify-hulls-construct', 'concave-hull-by-length', 'concave_hull_by_length', { a: 'MULTIPOINT ((0 0), (4 0), (8 0), (8 4), (8 8), (4 8), (0 8), (0 4), (4 2))', params: { length: 5.0, allowHoles: false }, checkValidOutput: true }),
    item('capi-valid-simplify-hulls-construct', 'concave-hull-of-polygons', 'concave_hull_of_polygons', { a: 'MULTIPOLYGON (((0 0, 2 0, 2 2, 0 2, 0 0)), ((3 0, 5 0, 5 2, 3 2, 3 0)), ((0 3, 2 3, 2 5, 0 5, 0 3)))', params: { lengthRatio: 0.5, isTight: false, isHolesAllowed: false }, checkValidOutput: true }),
    item('capi-valid-simplify-hulls-construct', 'polygon-hull-simplify-outer-vertex', 'polygon_hull_simplify', { a: starPoly, params: { isOuter: true, mode: 'vertex_ratio', param: 0.5 }, checkValidOutput: true }),
    item('capi-valid-simplify-hulls-construct', 'polygon-hull-simplify-inner-area', 'polygon_hull_simplify', { a: starPoly, params: { isOuter: false, mode: 'area_ratio', param: 0.2 }, checkValidOutput: true }),
    item('capi-valid-simplify-hulls-construct', 'min-rotated-rect', 'minimum_rotated_rectangle', { a: 'POLYGON ((0 2, 2 0, 10 8, 8 10, 0 2))', checkValidOutput: true }),
    item('capi-valid-simplify-hulls-construct', 'min-bounding-circle', 'minimum_bounding_circle', { a: 'MULTIPOINT ((0 0), (4 0), (2 3))' }),
    item('capi-valid-simplify-hulls-construct', 'min-width', 'minimum_width', { a: 'POLYGON ((0 0, 10 0, 12 4, 2 3, 0 0))' }),
    item('capi-valid-simplify-hulls-construct', 'max-inscribed-circle', 'maximum_inscribed_circle', { a: polyWithHole, params: { tolerance: 0.01 } }),
    item('capi-valid-simplify-hulls-construct', 'largest-empty-circle', 'largest_empty_circle', { a: 'MULTIPOINT ((0 0), (10 0), (10 10), (0 10), (5 5))', b: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', params: { tolerance: 0.01 } }),
    item('capi-valid-simplify-hulls-construct', 'hilbert-code-origin', 'hilbert_code', { a: 'POINT (0 0)', b: 'POLYGON ((0 0, 100 0, 100 100, 0 100, 0 0))', params: { level: 16 } }),
    item('capi-valid-simplify-hulls-construct', 'hilbert-code-center', 'hilbert_code', { a: 'POINT (50 50)', b: 'POLYGON ((0 0, 100 0, 100 100, 0 100, 0 0))', params: { level: 16 } }),
    item('capi-valid-simplify-hulls-construct', 'minimum-spanning-tree', 'minimum_spanning_tree', {
      geoms: [
        'LINESTRING (0 0, 10 0)',
        'LINESTRING (10 0, 5 10)',
        'LINESTRING (5 10, 0 0)',
        'LINESTRING (0 0, 5 2)',
        'LINESTRING (10 0, 5 2)',
        'LINESTRING (100 0, 105 0)',
        'LINESTRING (105 0, 105 4)',
        'LINESTRING (105 4, 100 0)',
      ],
    }),
  ];

  const validCoverage = 'GEOMETRYCOLLECTION (POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0)), POLYGON ((10 0, 20 0, 20 10, 10 10, 10 0)), POLYGON ((0 10, 10 10, 10 20, 0 20, 0 10)))';
  const overlapCoverage = 'GEOMETRYCOLLECTION (POLYGON ((0 0, 10 0, 10 6, 0 6, 0 0)), POLYGON ((8 0, 18 0, 18 10, 8 10, 8 0)), POLYGON ((-2 -1, 1 -1, 1 7, -2 7, -2 -1)))';
  const snapCoverage = 'GEOMETRYCOLLECTION (POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0)), POLYGON ((10.1 0, 20 0, 20 10, 10.1 10, 10.1 0)))';
  const gapCoverage = 'GEOMETRYCOLLECTION (POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0)), POLYGON ((10.2 0, 20 0, 20 10, 10.2 10, 10.2 0)), POLYGON ((0 10, 20 10, 20 20, 0 20, 0 10)), POLYGON ((0 -10, 20 -10, 20 0, 0 0, 0 -10)))';

  const advancedCases = [
    item('capi-triangulate-coverage-cluster-index', 'delaunay-triangles', 'delaunay_triangulation', { a: 'MULTIPOINT ((0 0), (10 0), (10 10), (0 10), (5 6))', params: { tolerance: 0.0, onlyEdges: false }, checkValidOutput: true }),
    item('capi-triangulate-coverage-cluster-index', 'delaunay-edges', 'delaunay_triangulation', { a: 'MULTIPOINT ((0 0), (10 0), (10 10), (0 10), (5 6))', params: { tolerance: 0.0, onlyEdges: true } }),
    item('capi-triangulate-coverage-cluster-index', 'constrained-delaunay-hole', 'constrained_delaunay_triangulation', { a: polyWithHole, checkValidOutput: true }),
    item('capi-triangulate-coverage-cluster-index', 'voronoi-polygons-clipped', 'voronoi_diagram', { a: 'MULTIPOINT ((2 2), (8 2), (5 8))', b: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', params: { tolerance: 0.0, onlyEdges: false }, checkValidOutput: true }),
    item('capi-triangulate-coverage-cluster-index', 'voronoi-edges', 'voronoi_diagram', { a: 'MULTIPOINT ((2 2), (8 2), (5 8))', b: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', params: { tolerance: 0.0, onlyEdges: true } }),
    item('capi-triangulate-coverage-cluster-index', 'voronoi-preserve-order', 'voronoi_diagram', { a: 'MULTIPOINT ((8 2), (2 2), (5 8))', b: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', params: { tolerance: 0.0, preserveOrder: true }, checkValidOutput: true }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-is-valid-ok', 'coverage_is_valid', { a: validCoverage, params: { gapWidth: 0.0 } }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-is-valid-overlap', 'coverage_is_valid', { a: overlapCoverage, params: { gapWidth: 0.0 } }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-is-valid-gap', 'coverage_is_valid', { a: gapCoverage, params: { gapWidth: 0.5 } }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-union', 'coverage_union', { a: validCoverage, checkValidOutput: true }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-simplify-vw', 'coverage_simplify_vw', { a: 'GEOMETRYCOLLECTION (POLYGON ((0 0, 5 0.1, 10 0, 10 5, 10.1 7, 10 10, 0 10, 0 0)), POLYGON ((10 0, 20 0, 20 10, 10 10, 10.1 7, 10 5, 10 0)))', params: { tolerance: 1.0, preserveBoundary: false }, checkValidOutput: true }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-simplify-vw-preserve', 'coverage_simplify_vw', { a: 'GEOMETRYCOLLECTION (POLYGON ((0 0, 5 0.1, 10 0, 10 5, 10.1 7, 10 10, 0 10, 0 0)), POLYGON ((10 0, 20 0, 20 10, 10 10, 10.1 7, 10 5, 10 0)))', params: { tolerance: 1.0, preserveBoundary: true }, checkValidOutput: true }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-edges-all', 'coverage_edges', { a: validCoverage, params: { edgeType: 0 } }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-edges-exterior', 'coverage_edges', { a: validCoverage, params: { edgeType: 1 } }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-edges-interior', 'coverage_edges', { a: validCoverage, params: { edgeType: 2 } }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-clean-longest-border', 'coverage_clean', { a: overlapCoverage, params: { snappingDistance: 0.0, gapMaximumWidth: 0.0, overlapMergeStrategy: 'longest_border' }, checkValidOutput: true }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-clean-max-area', 'coverage_clean', { a: overlapCoverage, params: { snappingDistance: 0.0, gapMaximumWidth: 0.0, overlapMergeStrategy: 'max_area' }, checkValidOutput: true }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-clean-min-area', 'coverage_clean', { a: overlapCoverage, params: { snappingDistance: 0.0, gapMaximumWidth: 0.0, overlapMergeStrategy: 'min_area' }, checkValidOutput: true }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-clean-min-index', 'coverage_clean', { a: overlapCoverage, params: { snappingDistance: 0.0, gapMaximumWidth: 0.0, overlapMergeStrategy: 'min_index' }, checkValidOutput: true }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-clean-snapping', 'coverage_clean', { a: snapCoverage, params: { snappingDistance: 0.25, gapMaximumWidth: 0.0, overlapMergeStrategy: 'longest_border' }, checkValidOutput: true }),
    item('capi-triangulate-coverage-cluster-index', 'coverage-clean-gap', 'coverage_clean', { a: gapCoverage, params: { snappingDistance: 0.0, gapMaximumWidth: 0.5, overlapMergeStrategy: 'longest_border' }, checkValidOutput: true }),
    item('capi-triangulate-coverage-cluster-index', 'cluster-dbscan', 'cluster_dbscan', { a: 'GEOMETRYCOLLECTION (POINT (0 0), POINT (1 0), POINT (0 1), POINT (10 10), POINT (11 10), POINT (10 11), POINT (50 50))', params: { eps: 1.5, minPoints: 2 } }),
    item('capi-triangulate-coverage-cluster-index', 'cluster-geom-intersects', 'cluster_geometry_intersects', { a: 'GEOMETRYCOLLECTION (POLYGON ((0 0, 2 0, 2 2, 0 2, 0 0)), POLYGON ((1 1, 3 1, 3 3, 1 3, 1 1)), POLYGON ((10 10, 12 10, 12 12, 10 12, 10 10)))' }),
    item('capi-triangulate-coverage-cluster-index', 'cluster-geom-distance', 'cluster_geometry_distance', { a: 'GEOMETRYCOLLECTION (POINT (0 0), POINT (1.5 0), POINT (3 0), POINT (10 0))', params: { tolerance: 2.0 } }),
    item('capi-triangulate-coverage-cluster-index', 'cluster-env-intersects', 'cluster_envelope_intersects', { a: 'GEOMETRYCOLLECTION (LINESTRING (0 0, 10 10), LINESTRING (0 10, 2 8), LINESTRING (20 20, 25 25))' }),
    item('capi-triangulate-coverage-cluster-index', 'cluster-env-distance', 'cluster_envelope_distance', { a: 'GEOMETRYCOLLECTION (POINT (0 0), POINT (2 2), POINT (10 10))', params: { tolerance: 3.0 } }),
    item('capi-triangulate-coverage-cluster-index', 'strtree-query-remove-nearest', 'strtree_scenario', {
      geoms: [
        'POLYGON ((0 0, 2 0, 2 2, 0 2, 0 0))',
        'POLYGON ((5 5, 7 5, 7 7, 5 7, 5 5))',
        'POLYGON ((10 10, 12 10, 12 12, 10 12, 10 10))',
        'POINT (1 1)',
        'LINESTRING (4 4, 8 8)',
        'POLYGON ((100 100, 105 100, 105 105, 100 105, 100 100))',
      ],
      params: {
        nodeCapacity: 2,
        removes: [1],
        queries: [
          'POLYGON ((-1 -1, 3 3, 3 -1, -1 -1))',
          'POLYGON ((4 4, 11 11, 11 4, 4 4))',
          'POLYGON ((50 50, 60 50, 60 60, 50 60, 50 50))',
        ],
        nearestQueries: [
          'POINT (1.2 1.2)',
          'POINT (9 9)',
          'POINT (95 95)',
        ],
      },
    }),
  ];

  const zmCases = [
    item('capi-zm-preservation', 'overlay-intersection-zz', 'intersection', { a: 'POLYGON Z ((0 0 10, 10 0 10, 10 10 10, 0 10 10, 0 0 10))', b: 'POLYGON Z ((5 5 20, 15 5 20, 15 15 20, 5 15 20, 5 5 20))', checkValidOutput: true }),
    item('capi-zm-preservation', 'overlay-intersection-mm', 'intersection', { a: 'LINESTRING M (0 0 1, 10 10 11)', b: 'LINESTRING M (0 10 2, 10 0 12)' }),
    item('capi-zm-preservation', 'overlay-intersection-2d-z', 'intersection', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', b: 'LINESTRING Z (-5 5 100, 15 5 200)' }),
    item('capi-zm-preservation', 'overlay-intersection-zm-mixed', 'intersection', { a: 'LINESTRING Z (0 0 10, 10 10 20)', b: 'LINESTRING M (0 10 5, 10 0 15)' }),
    item('capi-zm-preservation', 'overlay-union-zz', 'union', { a: 'POLYGON Z ((0 0 5, 10 0 5, 10 10 5, 0 10 5, 0 0 5))', b: 'POLYGON Z ((5 0 15, 15 0 15, 15 10 15, 5 10 15, 5 0 15))', checkValidOutput: true }),
    item('capi-zm-preservation', 'overlay-union-mm', 'union', { a: 'LINESTRING M (0 0 1, 10 0 11)', b: 'LINESTRING M (5 0 6, 15 0 16)' }),
    item('capi-zm-preservation', 'overlay-difference-zz', 'difference', { a: 'POLYGON Z ((0 0 10, 10 0 10, 10 10 10, 0 10 10, 0 0 10))', b: 'POLYGON Z ((4 4 30, 8 4 30, 8 8 30, 4 8 30, 4 4 30))', checkValidOutput: true }),
    item('capi-zm-preservation', 'overlay-symdifference-zz', 'symdifference', { a: 'POLYGON Z ((0 0 10, 10 0 10, 10 10 10, 0 10 10, 0 0 10))', b: 'POLYGON Z ((5 0 20, 15 0 20, 15 10 20, 5 10 20, 5 0 20))', checkValidOutput: true }),
    item('capi-zm-preservation', 'densify-z', 'densify', { a: 'LINESTRING Z (0 0 0, 10 0 100)', params: { tolerance: 2.5 } }),
    item('capi-zm-preservation', 'densify-zm', 'densify', { a: 'LINESTRING ZM (0 0 10 100, 10 0 20 200)', params: { tolerance: 5.0 } }),
    item('capi-zm-preservation', 'simplifydp-z', 'simplifydp', { a: 'LINESTRING Z (0 0 1, 5 0.1 2, 10 0 3, 10 10 4)', params: { tolerance: 0.5 } }),
    item('capi-zm-preservation', 'simplifytp-z', 'simplifytp', { a: 'POLYGON Z ((0 0 1, 5 0.1 2, 10 0 3, 10 10 4, 0 10 5, 0 0 1))', params: { tolerance: 0.5 }, checkValidOutput: true }),
    item('capi-zm-preservation', 'interpolate-z', 'interpolate', { a: 'LINESTRING Z (0 0 10, 10 0 30)', params: { distance: 2.5 } }),
    item('capi-zm-preservation', 'interpolate-zm', 'interpolate', { a: 'LINESTRING ZM (0 0 10 100, 10 0 30 300)', params: { distance: 5.0 } }),
    item('capi-zm-preservation', 'interpolate-normalized-z', 'interpolate_normalized', { a: 'LINESTRING Z (0 0 0, 10 0 20, 10 10 60)', params: { fraction: 0.75 } }),
    item('capi-zm-preservation', 'line-substring-z', 'line_substring', { a: 'LINESTRING Z (0 0 0, 10 0 10, 10 10 30)', params: { startFraction: 0.25, endFraction: 0.75 } }),
    item('capi-zm-preservation', 'line-substring-zm', 'line_substring', { a: 'LINESTRING ZM (0 0 0 100, 10 0 10 200, 10 10 30 400)', params: { startFraction: 0.25, endFraction: 0.75 } }),
    item('capi-zm-preservation', 'linemerge-z', 'linemerge', { a: 'MULTILINESTRING Z ((0 0 1, 5 0 2), (5 0 2, 10 0 3))' }),
    item('capi-zm-preservation', 'line-merge-directed-z', 'line_merge_directed', { a: 'MULTILINESTRING Z ((0 0 1, 5 0 2), (5 0 2, 10 0 3), (15 0 5, 10 0 3))' }),
    item('capi-zm-preservation', 'polygonize-z', 'polygonize', { a: 'MULTILINESTRING Z ((0 0 1, 10 0 2), (10 0 2, 10 10 3), (10 10 3, 0 10 4), (0 10 4, 0 0 1))', checkValidOutput: true }),
    item('capi-zm-preservation', 'polygonize-valid-z', 'polygonize_valid', { a: 'MULTILINESTRING Z ((0 0 1, 10 0 2, 10 10 3, 0 10 4, 0 0 1))', checkValidOutput: true }),
    item('capi-zm-preservation', 'coverage-simplify-vw-z', 'coverage_simplify_vw', { a: 'GEOMETRYCOLLECTION (POLYGON Z ((0 0 1, 5 0.1 2, 10 0 3, 10 10 4, 0 10 5, 0 0 1)), POLYGON Z ((10 0 3, 20 0 6, 20 10 7, 10 10 4, 10 0 3)))', params: { tolerance: 1.0, preserveBoundary: false }, checkValidOutput: true }),
    item('capi-zm-preservation', 'coverage-union-z', 'coverage_union', { a: 'GEOMETRYCOLLECTION (POLYGON Z ((0 0 1, 10 0 2, 10 10 3, 0 10 4, 0 0 1)), POLYGON Z ((10 0 2, 20 0 5, 20 10 6, 10 10 3, 10 0 2)))', checkValidOutput: true }),
    item('capi-zm-preservation', 'shared-paths-z', 'shared_paths', { a: 'MULTILINESTRING Z ((0 0 1, 10 0 2), (20 0 3, 30 0 4))', b: 'MULTILINESTRING Z ((0 0 1, 10 0 2), (30 0 4, 20 0 3))' }),
    item('capi-zm-preservation', 'split-poly-z', 'split', { a: 'POLYGON Z ((0 0 10, 10 0 10, 10 10 10, 0 10 10, 0 0 10))', b: 'LINESTRING Z (-1 5 20, 11 5 20)', checkValidOutput: true }),
    item('capi-zm-preservation', 'wkt-zm-trunc-2d', 'wkt_roundtrip', { a: 'POINT ZM (1 2 3 4)', params: { outputDim: 2, trim: true } }),
    item('capi-zm-preservation', 'wkt-zm-trunc-3d', 'wkt_roundtrip', { a: 'POINT ZM (1 2 3 4)', params: { outputDim: 3, trim: true } }),
    item('capi-zm-preservation', 'wkt-m-old3d', 'wkt_roundtrip', { a: 'POINT M (1 2 4)', params: { outputDim: 3, old3d: true, trim: true } }),
    item('capi-zm-preservation', 'wkt-zm-old3d', 'wkt_roundtrip', { a: 'POINT ZM (1 2 3 4)', params: { outputDim: 4, old3d: true, trim: true } }),
    item('capi-zm-preservation', 'wkb-z-trunc-2d', 'wkb_roundtrip', { a: 'LINESTRING Z (0 0 10, 5 5 20)', params: { byteOrder: 1, flavor: 2, outputDim: 2 } }),
    item('capi-zm-preservation', 'wkb-zm-trunc-3d-iso', 'wkb_roundtrip', { a: 'POINT ZM (1 2 3 4)', params: { byteOrder: 1, flavor: 2, outputDim: 3 } }),
    item('capi-zm-preservation', 'wkb-zm-trunc-3d-ewkb', 'wkb_roundtrip', { a: 'POINT ZM (1 2 3 4)', params: { byteOrder: 1, flavor: 1, outputDim: 3 } }),
    item('capi-zm-preservation', 'equals-identical-m-nan', 'equals_identical', { a: 'POINT M (1 2 NaN)', b: 'POINT M (1 2 NaN)' }),
    item('capi-zm-preservation', 'equals-identical-zm-diff-m', 'equals_identical', { a: 'POINT ZM (1 2 3 4)', b: 'POINT ZM (1 2 3 5)' }),
    item('capi-zm-preservation', 'clip-by-rect-poly-z', 'clip_by_rect', { a: 'POLYGON Z ((0 0 10, 10 0 10, 10 10 10, 0 10 10, 0 0 10))', params: { xmin: 2, ymin: 2, xmax: 8, ymax: 8 }, checkValidOutput: true }),
    item('capi-zm-preservation', 'make-valid-poly-z', 'make_valid_params', { a: 'POLYGON Z ((0 0 5, 10 10 5, 10 0 5, 0 10 5, 0 0 5))', params: { method: 'structure', keepCollapsed: false } }),
    item('capi-zm-preservation', 'geom-info-empty-zm', 'geom_info', { a: 'LINESTRING ZM EMPTY' }),
  ];

  const curvedCases = [
    item('capi-curved-geometries', 'info-circularstring-arc', 'geom_info', { a: 'CIRCULARSTRING (0 0, 1 1, 2 0)' }),
    item('capi-curved-geometries', 'info-circularstring-full-circle', 'geom_info', { a: 'CIRCULARSTRING (0 0, 2 0, 0 0)' }),
    item('capi-curved-geometries', 'info-circularstring-collinear', 'geom_info', { a: 'CIRCULARSTRING (0 0, 5 0, 10 0)' }),
    item('capi-curved-geometries', 'info-compoundcurve-closed', 'geom_info', { a: 'COMPOUNDCURVE (CIRCULARSTRING (0 0, 2 2, 4 0), (4 0, 0 0))' }),
    item('capi-curved-geometries', 'info-compoundcurve-open', 'geom_info', { a: 'COMPOUNDCURVE (CIRCULARSTRING (0 0, 1 1, 2 0), (2 0, 5 0))' }),
    item('capi-curved-geometries', 'info-curvepolygon-hole', 'geom_info', { a: 'CURVEPOLYGON (CIRCULARSTRING (0 0, 10 0, 10 10, 0 10, 0 0), (3 3, 3 7, 7 7, 7 3, 3 3))' }),
    item('capi-curved-geometries', 'info-multicurve', 'geom_info', { a: 'MULTICURVE ((0 0, 5 5), CIRCULARSTRING (4 0, 4 4, 8 4))' }),
    item('capi-curved-geometries', 'info-multisurface', 'geom_info', { a: 'MULTISURFACE (CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0)), ((10 10, 14 10, 14 14, 10 14, 10 10)))' }),
    item('capi-curved-geometries', 'boundary-circularstring-open', 'getboundary', { a: 'CIRCULARSTRING (0 0, 1 1, 2 0)' }),
    item('capi-curved-geometries', 'boundary-circularstring-closed', 'getboundary', { a: 'CIRCULARSTRING (0 0, 2 0, 0 0)' }),
    item('capi-curved-geometries', 'boundary-compoundcurve', 'getboundary', { a: 'COMPOUNDCURVE (CIRCULARSTRING (0 0, 1 1, 2 0), (2 0, 4 0))' }),
    item('capi-curved-geometries', 'boundary-curvepolygon', 'getboundary', { a: 'CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0))' }),
    item('capi-curved-geometries', 'boundary-multicurve', 'getboundary', { a: 'MULTICURVE (CIRCULARSTRING (0 0, 1 1, 2 0), (2 0, 4 0))' }),
    item('capi-curved-geometries', 'boundary-multisurface', 'getboundary', { a: 'MULTISURFACE (CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0)), ((10 10, 14 10, 14 14, 10 14, 10 10)))' }),
    item('capi-curved-geometries', 'distance-arc-point', 'distance', { a: 'CIRCULARSTRING (0 0, 1 1, 2 0)', b: 'POINT (1 3)' }),
    item('capi-curved-geometries', 'distance-arc-segment', 'distance', { a: 'CIRCULARSTRING (0 0, 1 1, 2 0)', b: 'LINESTRING (0 3, 2 3)' }),
    item('capi-curved-geometries', 'distance-arc-arc', 'distance', { a: 'CIRCULARSTRING (0 0, 1 1, 2 0)', b: 'CIRCULARSTRING (0 4, 1 3, 2 4)' }),
    item('capi-curved-geometries', 'distance-curvepolygon-poly', 'distance', { a: 'CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0))', b: 'POLYGON ((10 0, 12 0, 12 4, 10 4, 10 0))' }),
    item('capi-curved-geometries', 'error-distance-indexed-curved', 'distance_indexed', { a: 'CIRCULARSTRING (0 0, 1 1, 2 0)', b: 'CIRCULARSTRING (0 4, 1 3, 2 4)' }),
    item('capi-curved-geometries', 'nearest-points-arc-point', 'nearest_points', { a: 'CIRCULARSTRING (0 0, 1 1, 2 0)', b: 'POINT (1 3)' }),
    item('capi-curved-geometries', 'nearest-points-curvepoly-poly', 'nearest_points', { a: 'CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0))', b: 'POLYGON ((10 0, 12 0, 12 4, 10 4, 10 0))' }),
    item('capi-curved-geometries', 'node-curved-arcs', 'node', { a: 'MULTICURVE (CIRCULARSTRING (0 0, 2 2, 4 0), CIRCULARSTRING (2 -1, 2 1, 2 3))' }),
    item('capi-curved-geometries', 'error-set-precision-curved', 'set_precision', { a: 'CIRCULARSTRING (0.1 0.2, 1.4 1.6, 2.1 0.2)', params: { gridSize: 0.5, flags: 'no_topo' } }),
    item('capi-curved-geometries', 'normalize-circularstring', 'normalize', { a: 'CIRCULARSTRING (2 0, 1 1, 0 0)' }),
    item('capi-curved-geometries', 'normalize-compoundcurve', 'normalize', { a: 'COMPOUNDCURVE ((4 0, 2 0), CIRCULARSTRING (2 0, 1 1, 0 0))' }),
    item('capi-curved-geometries', 'normalize-curvepolygon', 'normalize', { a: 'CURVEPOLYGON (CIRCULARSTRING (0 0, 10 0, 10 10, 0 10, 0 0), (6 6, 8 6, 8 8, 6 8, 6 6), (2 2, 4 2, 4 4, 2 4, 2 2))' }),
    item('capi-curved-geometries', 'normalize-multicurve', 'normalize', { a: 'MULTICURVE (CIRCULARSTRING (10 0, 11 1, 12 0), (0 0, 5 5))' }),
    item('capi-curved-geometries', 'normalize-multisurface', 'normalize', { a: 'MULTISURFACE (((10 10, 14 10, 14 14, 10 14, 10 10)), CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0)))' }),
    item('capi-curved-geometries', 'polygonize-curved', 'polygonize_capi', { a: 'MULTICURVE (CIRCULARSTRING (0 0, 2 2, 4 0), (4 0, 0 0))' }),
    item('capi-curved-geometries', 'polygonize-valid-curved', 'polygonize_valid', { a: 'MULTICURVE (CIRCULARSTRING (0 0, 2 2, 4 0), (4 0, 0 0))' }),
    item('capi-curved-geometries', 'split-curvepolygon-by-line', 'split', { a: 'CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0))', b: 'LINESTRING (-2 2, 6 2)' }),
    item('capi-curved-geometries', 'split-multisurface-by-line', 'split', { a: 'MULTISURFACE (CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0)), ((10 0, 14 0, 14 4, 10 4, 10 0)))', b: 'LINESTRING (-2 2, 16 2)' }),
    item('capi-curved-geometries', 'wkb-circularstring-iso-z', 'wkb_roundtrip', { a: 'CIRCULARSTRING Z (0 0 1, 1 1 2, 2 0 3)', params: { byteOrder: 1, flavor: 2, outputDim: 3 } }),
    item('capi-curved-geometries', 'wkb-compoundcurve-ewkb-m', 'wkb_roundtrip', { a: 'COMPOUNDCURVE M (CIRCULARSTRING M (0 0 1, 1 1 2, 2 0 3), (2 0 3, 4 0 4))', params: { byteOrder: 0, flavor: 1, outputDim: 3 } }),
    item('capi-curved-geometries', 'wkb-curvepolygon-iso-zm', 'wkb_roundtrip', { a: 'CURVEPOLYGON ZM (CIRCULARSTRING ZM (0 0 1 10, 4 0 2 20, 4 4 3 30, 0 4 4 40, 0 0 1 10))', params: { byteOrder: 1, flavor: 2, outputDim: 4 } }),
    item('capi-curved-geometries', 'wkb-multicurve-ewkb-srid', 'wkb_roundtrip', { a: 'MULTICURVE ((0 0, 5 5), CIRCULARSTRING (4 0, 4 4, 8 4))', params: { byteOrder: 1, flavor: 1, includeSrid: true, srid: 4326, outputDim: 2 } }),
    item('capi-curved-geometries', 'wkb-multisurface-xdr-iso', 'wkb_roundtrip', { a: 'MULTISURFACE (CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0)), ((10 10, 14 10, 14 14, 10 14, 10 10)))', params: { byteOrder: 0, flavor: 2, outputDim: 2 } }),
    item('capi-curved-geometries', 'wkb-circularstring-empty', 'wkb_roundtrip', { a: 'CIRCULARSTRING EMPTY', params: { byteOrder: 1, flavor: 2, outputDim: 2 } }),
    item('capi-curved-geometries', 'wkb-curvepolygon-empty', 'wkb_roundtrip', { a: 'CURVEPOLYGON EMPTY', params: { byteOrder: 1, flavor: 2, outputDim: 2 } }),
    item('capi-curved-geometries', 'line-to-curve-polygon', 'line_to_curve', {
      a: 'POLYGON ((0 0, 13.397459621556135 50, 50 86.60254037844386, 100 100, 150 86.60254037844386, 186.60254037844386 50, 200 0, 0 0))',
      params: { radiusTolerance: 1e-4 },
    }),
    item('capi-curved-geometries', 'line-to-curve-reject-tight', 'line_to_curve', {
      a: 'LINESTRING (0 0, 14 50, 50 86, 100 100, 150 86, 186 50, 200 0)',
      params: { radiusTolerance: 1e-6, maxAngleDifference: 0.1 },
    }),
    item('capi-curved-geometries', 'error-relate-curved', 'relate_matrix', { a: 'CIRCULARSTRING (0 0, 1 1, 2 0)', b: 'POINT (1 1)' }),
    item('capi-curved-geometries', 'error-buffer-curved', 'buffer_params', { a: 'CIRCULARSTRING (0 0, 1 1, 2 0)', params: { distance: 1.0 } }),
    item('capi-curved-geometries', 'info-circularstring-multi-arc', 'geom_info', { a: 'CIRCULARSTRING (0 0, 1 1, 2 0, 3 -1, 4 0)' }),
    item('capi-curved-geometries', 'info-curvepolygon-curved-hole', 'geom_info', { a: 'CURVEPOLYGON (CIRCULARSTRING (0 0, 10 0, 10 10, 0 10, 0 0), CIRCULARSTRING (4 4, 6 4, 6 6, 4 6, 4 4))' }),
    item('capi-curved-geometries', 'curve-to-line-compoundcurve', 'curve_to_line', { a: 'COMPOUNDCURVE (CIRCULARSTRING (0 0, 2 2, 4 0), (4 0, 8 0))', params: { maxStepDegrees: 30.0 } }),
    item('capi-curved-geometries', 'curve-to-line-multicurve', 'curve_to_line', { a: 'MULTICURVE ((0 0, 5 5), CIRCULARSTRING (4 0, 4 4, 8 4))', params: { maxStepDegrees: 45.0 } }),
    item('capi-curved-geometries', 'curve-to-line-multisurface', 'curve_to_line', { a: 'MULTISURFACE (CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0)), ((10 10, 14 10, 14 14, 10 14, 10 10)))', params: { maxStepDegrees: 45.0 }, checkValidOutput: true }),
    item('capi-curved-geometries', 'wkb-multicurve-xdr-ewkb-srid', 'wkb_roundtrip', { a: 'MULTICURVE ((0 0, 5 5), CIRCULARSTRING (4 0, 4 4, 8 4))', params: { byteOrder: 0, flavor: 1, includeSrid: true, srid: 3857, outputDim: 2 } }),
  ];

  const deepJson = `${'['.repeat(600)}0,0${']'.repeat(600)}`;
  const edgeAndErrorCases = [
    item('capi-edge-cases-and-errors', 'polygonize-xml-op', 'polygonize', { a: 'MULTILINESTRING ((0 0, 10 0), (10 0, 10 10), (10 10, 0 10), (0 10, 0 0), (5 0, 5 10))', checkValidOutput: true }),
    item('capi-edge-cases-and-errors', 'polygonize-capi', 'polygonize_capi', { a: 'MULTILINESTRING ((0 0, 10 0), (10 0, 10 10), (10 10, 0 10), (0 10, 0 0), (5 0, 5 10))', checkValidOutput: true }),
    item('capi-edge-cases-and-errors', 'polygonizer-cut-edges', 'polygonizer_get_cut_edges', { a: 'MULTILINESTRING ((0 0, 10 0, 10 10, 0 10, 0 0), (2 2, 4 2, 4 4, 2 4, 2 2), (0 0, 2 2))' }),
    item('capi-edge-cases-and-errors', 'distance-within-true', 'distance_within', { a: 'POINT (0 0)', b: 'POINT (3 4)', params: { distance: 5.0 } }),
    item('capi-edge-cases-and-errors', 'distance-within-false', 'distance_within', { a: 'POINT (0 0)', b: 'POINT (3 4)', params: { distance: 4.99 } }),
    item('capi-edge-cases-and-errors', 'distance-within-empty', 'distance_within', { a: 'POINT EMPTY', b: 'POINT (0 0)', params: { distance: 100.0 } }),
    item('capi-edge-cases-and-errors', 'create-rectangle-normal', 'create_rectangle', { params: { xmin: -5, ymin: 2, xmax: 10, ymax: 8 }, checkValidOutput: true }),
    item('capi-edge-cases-and-errors', 'create-rectangle-degenerate-pt', 'create_rectangle', { params: { xmin: 3, ymin: 4, xmax: 3, ymax: 4 } }),
    item('capi-edge-cases-and-errors', 'geom-get-precision', 'geom_get_precision', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', params: { gridSize: 0.25 } }),
    item('capi-edge-cases-and-errors', 'line-dissolve-overlap', 'line_dissolve', { a: 'MULTILINESTRING ((0 0, 10 0, 20 0), (20 0, 10 0), (10 0, 10 10))' }),
    item('capi-edge-cases-and-errors', 'morton-code-origin', 'morton_code', { params: { x: 0, y: 0 } }),
    item('capi-edge-cases-and-errors', 'morton-code-mid', 'morton_code', { params: { x: 13, y: 27 } }),
    item('capi-edge-cases-and-errors', 'morton-code-large', 'morton_code', { params: { x: 65535, y: 32768 } }),
    item('capi-edge-cases-and-errors', 'wkb-fix-structure-unclosed', 'wkb_roundtrip', {
      a: '0103000000010000000400000000000000000000000000000000000000000000000000244000000000000000000000000000002440000000000000244000000000000000000000000000002440',
      formatA: 'hexwkb',
      params: { fixStructure: true, byteOrder: 1, flavor: 2, outputDim: 2 },
    }),
    item('capi-edge-cases-and-errors', 'wkb-empty-linestring', 'wkb_roundtrip', { a: 'LINESTRING EMPTY', params: { byteOrder: 1, flavor: 2, outputDim: 2 } }),
    item('capi-edge-cases-and-errors', 'wkb-empty-polygon', 'wkb_roundtrip', { a: 'POLYGON EMPTY', params: { byteOrder: 1, flavor: 2, outputDim: 2 } }),
    item('capi-edge-cases-and-errors', 'wkb-empty-multipoint', 'wkb_roundtrip', { a: 'MULTIPOINT EMPTY', params: { byteOrder: 1, flavor: 2, outputDim: 2 } }),
    item('capi-edge-cases-and-errors', 'wkb-empty-multilinestring', 'wkb_roundtrip', { a: 'MULTILINESTRING EMPTY', params: { byteOrder: 1, flavor: 2, outputDim: 2 } }),
    item('capi-edge-cases-and-errors', 'wkb-empty-multipolygon', 'wkb_roundtrip', { a: 'MULTIPOLYGON EMPTY', params: { byteOrder: 1, flavor: 2, outputDim: 2 } }),
    item('capi-edge-cases-and-errors', 'wkb-empty-gc', 'wkb_roundtrip', { a: 'GEOMETRYCOLLECTION EMPTY', params: { byteOrder: 1, flavor: 2, outputDim: 2 } }),
    item('capi-edge-cases-and-errors', 'geojson-feature', 'geojson_roundtrip', { a: '{"type":"Feature","properties":{"id":1},"geometry":{"type":"Point","coordinates":[3,4]}}', formatA: 'geojson', params: { outputDim: 2 } }),
    item('capi-edge-cases-and-errors', 'geojson-feature-collection', 'geojson_roundtrip', { a: '{"type":"FeatureCollection","features":[{"type":"Feature","geometry":{"type":"Point","coordinates":[1,2]}},{"type":"Feature","geometry":{"type":"LineString","coordinates":[[0,0],[5,5]]}}]}', formatA: 'geojson', params: { outputDim: 2 } }),
    item('capi-edge-cases-and-errors', 'geojson-empty-gc', 'geojson_roundtrip', { a: 'GEOMETRYCOLLECTION EMPTY', params: { outputDim: 2 } }),
    item('capi-edge-cases-and-errors', 'geojson-3d-read', 'geojson_roundtrip', { a: '{"type":"LineString","coordinates":[[0,0,10],[5,5,20]]}', formatA: 'geojson', params: { outputDim: 3 } }),
    item('capi-edge-cases-and-errors', 'error-geojson-deep-nesting', 'geojson_roundtrip', { a: `{"type":"Polygon","coordinates":${deepJson}}`, formatA: 'geojson' }),
    item('capi-edge-cases-and-errors', 'buffer-acute-mitre-clip', 'buffer_params', { a: 'LINESTRING (0 0, 10 0, 0.5 0.5)', params: { distance: 2.0, capStyle: 'flat', joinStyle: 'mitre', mitreLimit: 2.0, quadrantSegments: 8 }, checkValidOutput: true }),
    item('capi-edge-cases-and-errors', 'buffer-neg-poly-with-hole', 'buffer_params', { a: polyWithHole, params: { distance: -1.5, joinStyle: 'mitre', mitreLimit: 5.0 }, checkValidOutput: true }),
    item('capi-edge-cases-and-errors', 'buffer-quadsegs-zero', 'buffer_params', { a: 'POINT (0 0)', params: { distance: 5.0, quadrantSegments: 0 }, checkValidOutput: true }),
    item('capi-edge-cases-and-errors', 'offset-curve-zero-width', 'offset_curve', { a: 'LINESTRING (0 0, 10 0, 10 10)', params: { width: 0.0, quadrantSegments: 8, joinStyle: 'round', mitreLimit: 5.0 } }),
    item('capi-edge-cases-and-errors', 'offset-curve-on-polygon', 'offset_curve', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', params: { width: 1.0, quadrantSegments: 8, joinStyle: 'round', mitreLimit: 5.0 } }),
    item('capi-edge-cases-and-errors', 'wkt-point-nan-z', 'wkt_roundtrip', { a: 'POINT Z (1 2 NaN)', params: { outputDim: 3, trim: true } }),
    item('capi-edge-cases-and-errors', 'wkt-multipoint-with-empty', 'wkt_roundtrip', { a: 'MULTIPOINT ((0 0), EMPTY)', params: { trim: true } }),
    item('capi-edge-cases-and-errors', 'wkt-multipoint-unparen', 'wkt_roundtrip', { a: 'MULTIPOINT (1 2, 3 4)', params: { trim: true } }),
    item('capi-edge-cases-and-errors', 'wkt-scientific-notation', 'wkt_roundtrip', { a: 'POINT (1e-5 1e12)', params: { trim: true, roundingPrecision: 16 } }),
    item('capi-edge-cases-and-errors', 'error-wkt-inconsistent-dim', 'wkt_roundtrip', { a: 'LINESTRING Z (0 0 1, 1 1)' }),
    item('capi-edge-cases-and-errors', 'prep-zero-len-line-vs-point', 'prepared_suite', { a: 'LINESTRING (5 5, 5 5)', b: 'POINT (5 5)', params: { x: 5, y: 5, distance: 0.0, pattern: '0FFFFFFF2' } }),
    item('capi-edge-cases-and-errors', 'prep-gc-with-empty', 'prepared_suite', { a: 'GEOMETRYCOLLECTION (POLYGON EMPTY, POINT (3 3))', b: 'POINT (3 3)', params: { x: 3, y: 3, distance: 0.0, pattern: '0FFFFFFF2' } }),
    item('capi-edge-cases-and-errors', 'prep-repeated-vertices', 'prepared_suite', { a: 'POLYGON ((0 0, 0 0, 10 0, 10 10, 10 10, 0 10, 0 0))', b: 'POINT (5 5)', params: { x: 5, y: 5, distance: 0.0, pattern: '0F2FF1FF2' } }),
    item('capi-edge-cases-and-errors', 'error-project-non-lineal', 'project', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', b: 'POINT (5 5)' }),
    item('capi-edge-cases-and-errors', 'interpolate-clamp-beyond-end', 'interpolate', { a: 'LINESTRING (0 0, 10 0)', params: { distance: 50.0 } }),
    item('capi-edge-cases-and-errors', 'interpolate-clamp-beyond-neg', 'interpolate', { a: 'LINESTRING (0 0, 10 0)', params: { distance: -50.0 } }),
    item('capi-edge-cases-and-errors', 'line-substring-reversed', 'line_substring', { a: 'LINESTRING (0 0, 10 0, 10 10)', params: { startFraction: 0.75, endFraction: 0.25 } }),
    item('capi-edge-cases-and-errors', 'line-substring-degenerate', 'line_substring', { a: 'LINESTRING (0 0, 10 0, 10 10)', params: { startFraction: 0.5, endFraction: 0.5 } }),
    item('capi-edge-cases-and-errors', 'error-line-substring-polygon', 'line_substring', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', params: { startFraction: 0.1, endFraction: 0.5 } }),
    item('capi-edge-cases-and-errors', 'valid-detail-hole-outside-shell', 'is_valid_detail', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (20 20, 25 20, 25 25, 20 25, 20 20))' }),
    item('capi-edge-cases-and-errors', 'valid-detail-nested-holes', 'is_valid_detail', { a: selfTouchHole }),
    item('capi-edge-cases-and-errors', 'valid-detail-disconnected-interior', 'is_valid_detail', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (5 0, 10 5, 5 10, 0 5, 5 0))' }),
    item('capi-edge-cases-and-errors', 'valid-detail-ring-self-intersect', 'is_valid_detail', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (2 2, 8 8, 8 2, 2 8, 2 2))' }),
    item('capi-edge-cases-and-errors', 'valid-detail-nested-shells', 'is_valid_detail', { a: 'MULTIPOLYGON (((0 0, 10 0, 10 10, 0 10, 0 0)), ((2 2, 8 2, 8 8, 2 8, 2 2)))' }),
    item('capi-edge-cases-and-errors', 'valid-detail-nan-coord', 'is_valid_detail', { a: 'POINT (1 NaN)' }),
    item('capi-edge-cases-and-errors', 'dbscan-minpoints-0', 'cluster_dbscan', { a: 'GEOMETRYCOLLECTION (POINT (0 0), POINT (10 10))', params: { eps: 1.0, minPoints: 0 } }),
    item('capi-edge-cases-and-errors', 'dbscan-minpoints-1', 'cluster_dbscan', { a: 'GEOMETRYCOLLECTION (POINT (0 0), POINT (1 0), POINT (10 10))', params: { eps: 1.5, minPoints: 1 } }),
    item('capi-edge-cases-and-errors', 'dbscan-eps-0', 'cluster_dbscan', { a: 'GEOMETRYCOLLECTION (POINT (0 0), POINT (0 0), POINT (1 0))', params: { eps: 0.0, minPoints: 2 } }),
    item('capi-edge-cases-and-errors', 'dbscan-border-point', 'cluster_dbscan', { a: 'GEOMETRYCOLLECTION (POINT (0 0), POINT (1 0), POINT (2 0), POINT (3.5 0), POINT (5 0), POINT (6 0))', params: { eps: 1.6, minPoints: 3 } }),
    item('capi-edge-cases-and-errors', 'dbscan-empty-gc', 'cluster_dbscan', { a: 'GEOMETRYCOLLECTION EMPTY', params: { eps: 1.0, minPoints: 2 } }),
    item('capi-edge-cases-and-errors', 'strtree-empty', 'strtree_scenario', { geoms: [], params: { nodeCapacity: 4, queries: ['POINT (0 0)'], nearestQueries: ['POINT (0 0)'] } }),
    item('capi-edge-cases-and-errors', 'strtree-remove-all-items', 'strtree_scenario', {
      geoms: ['POINT (5 5)', 'POINT (20 20)'],
      params: {
        nodeCapacity: 2,
        removes: [0, 0, 99, 1],
        queries: [
          'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))',
          'POLYGON ((15 15, 25 15, 25 25, 15 25, 15 15))',
        ],
      },
    }),
    item('capi-edge-cases-and-errors', 'strtree-duplicate-envelopes', 'strtree_scenario', { geoms: ['POINT (1 1)', 'POINT (1 1)', 'POINT (1 1)', 'POINT (5 5)'], params: { nodeCapacity: 2, removes: [1], queries: ['POINT (1 1)'], nearestQueries: ['POINT (1 1)'] } }),
    item('capi-edge-cases-and-errors', 'strtree-simple-nearest', 'strtree_scenario', { geoms: ['POINT (0 0)', 'POINT (10 0)', 'POINT (5 5)'], params: { nodeCapacity: 2, useSimpleNearest: true, nearestQueries: ['POINT (9 1)', 'POINT (4 4)'] } }),
    item('capi-edge-cases-and-errors', 'hilbert-level-0', 'hilbert_code', { a: 'POINT (50 50)', b: 'POLYGON ((0 0, 100 0, 100 100, 0 100, 0 0))', params: { level: 0 } }),
    item('capi-edge-cases-and-errors', 'hilbert-level-1', 'hilbert_code', { a: 'POINT (75 25)', b: 'POLYGON ((0 0, 100 0, 100 100, 0 100, 0 0))', params: { level: 1 } }),
    item('capi-edge-cases-and-errors', 'hilbert-corner-max', 'hilbert_code', { a: 'POINT (100 100)', b: 'POLYGON ((0 0, 100 0, 100 100, 0 100, 0 0))', params: { level: 16 } }),
    item('capi-edge-cases-and-errors', 'hilbert-polygon-centroid', 'hilbert_code', { a: 'POLYGON ((20 20, 40 20, 40 40, 20 40, 20 20))', b: 'POLYGON ((0 0, 100 0, 100 100, 0 100, 0 0))', params: { level: 8 } }),
    item('capi-edge-cases-and-errors', 'dd-orient-perm-abp', 'orientation_index', { params: { ax: -0.9575, ay: 0.4511, bx: -0.9295, by: 0.3291, px: -0.8945, py: 0.1766 } }),
    item('capi-edge-cases-and-errors', 'dd-orient-perm-bpa', 'orientation_index', { params: { ax: -0.9295, ay: 0.3291, bx: -0.8945, by: 0.1766, px: -0.9575, py: 0.4511 } }),
    item('capi-edge-cases-and-errors', 'dd-orient-perm-pab', 'orientation_index', { params: { ax: -0.8945, ay: 0.1766, bx: -0.9575, by: 0.4511, px: -0.9295, py: 0.3291 } }),
    item('capi-edge-cases-and-errors', 'dd-orient-extreme-scale', 'orientation_index', { params: { ax: 1e15, ay: 1e15, bx: 1e15 + 1, by: 1e15 + 1, px: 1e15 + 0.5, py: 1e15 + 0.5 + 1e-1 } }),
    item('capi-edge-cases-and-errors', 'dd-orient-tiny-scale', 'orientation_index', { params: { ax: 0, ay: 0, bx: 1e-15, by: 1e-15, px: 0.5e-15, py: 0.5e-15 + 1e-30 } }),
    item('capi-edge-cases-and-errors', 'error-simplifydp-neg-tol', 'simplifydp', { a: 'LINESTRING (0 0, 5 5, 10 0)', params: { tolerance: -1.0 } }),
    item('capi-edge-cases-and-errors', 'simplifydp-ring-origin-removal', 'simplifydp', { a: 'POLYGON ((5 0.01, 10 0, 10 10, 0 10, 0 0, 5 0.01))', params: { tolerance: 0.5 }, checkValidOutput: true }),
    item('capi-edge-cases-and-errors', 'mic-zero-tol-default', 'maximum_inscribed_circle', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', params: { tolerance: 0.0 } }),
    item('capi-edge-cases-and-errors', 'error-mic-empty-poly', 'maximum_inscribed_circle', { a: 'POLYGON EMPTY', params: { tolerance: 0.1 } }),
    item('capi-edge-cases-and-errors', 'error-mic-non-areal', 'maximum_inscribed_circle', { a: 'LINESTRING (0 0, 10 0)', params: { tolerance: 0.1 } }),
    item('capi-edge-cases-and-errors', 'lec-poly-obstacles-null-bound', 'largest_empty_circle', { a: 'MULTIPOLYGON (((0 0, 2 0, 2 2, 0 2, 0 0)), ((8 0, 10 0, 10 2, 8 2, 8 0)), ((4 8, 6 8, 6 10, 4 10, 4 8)))', params: { tolerance: 0.01 } }),
    item('capi-edge-cases-and-errors', 'prepared-batch-basic', 'prepared_batch', {
      a: polyWithHole,
      params: {
        queries: ['POINT (2 2)', 'POINT (10 10)', 'POINT (25 25)', 'LINESTRING (-2 10, 22 10)', 'POLYGON ((1 1, 4 1, 4 4, 1 4, 1 1))'],
        xyQueries: [[2, 2], [10, 10], [5, 10], [25, 25]],
      },
    }),
    item('capi-edge-cases-and-errors', 'intersection-prec-zero-grid', 'intersection_prec', { a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', b: 'POLYGON ((5 5, 15 5, 15 15, 5 15, 5 5))', params: { gridSize: 0.0 }, checkValidOutput: true }),
    item('capi-edge-cases-and-errors', 'wkb-xdr-multipoint-with-empty', 'wkb_roundtrip', { a: 'MULTIPOINT ((1 2), EMPTY)', params: { byteOrder: 0, flavor: 2, outputDim: 2 } }),
    item('capi-edge-cases-and-errors', 'wkt-negative-zero', 'wkt_roundtrip', { a: 'POINT (-0.0 0.0)', params: { trim: true } }),
  ];

  const deepWkt = `${'GEOMETRYCOLLECTION ('.repeat(150)}POINT (0 0)${')'.repeat(150)}`;
  const deepWkb = `${'010700000001000000'.repeat(150)}010100000000000000000000000000000000000000`;
  const robustDdCases = [
    item('robust-dd-and-adversarial', 'dd-orient-collinear', 'orientation_index', { params: { ax: 0, ay: 0, bx: 1, by: 1, px: 0.5, py: 0.5 } }),
    item('robust-dd-and-adversarial', 'dd-orient-shewchuk-ccw', 'orientation_index', { params: { ax: 0.5, ay: 0.5, bx: 12, by: 12, px: 24, py: 24.000000000000004 } }),
    item('robust-dd-and-adversarial', 'dd-orient-shewchuk-cw', 'orientation_index', { params: { ax: 0.5, ay: 0.5, bx: 12, by: 12, px: 24.000000000000004, py: 24 } }),
    item('robust-dd-and-adversarial', 'dd-orient-large-scale-1', 'orientation_index', { params: { ax: 1e8, ay: 1e8, bx: 1e8 + 1, by: 1e8 + 1, px: 1e8 + 0.5, py: 1e8 + 0.5 + 1e-7 } }),
    item('robust-dd-and-adversarial', 'dd-orient-large-scale-2', 'orientation_index', { params: { ax: 1e8, ay: 1e8, bx: 1e8 + 1, by: 1e8 + 1, px: 1e8 + 0.5, py: 1e8 + 0.5 - 1e-7 } }),
    item('robust-dd-and-adversarial', 'dd-orient-jts-classic-1', 'orientation_index', { params: { ax: 219.3649559090992, ay: 140.84159161824724, bx: 168.9018919682399, by: -5.713787599646864, px: 186.80814046338352, py: 46.28973405831556 } }),
    item('robust-dd-and-adversarial', 'dd-orient-jts-classic-2', 'orientation_index', { params: { ax: 279.56857838488514, ay: -186.3790522565901, bx: -20.43142161511487, by: 13.620947743409914, px: 0.0, py: 0.0 } }),
    item('robust-dd-and-adversarial', 'dd-seg-intersect-near-parallel', 'segment_intersection', { params: { ax0: 1e7, ay0: 1e7, ax1: 1e7 + 100, ay1: 1e7 + 100.00001, bx0: 1e7, by0: 1e7 + 0.00001, bx1: 1e7 + 100, by1: 1e7 + 100 } }),
    item('robust-dd-and-adversarial', 'dd-seg-intersect-disjoint', 'segment_intersection', { params: { ax0: 0, ay0: 0, ax1: 10, ay1: 10, bx0: 0, by0: 1e-12, bx1: 10, by1: 10 + 1e-12 } }),
    item('robust-dd-and-adversarial', 'dd-large-coord-overlay', 'intersection', {
      a: 'POLYGON ((100000000 100000000, 100000010 100000000, 100000010 100000010, 100000000 100000010, 100000000 100000000))',
      b: 'POLYGON ((100000005.000001 100000005.000001, 100000015 100000005.000001, 100000015 100000015, 100000005.000001 100000015, 100000005.000001 100000005.000001))',
      checkValidOutput: true,
    }),
    item('robust-dd-and-adversarial', 'malformed-wkt-empty-str', 'wkt_roundtrip', { a: '' }),
    item('robust-dd-and-adversarial', 'malformed-wkt-unknown-type', 'wkt_roundtrip', { a: 'FOOBAR (1 2)' }),
    item('robust-dd-and-adversarial', 'malformed-wkt-unbalanced', 'wkt_roundtrip', { a: 'POLYGON ((0 0, 1 0, 1 1, 0 1, 0 0)' }),
    item('robust-dd-and-adversarial', 'malformed-wkt-unclosed-ring', 'wkt_roundtrip', { a: 'POLYGON ((0 0, 1 0, 1 1, 0 1))', params: { fixStructure: false } }),
    item('robust-dd-and-adversarial', 'edge-short-ring-invalid', 'is_valid_detail', { a: 'POLYGON ((0 0, 1 0, 0 0))' }),
    item('robust-dd-and-adversarial', 'malformed-wkt-single-coord', 'wkt_roundtrip', { a: 'POINT (1)' }),
    item('robust-dd-and-adversarial', 'malformed-wkt-trailing-junk', 'wkt_roundtrip', { a: 'POINT (1 2) GARBAGE' }),
    item('robust-dd-and-adversarial', 'malformed-wkb-empty', 'wkb_roundtrip', { a: '', formatA: 'hexwkb' }),
    item('robust-dd-and-adversarial', 'malformed-wkb-truncated', 'wkb_roundtrip', { a: '0101000000000000', formatA: 'hexwkb' }),
    item('robust-dd-and-adversarial', 'malformed-wkb-truncated-ring', 'wkb_roundtrip', { a: '010300000001000000050000000000000000000000', formatA: 'hexwkb' }),
    item('robust-dd-and-adversarial', 'malformed-wkb-bad-type', 'wkb_roundtrip', { a: '01efbeadde0000000000000000', formatA: 'hexwkb' }),
    item('robust-dd-and-adversarial', 'malformed-wkb-oom-point-count', 'wkb_roundtrip', { a: '0102000000ffffffff0000000000000000', formatA: 'hexwkb' }),
    item('robust-dd-and-adversarial', 'malformed-wkb-oom-ring-count', 'wkb_roundtrip', { a: '0103000000ffffffff01000000', formatA: 'hexwkb' }),
    item('robust-dd-and-adversarial', 'malformed-wkb-non-hex', 'wkb_roundtrip', { a: '01ZZZZ0000', formatA: 'hexwkb' }),
    item('robust-dd-and-adversarial', 'malformed-wkb-odd-len', 'wkb_roundtrip', { a: '0101000', formatA: 'hexwkb' }),
    item('robust-dd-and-adversarial', 'malformed-geojson-syntax', 'geojson_roundtrip', { a: '{"type": "Point", "coordinates": [1, ', formatA: 'geojson' }),
    item('robust-dd-and-adversarial', 'malformed-geojson-bad-type', 'geojson_roundtrip', { a: '{"type":"Circle","coordinates":[0,0]}', formatA: 'geojson' }),
    item('robust-dd-and-adversarial', 'malformed-wkt-deep-nesting', 'wkt_roundtrip', { a: deepWkt }),
    item('robust-dd-and-adversarial', 'malformed-wkb-deep-nesting', 'wkb_roundtrip', { a: deepWkb, formatA: 'hexwkb' }),
  ];

  const scalingCases = buildScalingSuite();

  const concurrencySource = [
    ...ioCases,
    ...predicateCases,
    ...overlayCases,
    ...bufferCurveDistanceCases,
    ...validHullCases,
    ...advancedCases,
    ...zmCases,
    ...curvedCases,
    ...edgeAndErrorCases,
    ...robustDdCases,
  ];
  const concurrencyCases = concurrencySource.map((entry, idx) => ({
    ...entry,
    id: `concurrency-and-determinism:m${idx + 1}:${entry.id.includes(':malformed-') ? 'malformed-' : entry.id.includes(':error-') ? 'error-' : ''}${entry.op}`,
  }));

  return new Map([
    ['capi-io-dimensions', ioCases],
    ['capi-predicates-prepared', predicateCases],
    ['capi-overlay-precision-grid', overlayCases],
    ['capi-buffer-curves-distance', bufferCurveDistanceCases],
    ['capi-valid-simplify-hulls-construct', validHullCases],
    ['capi-triangulate-coverage-cluster-index', advancedCases],
    ['capi-zm-preservation', zmCases],
    ['capi-curved-geometries', curvedCases],
    ['capi-edge-cases-and-errors', edgeAndErrorCases],
    ['scaling-and-stress', scalingCases],
    ['robust-dd-and-adversarial', robustDdCases],
    ['concurrency-and-determinism', concurrencyCases],
  ]);
}

export const SUITE_METADATA = [
  { id: 'xml-general-overlay', category: 'overlay', threads: 1, units: ['overlay', 'noding', 'precision', 'curves'] },
  { id: 'xml-general-predicates', category: 'relate', threads: 1, units: ['relate', 'geom', 'algo'] },
  { id: 'xml-general-buffer-construct', category: 'buffer-construct', threads: 1, units: ['buffer', 'valid', 'simplify', 'algo', 'geom'] },
  { id: 'xml-validate-relate', category: 'relate', threads: 1, units: ['relate', 'algo'] },
  { id: 'xml-issue-regressions', category: 'regressions', threads: 1, units: ['overlay', 'buffer', 'valid', 'relate', 'io'] },
  { id: 'xml-misc', category: 'misc', threads: 1, units: ['polygonize', 'linemerge', 'valid', 'overlay', 'io'] },
  { id: 'xml-robust', category: 'robust', threads: 1, units: ['overlay', 'noding', 'precision', 'algo'] },
  { id: 'capi-io-dimensions', category: 'io-geom', threads: 1, units: ['io', 'geom', 'curves', 'capi'] },
  { id: 'capi-predicates-prepared', category: 'relate', threads: 1, units: ['relate', 'geom', 'index', 'capi'] },
  { id: 'capi-overlay-precision-grid', category: 'overlay', threads: 1, units: ['overlay', 'precision', 'noding', 'polygonize', 'linemerge', 'capi'] },
  { id: 'capi-buffer-curves-distance', category: 'buffer-distance', threads: 1, units: ['buffer', 'curves', 'distance', 'linearref', 'capi'] },
  { id: 'capi-valid-simplify-hulls-construct', category: 'valid-simplify', threads: 1, units: ['valid', 'simplify', 'algo', 'capi'] },
  { id: 'capi-triangulate-coverage-cluster-index', category: 'triangulate-coverage-index', threads: 1, units: ['triangulate', 'coverage', 'cluster', 'index', 'capi'] },
  { id: 'capi-zm-preservation', category: 'zm-dimensions', threads: 1, units: ['geom', 'io', 'overlay', 'simplify', 'linearref', 'polygonize', 'linemerge', 'coverage', 'capi'] },
  { id: 'capi-curved-geometries', category: 'curved', threads: 1, units: ['curves', 'geom', 'io', 'distance', 'relate', 'noding', 'precision', 'polygonize', 'capi'] },
  { id: 'capi-edge-cases-and-errors', category: 'edge-errors', threads: 1, units: ['geom', 'io', 'algo', 'relate', 'overlay', 'buffer', 'distance', 'linearref', 'valid', 'simplify', 'polygonize', 'cluster', 'index', 'capi'] },
  { id: 'scaling-and-stress', category: 'scaling', threads: 1, timeoutMs: 30000, units: ['index', 'relate', 'overlay', 'coverage', 'triangulate', 'cluster', 'distance', 'buffer', 'simplify', 'valid', 'capi'] },
  { id: 'robust-dd-and-adversarial', category: 'dd-adversarial', threads: 1, units: ['algo', 'io', 'overlay', 'capi'] },
  { id: 'concurrency-and-determinism', category: 'concurrency', threads: 4, units: ['capi', 'geom', 'overlay', 'relate', 'buffer', 'curves', 'io'] },
];

export const UNIT_MAP = {
  geom: ['xml-general-predicates', 'capi-io-dimensions', 'capi-predicates-prepared', 'capi-zm-preservation', 'capi-curved-geometries'],
  io: ['capi-io-dimensions', 'capi-zm-preservation', 'capi-curved-geometries', 'capi-edge-cases-and-errors', 'robust-dd-and-adversarial', 'xml-misc'],
  algo: ['robust-dd-and-adversarial', 'xml-general-predicates', 'capi-valid-simplify-hulls-construct', 'capi-edge-cases-and-errors'],
  index: ['capi-triangulate-coverage-cluster-index', 'capi-predicates-prepared', 'capi-edge-cases-and-errors', 'scaling-and-stress'],
  noding: ['xml-general-overlay', 'xml-robust', 'capi-overlay-precision-grid', 'capi-curved-geometries'],
  precision: ['xml-general-overlay', 'xml-robust', 'capi-overlay-precision-grid', 'capi-edge-cases-and-errors'],
  relate: ['xml-general-predicates', 'xml-validate-relate', 'capi-predicates-prepared', 'capi-edge-cases-and-errors', 'scaling-and-stress'],
  overlay: ['xml-general-overlay', 'xml-robust', 'capi-overlay-precision-grid', 'capi-zm-preservation', 'xml-issue-regressions', 'scaling-and-stress'],
  buffer: ['xml-general-buffer-construct', 'capi-buffer-curves-distance', 'capi-edge-cases-and-errors', 'scaling-and-stress'],
  distance: ['xml-general-buffer-construct', 'capi-buffer-curves-distance', 'capi-curved-geometries', 'capi-edge-cases-and-errors', 'scaling-and-stress'],
  linearref: ['capi-buffer-curves-distance', 'capi-zm-preservation', 'capi-edge-cases-and-errors'],
  valid: ['xml-general-buffer-construct', 'capi-valid-simplify-hulls-construct', 'capi-edge-cases-and-errors', 'xml-misc', 'scaling-and-stress'],
  simplify: ['xml-general-buffer-construct', 'capi-valid-simplify-hulls-construct', 'capi-zm-preservation', 'capi-edge-cases-and-errors', 'scaling-and-stress'],
  polygonize: ['xml-misc', 'capi-overlay-precision-grid', 'capi-zm-preservation', 'capi-curved-geometries', 'capi-edge-cases-and-errors'],
  linemerge: ['xml-misc', 'capi-overlay-precision-grid', 'capi-zm-preservation', 'capi-edge-cases-and-errors'],
  triangulate: ['capi-triangulate-coverage-cluster-index', 'scaling-and-stress'],
  coverage: ['capi-triangulate-coverage-cluster-index', 'capi-zm-preservation', 'scaling-and-stress'],
  cluster: ['capi-triangulate-coverage-cluster-index', 'capi-edge-cases-and-errors', 'scaling-and-stress'],
  curves: ['capi-io-dimensions', 'capi-buffer-curves-distance', 'capi-curved-geometries', 'xml-general-overlay'],
  capi: ['capi-io-dimensions', 'capi-predicates-prepared', 'capi-overlay-precision-grid',
    'capi-buffer-curves-distance', 'capi-valid-simplify-hulls-construct',
    'capi-triangulate-coverage-cluster-index', 'capi-zm-preservation',
    'capi-curved-geometries', 'capi-edge-cases-and-errors', 'scaling-and-stress',
    'robust-dd-and-adversarial', 'concurrency-and-determinism'],
};
