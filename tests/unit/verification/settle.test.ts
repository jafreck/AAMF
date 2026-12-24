import { describe, expect, it } from 'vitest';
import { schema, verificationProfile } from '../../../src/spec.ts';
import { settle, type Debt, type Verdict } from '../../../src/verification/index.ts';

describe('shared obligation settlement', () => {
  const spec = schema.parse({ projectName: 'shared', source: { language: 'ts', path: 'src' },
    target: { language: 'js', outputPath: 'target' } });
  const subject = { scope: 'cold' as const, tree: 'tree', profile: verificationProfile(spec),
    stage: 5, unit: undefined, units: [], baseline: undefined, requiredTests: [] };
  const gates = [{ name: 'cold', passed: true, diagnostics: '', durationMs: 1 }];
  const debt: Debt[] = [
    { id: 'durability', shard: 'unit:a', kind: 'routed' },
    { id: 'durability', shard: 'unit:b', kind: 'routed' },
  ];
  const verdict = (shard: string): Verdict => ({ id: 'durability', shard, tree: 'tree', profile: subject.profile, passed: true });

  it('requires a matching verdict for every owning shard', () => {
    expect(settle(spec, subject, gates, debt, [verdict('unit:a'), verdict('unit:b')]).map(record => record.status))
      .toEqual(['satisfied', 'satisfied']);
    expect(settle(spec, subject, gates, debt, [verdict('unit:a')]).map(record => record.status)).toEqual(['satisfied', 'open']);
    expect(() => settle(spec, subject, gates, debt, [verdict('unit:a'), verdict('unit:a')])).toThrow('Invalid verdict');
  });
});
