import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { parseConfig } from '../../src/config.ts';
import { language } from '../../src/languages/index.ts';
import {
  GEOS_PINNED_COMMIT, PROTOCOL_VERSION,
  canonicalizeGeometry, compareGeometries, compareNumbers, compareResponse, geometryStats, parseWkt, readTarArchive,
} from '../../examples/geos/oracle/lib.mjs';
import {
  SUITE_METADATA, UNIT_MAP, buildCapiSuites, parseXmlTestFile,
} from '../../examples/geos/oracle/suites.mjs';

it('validates the GEOS migration configuration, source scope, and policy', () => {
  const configDir = resolve('examples/geos');
  const raw = JSON.parse(readFileSync(resolve(configDir, 'migration.config.json'), 'utf8'));
  const spec = parseConfig(raw, configDir);
  expect(spec.name).toBe('geos-rs');
  expect(spec.source.languages).toEqual(['cpp']);
  expect(spec.target.language).toBe('rust');
  expect(language(spec, 'cpp').id).toBe('cpp');
  expect(language(spec, 'rust').id).toBe('rust');
  expect(spec.policy.allowExternalDependencies).toBe(false);
  expect(spec.checks.offline).toBe(false);
  expect(spec.source.exclude).not.toContain('include/geos/vend');
  expect(spec.source.exclude).not.toContain('src/deps');
  expect(spec.source.include).not.toContain('include/geos/**');
  expect(spec.source.include).not.toContain('src/**');
  for (const ambiguous of ['geos', 'geo', 'wkt', 'wkb', 'geojson', 'proj']) {
    expect(spec.policy.prohibitedDependencies).not.toContain(ambiguous);
  }
  expect(spec.target.oracle?.command).toContain('oracle.mjs');
  expect(spec.target.oracle?.command).toContain('verify');
  expect(spec.target.oracle?.command).toContain('--release');
  expect(spec.target.oracle?.command).toContain('--profile release');
  expect(spec.target.oracle?.network).toBe('none');
  const guidanceText = spec.guidance.join('\n');
  expect(guidanceText).toContain(GEOS_PINNED_COMMIT);
  expect(guidanceText).toContain(PROTOCOL_VERSION);
  expect(guidanceText).toContain('do not emit extern "C"');
  expect(guidanceText).toContain('prepared_batch');
  expect(guidanceText.length).toBeLessThan(9500);
});

it('keeps protocol.json aligned with every C-API suite operation', () => {
  const protocol = JSON.parse(readFileSync(resolve('examples/geos/oracle/protocol.json'), 'utf8'));
  expect(protocol.protocol).toBe(PROTOCOL_VERSION);
  const allDeclared = new Set([...protocol.operations.xmlTester, ...protocol.operations.capi]);
  const specKeys = new Set(Object.keys(protocol.operationSpecs));
  expect(specKeys).toEqual(allDeclared);

  const capiSuites = buildCapiSuites();
  const exercised = new Set();
  for (const cases of capiSuites.values()) {
    for (const entry of cases) {
      expect(allDeclared.has(entry.op)).toBe(true);
      exercised.add(entry.op);
    }
  }
  for (const op of protocol.operations.capi) {
    expect(exercised.has(op)).toBe(true);
  }
});

