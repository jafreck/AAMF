import { describe, expect, it } from 'vitest';
import { resolveLanguageMetadata } from '../../src/languages/metadata.js';
import {
  computeDeterministicSampleValue,
  createRiskGate,
  evaluateTaskRisk,
  type RiskEvaluationInput,
} from '../../src/verification/risk-gate.js';

const RUST_PACK = resolveLanguageMetadata('rust');

const SAFE_PROD_AND_TEST_DIFF = [
  'diff --git a/crates/core/src/math.rs b/crates/core/src/math.rs',
  '--- a/crates/core/src/math.rs',
  '+++ b/crates/core/src/math.rs',
  '@@ -1,3 +1,3 @@',
  ' fn add(a: i32, b: i32) -> i32 {',
  '-    0',
  '+    a + b',
  ' }',
  'diff --git a/crates/core/tests/math_test.rs b/crates/core/tests/math_test.rs',
  '--- a/crates/core/tests/math_test.rs',
  '+++ b/crates/core/tests/math_test.rs',
  '@@ -1,1 +1,4 @@',
  '+#[test]',
  '+fn test_add() {',
  '+    assert_eq!(add(1, 2), 3);',
  '+}',
].join('\n');

function makeLowRiskInput(overrides: Partial<RiskEvaluationInput> = {}): RiskEvaluationInput {
  return {
    planHash: 'plan-hash-abc123',
    treeOid: 'b'.repeat(40),
    task: {
      id: 'task-low-1',
      unitId: 'unit-core',
      ownedPaths: ['crates/core/src/math.rs'],
      fanOut: 1,
      isFacadeOrShared: false,
      touchesPublicApi: false,
      touchesConcurrencyOrUnsafe: false,
    },
    auditMode: 'risk-gated',
    sampleRate: 0,
    authoredDelta: {
      added: ['crates/core/tests/math_test.rs'],
      modified: ['crates/core/src/math.rs'],
      deleted: [],
    },
    unifiedDiff: SAFE_PROD_AND_TEST_DIFF,
    independentTestsPassed: 3,
    languagePack: RUST_PACK,
    ...overrides,
  };
}

