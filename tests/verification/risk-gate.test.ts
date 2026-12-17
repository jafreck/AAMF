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
  it('uses secondary source risk rules without mistaking foreign syntax for the target language', () => {
    const diff = (path: string, text: string) =>
      `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+${text}`;
    const options = { languagePack: RUST_PACK, preferLiveDiffForConcurrency: true };
    const nativeHost = diff('interop.cs', '[DllImport("native")]');
    expect(evaluateTaskRisk(makeLowRiskInput({ ...options, unifiedDiff: nativeHost })).reasons).toContain('concurrency-unsafe-or-platform');
    const script = diff('config.ts', 'const unsafe = false;');
    expect(evaluateTaskRisk(makeLowRiskInput({ ...options, unifiedDiff: script })).requiresImmediateAudit).toBe(false);
  });
  it('does not infer passing evidence from ignored inline tests or changed test files', () => {
    const diff = ['diff --git a/crates/core/src/math.rs b/crates/core/src/math.rs', '--- a/crates/core/src/math.rs', '+++ b/crates/core/src/math.rs', '@@ -1,2 +1,2 @@', ' unsafe fn preexisting() {}', '-let a = 0;', '+let a = 1;'].join('\n');
    expect(evaluateTaskRisk(makeLowRiskInput({ unifiedDiff: diff, independentTestsPassed: 0, preferLiveDiffForConcurrency: true })).reasons).toEqual(['missing-independent-test-evidence']);
    const inline = `${diff}\n+#[test]\n+#[ignore]\n+fn test_inline() {}`;
    for (const unifiedDiff of [inline, SAFE_PROD_AND_TEST_DIFF]) {
      const input = makeLowRiskInput({ unifiedDiff, independentTestsPassed: 0 });
      expect(evaluateTaskRisk(input).requiresImmediateAudit).toBe(true);
      expect(evaluateTaskRisk(input).reasons).toEqual(['missing-independent-test-evidence']);
      expect(evaluateTaskRisk({ ...input, independentTestsPassed: 1 }).requiresImmediateAudit).toBe(false);
    }
    const long = `${' '.repeat(17_000)}\n${diff}\n+unsafe fn new_unsafe() {}`;
    expect(evaluateTaskRisk(makeLowRiskInput({ unifiedDiff: long, independentTestsPassed: 1, preferLiveDiffForConcurrency: true })).reasons).toContain('concurrency-unsafe-or-platform');
  });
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

  it('triggers immediate audit on wire/on-disk binary formats or explicit external ABI paths, while deferring ordinary internal touchesPublicApi', () => {
    // Ordinary internal touchesPublicApi does NOT trigger immediate task audit in v3.1 (audited at Unit Gate)
    const ordinaryPublic = evaluateTaskRisk(makeLowRiskInput({
      task: { ...makeLowRiskInput().task, touchesPublicApi: true },
    }));
    expect(ordinaryPublic.requiresImmediateAudit).toBe(false);

    // Explicit external ABI boundary path DOES trigger immediate task audit
    const byBoundaryPath = evaluateTaskRisk(makeLowRiskInput({
      publicBoundaryPaths: ['crates/core/src/math.rs'],
    }));
    expect(byBoundaryPath.requiresImmediateAudit).toBe(true);
    expect(byBoundaryPath.reasons).toContain('wire-format-or-external-abi');

    // Wire/binary format or #[repr(C)] ABI diff DOES trigger immediate task audit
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
    expect(byDiff.reasons).toContain('wire-format-or-external-abi');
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

    // Headerless raw diff snippet still scans added lines
    const rawDiff = evaluateTaskRisk(makeLowRiskInput({ unifiedDiff: '+unsafe { core::ptr::null() }' }));
    expect(rawDiff.requiresImmediateAudit).toBe(true);

    // Unsafe code strictly inside a test file does not trigger production unsafe hard trigger
    const testOnlyUnsafeDiff = [
      'diff --git a/crates/core/src/math.rs b/crates/core/src/math.rs',
      '--- a/crates/core/src/math.rs',
      '+++ b/crates/core/src/math.rs',
      '@@ -1,2 +1,2 @@',
      '-fn add(a: i32, b: i32) -> i32 { 0 }',
      '+fn add(a: i32, b: i32) -> i32 { a + b }',
      'diff --git a/crates/core/tests/math_test.rs b/crates/core/tests/math_test.rs',
      '--- a/crates/core/tests/math_test.rs',
      '+++ b/crates/core/tests/math_test.rs',
      '@@ -1,1 +1,3 @@',
      '+#[test]',
      '+fn test_unsafe_helper() { unsafe { std::hint::black_box(1); } }',
    ].join('\n');
    const testUnsafe = evaluateTaskRisk(makeLowRiskInput({ unifiedDiff: testOnlyUnsafeDiff }));
    expect(testUnsafe.requiresImmediateAudit).toBe(false);
    expect(testUnsafe.riskScore).toBe(0);

    // Safe std::sync::Arc, plain non-FFI #[repr(u8)], comments mentioning varint, and #[cfg(test)] do NOT false-trigger
    const safeIdiomaticDiff = [
      'diff --git a/crates/core/src/math.rs b/crates/core/src/math.rs',
      '--- a/crates/core/src/math.rs',
      '+++ b/crates/core/src/math.rs',
      '@@ -1,1 +1,6 @@',
      '+// Note: varint encoding is handled in codec.rs',
      '+use std::sync::Arc;',
      '+#[repr(u8)]',
      '+pub enum Kind { A = 0, B = 1 }',
      '+#[cfg(test)]',
      '+mod tests {}',
    ].join('\n');
    const safeIdiomatic = evaluateTaskRisk(makeLowRiskInput({
      unifiedDiff: safeIdiomaticDiff,
      task: { ...makeLowRiskInput().task, touchesConcurrencyOrUnsafe: true },
      preferLiveDiffForConcurrency: true,
    }));
    expect(safeIdiomatic.requiresImmediateAudit).toBe(false);

    // #[repr(u32)] paired with extern/FFI context STILL triggers immediate wire/ABI audit
    const ffiEnumDiff = [
      'diff --git a/crates/com/src/com.rs b/crates/com/src/com.rs',
      '--- a/crates/com/src/com.rs',
      '+++ b/crates/com/src/com.rs',
      '@@ -1,1 +1,4 @@',
      '+#[repr(u32)]',
      '+pub enum ComStatus { Ok = 0 }',
      '+pub extern "C" fn status() -> ComStatus { ComStatus::Ok }',
    ].join('\n');
    const ffiEnum = evaluateTaskRisk(makeLowRiskInput({ unifiedDiff: ffiEnumDiff }));
    expect(ffiEnum.requiresImmediateAudit).toBe(true);
    expect(ffiEnum.reasons).toContain('wire-format-or-external-abi');

    // Pointer-deref statements starting with `*`, trailing code after `/* ... */`, and multi-arg #[repr(u8, C)] MUST still trigger
    const derefUnsafe = evaluateTaskRisk(makeLowRiskInput({
      unifiedDiff: '+    *ptr = unsafe { *src };',
      preferLiveDiffForConcurrency: true,
    }));
    expect(derefUnsafe.requiresImmediateAudit).toBe(true);
    expect(derefUnsafe.reasons).toContain('concurrency-unsafe-or-platform');

    const inlineCommentUnsafe = evaluateTaskRisk(makeLowRiskInput({
      unifiedDiff: '+    /* safety */ unsafe { core::ptr::read(p) }',
      preferLiveDiffForConcurrency: true,
    }));
    expect(inlineCommentUnsafe.requiresImmediateAudit).toBe(true);

    const multiArgRepr = evaluateTaskRisk(makeLowRiskInput({
      unifiedDiff: '+#[repr(u8, C)]\n+pub enum Tag { A = 1 }',
    }));
    expect(multiArgRepr.requiresImmediateAudit).toBe(true);
    expect(multiArgRepr.reasons).toContain('wire-format-or-external-abi');
  });

  it('defers routine fanOut, crossUnitFanIn, complexity, oversized, and facade signals to the Unit Gate', () => {
    const highFanOut = evaluateTaskRisk(makeLowRiskInput({
      task: { ...makeLowRiskInput().task, fanOut: 25, crossUnitFanIn: 80, isFacadeOrShared: true },
    }));
    expect(highFanOut.requiresImmediateAudit).toBe(false);

    const complex = evaluateTaskRisk(makeLowRiskInput({
      task: { ...makeLowRiskInput().task, maxCyclomatic: 160, estimatedLines: 2500 },
    }));
    expect(complex.requiresImmediateAudit).toBe(false);

    const nonTrivialWiring = evaluateTaskRisk(makeLowRiskInput({
      wiringPaths: ['crates/core/src/lib.rs'],
      wiringDiff: '@@ -1,1 +1,2 @@\n+pub fn shared_init() {}\n',
    }));
    expect(nonTrivialWiring.requiresImmediateAudit).toBe(false);
    expect(nonTrivialWiring.reasons).toContain('non-declaration-wiring');

    const pureModuleDeclWiring = evaluateTaskRisk(makeLowRiskInput({
      wiringPaths: ['crates/core/src/lib.rs'],
      wiringDiff: '@@ -1,1 +1,2 @@\n+pub mod math;\n',
    }));
    expect(pureModuleDeclWiring.requiresImmediateAudit).toBe(false);
    expect(pureModuleDeclWiring.riskScore).toBe(0);
  });

  it('triggers immediate audit on operator waiver and missing independent test evidence', () => {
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