it('parses OGC, 3D/ZM, EMPTY, curved arcs, and nested EMPTY WKT accurately', () => {
  const poly = parseWkt('POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (2 2, 2 8, 8 8, 8 2, 2 2))');
  const stats = geometryStats(poly);
  expect(stats.type).toBe('POLYGON');
  expect(stats.empty).toBe(false);
  expect(stats.area).toBeCloseTo(64, 10);
  expect(stats.ringsClosed).toBe(true);
  expect(stats.bbox).toEqual([0, 0, 10, 10]);

  expect(geometryStats(parseWkt('POLYGON ( EMPTY )')).empty).toBe(true);
  expect(geometryStats(parseWkt('POLYGON ((0 0, 4 0, 4 4, 0 4, 0 0), EMPTY)')).area).toBeCloseTo(16, 10);
  expect(parseWkt('MULTIPOINT (EMPTY)').empty).toBe(false);
  expect(parseWkt('MULTIPOINT (EMPTY)').geometries).toHaveLength(1);
  expect(parseWkt('MULTIPOINT EMPTY').empty).toBe(true);
  expect(geometryStats(parseWkt('POINT ZM (1 2 3 4)')).coordCount).toBe(1);

  const curvePoly = geometryStats(parseWkt('CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0))'));
  expect(curvePoly.hasCurved).toBe(true);
  expect(curvePoly.area).toBeCloseTo(8 * Math.PI, 10);
  expect(curvePoly.length).toBeCloseTo(4 * Math.PI * Math.SQRT2, 10);
  expect(curvePoly.bbox?.[0]).toBeCloseTo(2 - 2 * Math.SQRT2, 10);
  expect(curvePoly.bbox?.[2]).toBeCloseTo(2 + 2 * Math.SQRT2, 10);

  expect(geometryStats(parseWkt('COMPOUNDCURVE (CIRCULARSTRING (0 0, 1 1, 2 0), EMPTY)')).hasCurved).toBe(true);
  expect(geometryStats(parseWkt('CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0), EMPTY)')).hasCurved).toBe(true);
});

it('canonicalizes rings, NaN ordinates, and CompoundCurves while preserving dim modifiers', () => {
  const a = 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))';
  const b = 'POLYGON ((10 10, 10 0, 0 0, 0 10, 10 10))';
  expect(compareGeometries(a, b, 'exact').ok).toBe(true);
  expect(compareGeometries(a, b, 'exact-unnormalized').ok).toBe(false);
  expect(canonicalizeGeometry(parseWkt(a))).toEqual(canonicalizeGeometry(parseWkt(b)));

  const cc1 = 'COMPOUNDCURVE (CIRCULARSTRING (0 0, 1 1, 2 0), (2 0, 4 0))';
  const cc2 = 'COMPOUNDCURVE ((4 0, 2 0), CIRCULARSTRING (2 0, 1 1, 0 0))';
  expect(compareGeometries(cc1, cc2, 'exact').ok).toBe(true);

  const nanA = 'MULTIPOINT Z ((1 2 NaN), (1 2 3), (0 0 0))';
  const nanB = 'MULTIPOINT Z ((0 0 0), (1 2 3), (1 2 NaN))';
  expect(compareGeometries(nanA, nanB, 'exact').ok).toBe(true);

  expect(compareGeometries('POINT Z (1 2 3)', 'POINT M (1 2 3)', 'exact').ok).toBe(false);
  expect(compareGeometries('POINT Z EMPTY', 'POINT M EMPTY', 'overlay').ok).toBe(false);
  expect(compareGeometries('POINT EMPTY', 'POLYGON EMPTY', 'overlay').ok).toBe(false);
  expect(compareGeometries('LINESTRING Z (0 0 10, 10 0 20)', 'LINESTRING Z (0 0 99, 10 0 20)', 'overlay').ok).toBe(false);
  expect(compareGeometries('LINESTRING Z (0 0 NaN, 10 0 20)', 'LINESTRING Z (0 0 10, 10 0 20)', 'overlay').ok).toBe(false);
});

it('enforces Hausdorff distance even beyond 2000 boundary segments', () => {
  const buildRing = (n: number, dentIndex: number, dentAmount: number) => {
    const pts = [];
    for (let i = 0; i < n; i += 1) {
      const ang = (2 * Math.PI * i) / n;
      const r = i === dentIndex ? 100 - dentAmount : 100;
      pts.push(`${(r * Math.cos(ang)).toFixed(6)} ${(r * Math.sin(ang)).toFixed(6)}`);
    }
    pts.push(pts[0]);
    return `POLYGON ((${pts.join(', ')}))`;
  };
  const expected = buildRing(2200, -1, 0);
  const dented = buildRing(2200, 550, 5);
  expect(compareGeometries(expected, expected, 'buffer', { distance: 2 }).ok).toBe(true);
  expect(compareGeometries(dented, expected, 'buffer', { distance: 2 }).ok).toBe(false);
});