describe('evaluateTaskRisk (Tier 1 host-deterministic risk gate)', () => {
  it('defers low-risk tasks in risk-gated mode with an explicit deferral reason', () => {
    const decision = evaluateTaskRisk(makeLowRiskInput());
    expect(decision.requiresImmediateAudit).toBe(false);
    expect(decision.sampledForBenchmark).toBe(false);
    expect(decision.reasons).toEqual([]);
    expect(decision.riskScore).toBe(0);
    expect(decision.deferralReason).toContain('deferred to unit gate');
    expect(decision.deferralReason).toContain('task-low-1');
  });

  it('always triggers immediate audit when auditMode is every-task', () => {
    const decision = evaluateTaskRisk(makeLowRiskInput({ auditMode: 'every-task' }));
    expect(decision.requiresImmediateAudit).toBe(true);
    expect(decision.reasons).toContain('audit-mode:every-task');
  });

  it('triggers immediate audit on public API / ABI / wire-format changes (metadata, path, or diff)', () => {
    const byMeta = evaluateTaskRisk(makeLowRiskInput({
      task: { ...makeLowRiskInput().task, touchesPublicApi: true },
    }));
    expect(byMeta.requiresImmediateAudit).toBe(true);
    expect(byMeta.reasons).toContain('public-api-or-wire-format');

    const byBoundaryPath = evaluateTaskRisk(makeLowRiskInput({
      publicBoundaryPaths: ['crates/core/src/math.rs'],
    }));
    expect(byBoundaryPath.requiresImmediateAudit).toBe(true);
    expect(byBoundaryPath.reasons).toContain('public-api-or-wire-format');

    const abiDiff = [
      'diff --git a/crates/core/src/abi.rs b/crates/core/src/abi.rs',
      '--- a/crates/core/src/abi.rs',
      '+++ b/crates/core/src/abi.rs',
      '@@ -1,1 +1,3 @@',
      '+#[repr(C)]',
      '+pub struct Header { pub len: u32 }',
    ].join('\n');
    const byDiff = evaluateTaskRisk(makeLowRiskInput({ unifiedDiff: abiDiff }));
    expect(byDiff.requiresImmediateAudit).toBe(true);
    expect(byDiff.reasons).toContain('public-api-or-wire-format');
  });

  it('triggers immediate audit on concurrency, unsafe, or platform-specific code', () => {
    const byMeta = evaluateTaskRisk(makeLowRiskInput({
      task: { ...makeLowRiskInput().task, touchesConcurrencyOrUnsafe: true },
    }));
    expect(byMeta.requiresImmediateAudit).toBe(true);
    expect(byMeta.reasons).toContain('concurrency-unsafe-or-platform');

    const unsafeDiff = [
      'diff --git a/crates/core/src/buf.rs b/crates/core/src/buf.rs',
      '--- a/crates/core/src/buf.rs',
      '+++ b/crates/core/src/buf.rs',
      '@@ -1,1 +1,3 @@',
      '+fn fast_copy(p: *const u8) -> u8 {',
      '+    unsafe { *p }',
      '+}',
    ].join('\n');
    const byDiff = evaluateTaskRisk(makeLowRiskInput({ unifiedDiff: unsafeDiff }));
    expect(byDiff.requiresImmediateAudit).toBe(true);
    expect(byDiff.reasons).toContain('concurrency-unsafe-or-platform');
  });

  it('triggers immediate audit on high fan-out (>= threshold)', () => {
    const fromTask = evaluateTaskRisk(makeLowRiskInput({
      task: { ...makeLowRiskInput().task, fanOut: 5 },
    }));
    expect(fromTask.requiresImmediateAudit).toBe(true);
    expect(fromTask.reasons.some((r) => r.startsWith('high-fan-out:5>=5'))).toBe(true);

    const fromGraph = evaluateTaskRisk(makeLowRiskInput({
      graphFanOut: 8,
      highFanOutThreshold: 6,
    }));
    expect(fromGraph.requiresImmediateAudit).toBe(true);
    expect(fromGraph.reasons.some((r) => r.startsWith('high-fan-out:8>=6'))).toBe(true);
  });

  it('triggers immediate audit on facade/shared edits or non-module wiring, while allowing pure module-decl wiring', () => {
    const facade = evaluateTaskRisk(makeLowRiskInput({
      task: { ...makeLowRiskInput().task, isFacadeOrShared: true },
    }));
    expect(facade.requiresImmediateAudit).toBe(true);
    expect(facade.reasons).toContain('facade-shared-or-wiring');

    const nonTrivialWiring = evaluateTaskRisk(makeLowRiskInput({
      wiringPaths: ['crates/core/src/lib.rs'],
      wiringDiff: '@@ -1,1 +1,2 @@\n+pub fn shared_init() {}\n',
    }));
    expect(nonTrivialWiring.requiresImmediateAudit).toBe(true);
    expect(nonTrivialWiring.reasons).toContain('facade-shared-or-wiring');

    const pureModuleDeclWiring = evaluateTaskRisk(makeLowRiskInput({
      wiringPaths: ['crates/core/src/lib.rs'],
      wiringDiff: '@@ -1,1 +1,2 @@\n+pub mod math;\n',
    }));
    expect(pureModuleDeclWiring.requiresImmediateAudit).toBe(false);
  });

  it('triggers immediate audit on ownership repair, operator waiver, and missing independent test evidence', () => {
    const repair = evaluateTaskRisk(makeLowRiskInput({ usedOwnershipRepair: true }));
    expect(repair.requiresImmediateAudit).toBe(true);
    expect(repair.reasons).toContain('ownership-repair-used');

    const waiver = evaluateTaskRisk(makeLowRiskInput({ usedWaiver: true }));
    expect(waiver.requiresImmediateAudit).toBe(true);
    expect(waiver.reasons).toContain('operator-waiver-used');

    const prodOnlyDiff = [
      'diff --git a/crates/core/src/math.rs b/crates/core/src/math.rs',
      '--- a/crates/core/src/math.rs',
      '+++ b/crates/core/src/math.rs',
      '@@ -1,2 +1,2 @@',
      '-fn add(a: i32, b: i32) -> i32 { 0 }',
      '+fn add(a: i32, b: i32) -> i32 { a + b }',
    ].join('\n');
    const missingTests = evaluateTaskRisk(makeLowRiskInput({
      authoredDelta: { added: [], modified: ['crates/core/src/math.rs'], deleted: [] },
      unifiedDiff: prodOnlyDiff,
      independentTestsPassed: 0,
    }));
    expect(missingTests.requiresImmediateAudit).toBe(true);
    expect(missingTests.reasons).toContain('missing-independent-test-evidence');
  });

  it('applies reproducible deterministic benchmark sampling via sha256(planHash:taskId)', () => {
    const planHash = 'frozen-plan-sha256-999';
    const sample1 = computeDeterministicSampleValue(planHash, 'task-42');
    const sample2 = computeDeterministicSampleValue(planHash, 'task-42');
    expect(sample1).toBe(sample2);
    expect(sample1).toBeGreaterThanOrEqual(0);
    expect(sample1).toBeLessThan(1);

    // Rate strictly above sample value -> sampled
    const sampled = evaluateTaskRisk(makeLowRiskInput({
      planHash,
      task: { ...makeLowRiskInput().task, id: 'task-42' },
      sampleRate: Math.min(1, sample1 + 0.01),
    }));
    expect(sampled.requiresImmediateAudit).toBe(true);
    expect(sampled.sampledForBenchmark).toBe(true);
    expect(sampled.reasons).toEqual(['benchmark-sample']);

    // Rate strictly below sample value -> deferred
    const deferred = evaluateTaskRisk(makeLowRiskInput({
      planHash,
      task: { ...makeLowRiskInput().task, id: 'task-42' },
      sampleRate: Math.max(0, sample1 - 0.01),
    }));
    if (sample1 > 0.01) {
      expect(deferred.requiresImmediateAudit).toBe(false);
      expect(deferred.sampledForBenchmark).toBe(false);
    }

    // Wrap via createRiskGate and verify GateResult deferral fields
    const gate = createRiskGate();
    return gate.run(makeLowRiskInput()).then((res) => {
      expect(res.tier).toBe(1);
      expect(res.passed).toBe(true);
      expect(res.deferred).toBe(true);
      expect(res.deferralReason).toContain('deferred to unit gate');
    });
  });
});
