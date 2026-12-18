import { describe, expect, it } from 'vitest';
import { partitionFindingsDeterministically, requestedRepairPaths } from '../../../src/pipeline/index.js';
import type { GateFinding, RemediationPackage } from '../../../src/spec/contracts.js';
import { SIMPLE_TWO_UNITS } from '../../helpers/stage4-5-harness.js';

const finding = (id: string, repairPaths?: string[], filePath?: string): GateFinding => ({
  id, severity: 'major', category: 'parity', message: id, repairPaths, filePath,
});

describe('Stage 4/5 shared repair partition', () => {
  it('joins normalized directory/file footprints transitively without collapsing same-unit sibling files', () => {
    const findings = [
      finding('a', ['./crates/u1/src/sub/']),
      finding('b', ['crates\\u1\\src\\sub\\mod.rs', 'shared/wiring.toml']),
      finding('c', ['shared/wiring.toml', 'crates/u2/src/alpha.rs']),
      finding('d', ['crates/u1/src/submarine.rs'], 'crates/u2/src/alpha.rs'),
      finding('e', ['crates/u2/src/beta.rs']),
    ];
    const groups = partitionFindingsDeterministically(findings, SIMPLE_TWO_UNITS);
    expect(groups.map((group) => group.findings.map(({ id }) => id))).toEqual([['a', 'b', 'c'], ['d'], ['e']]);
    expect(groups[0]?.repairPaths).toEqual(['crates/u1/src/sub', 'crates/u1/src/sub/mod.rs', 'crates/u2/src/alpha.rs', 'shared/wiring.toml']);
    expect(partitionFindingsDeterministically(findings.reverse(), SIMPLE_TWO_UNITS)).toEqual(groups);
  });

  it.each([{ paths: undefined }, { paths: ['../outside'] }, { paths: ['.'] }])('treats a workspace write footprint ($paths) as overlapping every finding', ({ paths }) => {
    const groups = partitionFindingsDeterministically([
      finding('a', ['crates/u1/src/lib.rs']),
      finding('b', paths, 'symptom.rs'),
      finding('c', ['crates/u2/src/lib.rs']),
    ], SIMPLE_TWO_UNITS);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.repairPaths).toEqual(['.']);
    expect(groups[0]?.findings.map(({ id }) => id)).toEqual(['a', 'b', 'c']);
  });

  it('keeps every disjoint ownership component, regardless of component count', () => {
    const findings = Array.from({ length: 10 }, (_, n) => finding(`f-${n}`, [`crates/u1/src/tool-${n}.rs`]));
    expect(partitionFindingsDeterministically(findings, SIMPLE_TWO_UNITS).map((group) => group.findings.map(({ id }) => id)))
      .toEqual(findings.map(({ id }) => [id]));
  });

  it('accepts explicit expansion only for assigned exact IDs and valid outside paths', () => {
    const pkg: RemediationPackage = {
      id: 'wp', title: 'repair', findingIds: ['foo'], targetUnits: [], affectedPaths: ['src/a'],
      status: 'pending',
    };
    expect([...requestedRepairPaths(pkg, [
      { findingId: 'missing', reason: 'ownership', requiredPaths: ['wiring/config.toml'] },
      { findingId: 'foo', reason: 'ownership', requiredPaths: ['.', '../other', 'src/a/own.rs', './Cargo.lock', 'wiring\\config.toml'] },
    ])]).toEqual([['foo', ['Cargo.lock', 'wiring/config.toml']]]);
  });
});