it('enforces BufferResultMatcher tolerances and rejects shifted or bloated buffers', () => {
  const expected = 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))';
  const slight = 'POLYGON ((0 0, 10.001 0, 10.001 10, 0 10, 0 0))';
  const shifted = 'POLYGON ((0.5 0, 10.5 0, 10.5 10, 0.5 10, 0.5 0))';
  const bloated = 'POLYGON ((0 0, 11 0, 11 11, 0 11, 0 0))';

  expect(compareGeometries(slight, expected, 'buffer', { distance: 2 }).ok).toBe(true);
  expect(compareGeometries(shifted, expected, 'buffer', { distance: 2 }).ok).toBe(false);
  expect(compareGeometries(bloated, expected, 'buffer', { distance: 2 }).ok).toBe(false);
  expect(compareGeometries('LINESTRING (0 0, 10 0)', expected, 'buffer', { distance: 2 }).ok).toBe(false);
});

it('rejects forged nearest_points, overlayareatest, MIC/LEC, MST, clusters, ordered collections, and validity details', () => {
  expect(compareNumbers('NaN', 'NaN')).toBe(true);
  expect(compareNumbers('Inf', 'Inf')).toBe(true);
  expect(compareNumbers(1e-12, 0)).toBe(true);
  expect(compareNumbers(1.0, 1.1)).toBe(false);

  const npReq = { id: 'np1', op: 'nearest_points', a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', b: 'LINESTRING (15 0, 15 10)' };
  const npExp = { id: 'np1', ok: true, kind: 'number_array', value: [10, 0, 15, 0] };
  expect(compareResponse(npReq, { id: 'np1', ok: true, kind: 'number_array', value: [10, 5, 15, 5] }, npExp).ok).toBe(true);
  expect(compareResponse(npReq, { id: 'np1', ok: true, kind: 'number_array', value: [0, 0, 5, 0] }, npExp).ok).toBe(false);

  const r = 2 * Math.SQRT2;
  const ang = (11.25 * Math.PI) / 180;
  const arcX = 2 + r * Math.cos(ang);
  const arcY = 2 + r * Math.sin(ang);
  const farX = 2 + (r + 5) * Math.cos(ang);
  const farY = 2 + (r + 5) * Math.sin(ang);
  const npCurveReq = {
    id: 'np-curve',
    op: 'nearest_points',
    a: 'CURVEPOLYGON (CIRCULARSTRING (0 0, 4 0, 4 4, 0 4, 0 0))',
    b: `POINT (${farX} ${farY})`,
  };
  const npCurveExp = { id: 'np-curve', ok: true, kind: 'number_array', value: [arcX, arcY, farX, farY] };
  expect(compareResponse(npCurveReq, npCurveExp, npCurveExp).ok).toBe(true);
  expect(compareResponse(npCurveReq, { id: 'np-curve', ok: true, kind: 'number_array', value: [arcX + 0.05, arcY, farX + 0.05, farY] }, npCurveExp).ok).toBe(false);

  const micZeroReq = { id: 'mic0', op: 'maximum_inscribed_circle', a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', params: { tolerance: 0.0 } };
  const micZeroExp = { id: 'mic0', ok: true, kind: 'geometry', wkt: 'LINESTRING (5 5, 5 0)' };
  expect(compareResponse(micZeroReq, { id: 'mic0', ok: true, kind: 'geometry', wkt: 'LINESTRING (5.004 5.004, 5.004 0)' }, micZeroExp).ok).toBe(true);

  const oaReq = { id: 'oa1', op: 'overlayareatest', checkValidOutput: true };
  const oaExp = { id: 'oa1', ok: true, kind: 'json', outputValid: true, value: { valid: true, score: 0, areaU: 15, areaI: 5, areaDab: 5, areaDba: 5, areaSD: 10 } };
  expect(compareResponse(oaReq, oaExp, oaExp).ok).toBe(true);
  expect(compareResponse(oaReq, { ...oaExp, value: { ...oaExp.value, areaU: 0 } }, oaExp).ok).toBe(false);
  expect(compareResponse(oaReq, { ...oaExp, value: { ...oaExp.value, score: -0.1 } }, oaExp).ok).toBe(false);

  const micReq = { id: 'mic1', op: 'maximum_inscribed_circle', a: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', params: { tolerance: 0.01 } };
  const micExp = { id: 'mic1', ok: true, kind: 'geometry', wkt: 'LINESTRING (5 5, 5 0)' };
  expect(compareResponse(micReq, { id: 'mic1', ok: true, kind: 'geometry', wkt: 'LINESTRING (5 5, 10 5)' }, micExp).ok).toBe(true);
  expect(compareResponse(micReq, { id: 'mic1', ok: true, kind: 'geometry', wkt: 'LINESTRING (50 50, 55 50)' }, micExp).ok).toBe(false);
  expect(compareResponse(micReq, { id: 'mic1', ok: true, kind: 'geometry', wkt: 'NOT WKT' }, micExp).ok).toBe(false);

  const lecReq = { id: 'lec1', op: 'largest_empty_circle', a: 'MULTIPOINT ((0 0), (10 0), (10 10), (0 10))', b: 'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))', params: { tolerance: 0.01 } };
  const lecExp = { id: 'lec1', ok: true, kind: 'geometry', wkt: 'LINESTRING (5 5, 0 0)' };
  expect(compareResponse(lecReq, { id: 'lec1', ok: true, kind: 'geometry', wkt: 'LINESTRING (5 5, 10 10)' }, lecExp).ok).toBe(true);
  expect(compareResponse(lecReq, { id: 'lec1', ok: true, kind: 'geometry', wkt: 'LINESTRING (-5 5, 0 0)' }, lecExp).ok).toBe(false);

  const lecNullBoundReq = { id: 'lec2', op: 'largest_empty_circle', a: 'MULTIPOINT ((0 0), (10 0), (10 10), (0 10))', params: { tolerance: 0.01 } };
  const lecNullBoundExp = { id: 'lec2', ok: true, kind: 'geometry', wkt: 'LINESTRING (5 5, 0 0)' };
  expect(compareResponse(lecNullBoundReq, { id: 'lec2', ok: true, kind: 'geometry', wkt: 'LINESTRING (5 5, 10 0)' }, lecNullBoundExp).ok).toBe(true);
  expect(compareResponse(lecNullBoundReq, { id: 'lec2', ok: true, kind: 'geometry', wkt: 'LINESTRING (-5 -5, 0 0)' }, lecNullBoundExp).ok).toBe(false);

  const mwReq = { id: 'mw1', op: 'minimum_width', a: 'POLYGON ((0 0, 10 0, 10 4, 0 4, 0 0))' };
  const mwExp = { id: 'mw1', ok: true, kind: 'geometry', wkt: 'LINESTRING (0 0, 0 4)' };
  expect(compareResponse(mwReq, { id: 'mw1', ok: true, kind: 'geometry', wkt: 'LINESTRING (5 0, 5 4)' }, mwExp).ok).toBe(true);
  expect(compareResponse(mwReq, { id: 'mw1', ok: true, kind: 'geometry', wkt: 'LINESTRING (0 0, 4 0)' }, mwExp).ok).toBe(false);

  const stReq = {
    id: 'st1',
    op: 'strtree_scenario',
    geoms: ['POINT (1 1)', 'POINT (1 1)', 'POINT (1 1)', 'POINT (5 5)'],
    params: { removes: [1], queries: ['POINT (1 1)'], nearestQueries: ['POINT (1 1)'] },
  };
  const stExp = { id: 'st1', ok: true, kind: 'json', value: { removed: [true], queries: [[0, 2]], nearest: [0], remaining: [0, 2, 3] } };
  expect(compareResponse(stReq, { id: 'st1', ok: true, kind: 'json', value: { removed: [true], queries: [[0, 2]], nearest: [2], remaining: [0, 2, 3] } }, stExp).ok).toBe(true);
  expect(compareResponse(stReq, { id: 'st1', ok: true, kind: 'json', value: { removed: [true], queries: [[0, 2]], nearest: [1], remaining: [0, 2, 3] } }, stExp).ok).toBe(false);
  expect(compareResponse(stReq, { id: 'st1', ok: true, kind: 'json', value: { removed: [true], queries: [[0, 2]], nearest: [3], remaining: [0, 2, 3] } }, stExp).ok).toBe(false);

  expect(compareGeometries('MULTILINESTRING ((0 0, 10 0), (0 0, 10 0))', 'MULTILINESTRING ((0 0, 10 0))', 'overlay').ok).toBe(false);
  expect(compareGeometries(
    'GEOMETRYCOLLECTION (POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0)))',
    'GEOMETRYCOLLECTION (POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0)), POINT (0 0))',
    'overlay',
  ).ok).toBe(false);
  expect(compareGeometries(
    'LINESTRING Z (0 0 10, 5 0 99, 10 0 20)',
    'LINESTRING Z (0 0 10, 5 0 15, 10 0 20)',
    'overlay',
  ).ok).toBe(false);
  expect(compareGeometries(
    'LINESTRING Z (0 0 10, 3 0 99, 10 0 20)',
    'LINESTRING Z (0 0 10, 10 0 20)',
    'overlay',
  ).ok).toBe(false);
  expect(compareGeometries(
    'LINESTRING Z (0 0 10, 3 0 13, 10 0 20)',
    'LINESTRING Z (0 0 10, 10 0 20)',
    'overlay',
  ).ok).toBe(true);
  expect(compareGeometries(
    'GEOMETRYCOLLECTION (POINT (1 2), LINESTRING Z (0 0 10, 10 0 20))',
    'GEOMETRYCOLLECTION (POINT (1 2), LINESTRING Z (0 0 10, 5 0 15, 10 0 20))',
    'overlay',
  ).ok).toBe(true);
  expect(compareGeometries(
    'MULTILINESTRING ((0 0, 10 0), (45 0, 55 0), (90 0, 100 0), (0 0, 10 0), (0 0, 10 0), (0 0, 10 0), (0 0, 10 0), (0 0, 10 0), (0 0, 10 0), (0 0, 10 0))',
    'MULTILINESTRING ((0 0, 100 0))',
    'overlay',
  ).ok).toBe(false);
  expect(compareGeometries(
    'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (0 0, 12 0, 12 12, 0 12, 0 0))',
    'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))',
    'overlay',
  ).ok).toBe(false);

  const mstReq = {
    id: 'm1',
    op: 'minimum_spanning_tree',
    geoms: ['LINESTRING (0 0, 1 0)', 'LINESTRING (1 0, 1 1)', 'LINESTRING (1 1, 0 0)', 'LINESTRING (10 0, 11 0)'],
  };
  const mstExp = { id: 'm1', ok: true, kind: 'json', value: { selectedCount: 3, selected: [0, 1, 3], componentGroups: [[0, 1], [3]], totalLength: 3.0 } };
  expect(compareResponse(mstReq, mstExp, mstExp).ok).toBe(true);
  expect(compareResponse(mstReq, { id: 'm1', ok: true, kind: 'json', value: { selectedCount: 3, selected: [0, 1, 2], componentGroups: [[0, 1, 2]], totalLength: 3.0 } }, mstExp).ok).toBe(false);
  expect(compareResponse(mstReq, { id: 'm1', ok: true, kind: 'json', value: { selectedCount: 3, selected: [0, 1, 3], componentGroups: [[0, 1], [3]], totalLength: 9.0 } }, mstExp).ok).toBe(false);
  expect(compareResponse(mstReq, { id: 'm1', ok: true, kind: 'json', value: { selectedCount: 3, selected: [0, 1, 3], componentGroups: [[0, 3], [1]], totalLength: 3.0 } }, mstExp).ok).toBe(false);

  const mbcReq = { id: 'mbc1', op: 'minimum_bounding_circle' };
  const mbcExp = {
    id: 'mbc1',
    ok: true,
    kind: 'json',
    value: {
      radius: 10,
      center: 'POINT (0 0)',
      circle: 'POLYGON ((10 0, 0 10, -10 0, 0 -10, 10 0))',
    },
  };
  const fakeSquare = 'POLYGON ((-8.86227 -8.86227, 8.86227 -8.86227, 8.86227 8.86227, -8.86227 8.86227, -8.86227 -8.86227))';
  expect(compareResponse(mbcReq, { ...mbcExp, value: { ...mbcExp.value, circle: fakeSquare } }, mbcExp).ok).toBe(false);

  const clusterReq = { id: 'c1', op: 'cluster_dbscan' };
  const clusterExp = { id: 'c1', ok: true, kind: 'json', value: { numClusters: 2, assignments: [0, 0, 1, 1, -1], clusters: [[0, 1], [2, 3]] } };
  expect(compareResponse(clusterReq, { id: 'c1', ok: true, kind: 'json', value: { numClusters: 2, assignments: [1, 1, 0, 0, -1], clusters: [[3, 2], [1, 0]] } }, clusterExp).ok).toBe(true);
  expect(compareResponse(clusterReq, { id: 'c1', ok: true, kind: 'json', value: { numClusters: 2, assignments: [0, 0, 1, 1, 1], clusters: [[0, 1], [2, 3]] } }, clusterExp).ok).toBe(false);

  const spReq = { id: 'sp1', op: 'shared_paths' };
  const spExp = { id: 'sp1', ok: true, kind: 'geometry', wkt: 'GEOMETRYCOLLECTION (MULTILINESTRING ((0 0, 10 0)), MULTILINESTRING ((20 0, 30 0)))' };
  const spSwapped = { id: 'sp1', ok: true, kind: 'geometry', wkt: 'GEOMETRYCOLLECTION (MULTILINESTRING ((20 0, 30 0)), MULTILINESTRING ((0 0, 10 0)))' };
  expect(compareResponse(spReq, spSwapped, spExp).ok).toBe(false);

  const vorReq = { id: 'v1', op: 'voronoi_diagram', params: { preserveOrder: true } };
  const vorExp = { id: 'v1', ok: true, kind: 'geometry', wkt: 'GEOMETRYCOLLECTION (POLYGON ((0 0, 5 0, 5 5, 0 5, 0 0)), POLYGON ((5 0, 10 0, 10 5, 5 5, 5 0)))' };
  const vorSwapped = { id: 'v1', ok: true, kind: 'geometry', wkt: 'GEOMETRYCOLLECTION (POLYGON ((5 0, 10 0, 10 5, 5 5, 5 0)), POLYGON ((0 0, 5 0, 5 5, 0 5, 0 0)))' };
  expect(compareResponse(vorReq, vorSwapped, vorExp).ok).toBe(false);

  const gjReq = { id: 'g1', op: 'geojson_roundtrip', params: { indent: 2 } };
  const gjExp = { id: 'g1', ok: true, kind: 'json', value: { geojson: { type: 'Point', coordinates: [1, 2] }, wkt: 'POINT (1 2)', raw: '{\n  "type": "Point",\n  "coordinates": [1, 2]\n}' } };
  expect(compareResponse(gjReq, { id: 'g1', ok: true, kind: 'json', value: { geojson: { type: 'Point', coordinates: [1, 2] }, wkt: 'POINT (1 2)', raw: '{"type":"Point","coordinates":[1,2]}' } }, gjExp).ok).toBe(false);
  expect(compareResponse(gjReq, { id: 'g1', ok: true, kind: 'json', value: { geojson: { type: 'Point', coordinates: [1, 2] }, wkt: 'POINT (1 2)', raw: '{\n    "type": "Point",\n    "coordinates": [1, 2]\n}' } }, gjExp).ok).toBe(false);
  expect(compareResponse(gjReq, gjExp, gjExp).ok).toBe(true);

  const pbReq = { id: 'pb1', op: 'prepared_batch' };
  const pbExp = { id: 'pb1', ok: true, kind: 'json', value: { intersects: [true], contains: [true], covers: [true], disjoint: [false] } };
  expect(compareResponse(pbReq, { id: 'pb1', ok: true, kind: 'json', value: { ...pbExp.value, extra: 1 } }, pbExp).ok).toBe(false);

  const vdReq = { id: 'vd1', op: 'is_valid_detail' };
  const vdValidExp = { id: 'vd1', ok: true, kind: 'json', value: { valid: true, reason: '', location: '' } };
  expect(compareResponse(vdReq, { id: 'vd1', ok: true, kind: 'json', value: { valid: true, reason: 'unexpected', location: '' } }, vdValidExp).ok).toBe(false);
  const vdErrExp = { id: 'vd1', ok: true, kind: 'json', value: { valid: false, reason: 'Self-intersection', location: 'POINT (5 5)' } };
  expect(compareResponse(vdReq, { id: 'vd1', ok: true, kind: 'json', value: { valid: false, reason: 'Hole lies outside shell', location: 'POINT (5 5)' } }, vdErrExp).ok).toBe(false);

  const errExp = { id: 'e1', ok: false, error: 'ParseException' };
  expect(compareResponse({ id: 'e1', op: 'wkt_roundtrip' }, { id: 'e1', ok: false, error: '' }, errExp).ok).toBe(false);
  expect(compareResponse({ id: 'e1', op: 'wkt_roundtrip' }, { id: 'e1', ok: false, error: 'not implemented' }, errExp).ok).toBe(false);
  expect(compareResponse({ id: 'e1', op: 'wkt_roundtrip' }, { id: 'e1', ok: false, error: 'Unknown C-API op: wkt_roundtrip' }, errExp).ok).toBe(false);
  expect(compareResponse({ id: 'e1', op: 'wkt_roundtrip' }, { id: 'e1', ok: false, error: 'invalid wkt' }, errExp).ok).toBe(true);
});

it('parses XMLTester cases including reversed binary union and maintains coherent 19-suite definitions', () => {
  const xml = `<run>
    <precisionModel scale="10.0" offsetx="1.5" offsety="-2.5" />
    <geometryOperation>com.vividsolutions.jtstest.geomop.PreparedGeometryOperation</geometryOperation>
    <!-- ignored comment -->
    <case>
      <desc>sample</desc>
      <a>POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))</a>
      <b>POLYGON ((5 0, 15 0, 15 10, 5 10, 5 0))</b>
      <test><op name="union" arg1="B" arg2="A">POLYGON ((0 0, 15 0, 15 10, 0 10, 0 0))</op></test>
      <test><op name="union" arg1="A">POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))</op></test>
      <test><op name="equalsExact" arg1="A" arg2="B" arg3="0.01">false</op></test>
      <test><op name="line_dissolve" arg1="A">LINESTRING (0 0, 10 0)</op></test>
    </case>
  </run>`;
  const parsed = parseXmlTestFile(xml, 'xml-general-overlay', 'general/sample.xml');
  expect(parsed).toHaveLength(4);
  expect(parsed[0].req.precision).toEqual({ type: 'FIXED', scale: 10, offsetX: 1.5, offsetY: -2.5 });
  expect(parsed[0].req.prepared).toBe(true);
  expect(Object.hasOwn(parsed[0].req, 'b')).toBe(true);
  expect(Object.hasOwn(parsed[1].req, 'b')).toBe(false);
  expect(parsed[2].req.params).toEqual({ tolerance: 0.01 });
  expect(Object.hasOwn(parsed[3].req, 'b')).toBe(false);

  expect(SUITE_METADATA).toHaveLength(19);
  const capiSuites = buildCapiSuites();
  expect(capiSuites.size).toBe(12);
  const suiteIds = new Set(SUITE_METADATA.map(s => s.id));
  const seenIds = new Set<string>();
  for (const [suiteId, cases] of capiSuites) {
    expect(suiteIds.has(suiteId)).toBe(true);
    expect(cases.length).toBeGreaterThan(0);
    for (const entry of cases) {
      expect(seenIds.has(entry.id)).toBe(false);
      seenIds.add(entry.id);
    }
  }
  for (const caseIds of Object.values(UNIT_MAP)) {
    for (const id of caseIds) expect(suiteIds.has(id)).toBe(true);
  }
  const polyCurved = capiSuites.get('capi-curved-geometries')?.find(entry => entry.id === 'capi-curved-geometries:polygonize-curved');
  expect(polyCurved?.op).toBe('polygonize_capi');
  const scalingIds = new Set((capiSuites.get('scaling-and-stress') ?? []).map(entry => entry.id));
  expect(scalingIds.has('scaling-and-stress:strtree-5000-query-remove')).toBe(true);
  expect(scalingIds.has('scaling-and-stress:strtree-5000-nearest')).toBe(true);
  expect(scalingIds.has('scaling-and-stress:prepared-2000v-5holes-batch-1000')).toBe(true);

  const robustIds = new Set((capiSuites.get('robust-dd-and-adversarial') ?? []).map(entry => entry.id));
  expect(robustIds.has('robust-dd-and-adversarial:malformed-wkt-deep-nesting')).toBe(true);
  expect(robustIds.has('robust-dd-and-adversarial:malformed-wkb-deep-nesting')).toBe(true);
});

it('reads USTAR tar archives in memory and rejects path traversal entries', () => {
  const buildTar = (entries: Array<[string, Buffer]>) => {
    const chunks: Buffer[] = [];
    for (const [name, payload] of entries) {
      const header = Buffer.alloc(512, 0);
      header.write(name, 0, 100, 'utf8');
      header.write('0000644\0', 100, 8, 'ascii');
      header.write('0000000\0', 108, 8, 'ascii');
      header.write('0000000\0', 116, 8, 'ascii');
      header.write(`${payload.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
      header.write('00000000000\0', 136, 12, 'ascii');
      header.fill(0x20, 148, 156);
      header[156] = 0x30;
      header.write('ustar\0', 257, 6, 'ascii');
      header.write('00', 263, 2, 'ascii');
      let sum = 0;
      for (let i = 0; i < 512; i += 1) sum += header[i];
      header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
      chunks.push(header);
      chunks.push(payload);
      const pad = (512 - (payload.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
    chunks.push(Buffer.alloc(1024, 0));
    return Buffer.concat(chunks);
  };

  const validTar = buildTar([
    ['manifest.json', Buffer.from('{"ok":true}')],
    ['cases/sample.ndjson.gz', Buffer.from([1, 2, 3, 4])],
  ]);
  const extracted = readTarArchive(validTar);
  expect(extracted.get('manifest.json')?.toString('utf8')).toBe('{"ok":true}');
  expect([...(extracted.get('cases/sample.ndjson.gz') ?? [])]).toEqual([1, 2, 3, 4]);

  const badTar = buildTar([['../escape.txt', Buffer.from('nope')]]);
  expect(() => readTarArchive(badTar)).toThrow(/Unsafe tar entry path/);
});
