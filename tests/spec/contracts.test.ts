import { describe, it, expect } from 'vitest';
import {
  CompilationUnitSpecSchema,
  DeclarativeWiringDeltaSchema,
  FrozenPlanSchema,
  GateResultSchema,
  InvocationRecordSchema,
  ObligationRecordSchema,
  PromotionReceiptSchema,
  SafePointRecordSchema,
  TaskSpecSchema,
  UnitCertificateSchema,
  type PromotionReceipt,
} from '../../src/spec/index.js';

describe('AAMF v2 Domain Contracts & PromotionReceiptSchema', () => {
  const validGateResult = {
    gateName: 'cargo-test',
    tier: 1 as const,
    passed: true,
    treeOid: 'a'.repeat(40),
    durationMs: 1240,
    findings: [
      {
        id: 'F-001',
        severity: 'minor' as const,
        category: 'style',
        message: 'Consider deriving Clone',
        filePath: 'crates/core/src/codec.rs',
        line: 42,
        suggestedFix: 'Add #[derive(Clone)]',
      },
    ],
    evidence: { testsPassed: 18 },
  };

  const validReceipt: PromotionReceipt = {
    version: 1,
    opId: 'op-2026-0001',
    runId: 'run-abc123',
    generation: 0,
    planHash: 'b'.repeat(64),
    kind: 'task',
    taskId: 'task-core-01',
    unitId: 'core',
    expectedParentCommit: '0'.repeat(40),
    resultTreeOid: 'c'.repeat(40),
    prerequisiteReceipts: ['op-2026-0000'],
    authoredDelta: {
      added: ['crates/core/src/codec.rs'],
      modified: [],
      deleted: [],
    },
    wiringPaths: ['crates/core/src/lib.rs'],
    gateEvidence: [validGateResult],
    timestamp: '2026-12-08T13:45:00.000Z',
  };

  it('accepts valid PromotionReceipts across all promotion kinds', () => {
    const kinds = ['stage', 'task', 'repair', 'unit-cert', 'safe-cut', 'rewind', 'adopt'] as const;
    for (const kind of kinds) {
      const parsed = PromotionReceiptSchema.parse({ ...validReceipt, kind });
      expect(parsed.version).toBe(1);
      expect(parsed.kind).toBe(kind);
    }
  });

  it('rejects PromotionReceipts with missing required fields, bad versions, bad kinds, empty opId, or extra keys', () => {
    const invalidReceipts: unknown[] = [
      // Missing required fields
      { ...validReceipt, opId: undefined },
      { ...validReceipt, runId: undefined },
      { ...validReceipt, planHash: undefined },
      { ...validReceipt, expectedParentCommit: undefined },
      { ...validReceipt, resultTreeOid: undefined },
      { ...validReceipt, authoredDelta: undefined },
      { ...validReceipt, gateEvidence: undefined },
      { ...validReceipt, timestamp: undefined },
      // Empty identifiers
      { ...validReceipt, opId: '' },
      { ...validReceipt, runId: '' },
      { ...validReceipt, planHash: '' },
      { ...validReceipt, expectedParentCommit: '' },
      { ...validReceipt, resultTreeOid: '' },
      // Bad version or kind
      { ...validReceipt, version: 2 },
      { ...validReceipt, kind: 'epoch-seal' },
      // Negative generation
      { ...validReceipt, generation: -1 },
      // Invalid nested gate tier
      { ...validReceipt, gateEvidence: [{ ...validGateResult, tier: 4 }] },
      // Extra unexpected key (strict mode)
      { ...validReceipt, unexpectedField: 'nope' },
    ];

    for (const candidate of invalidReceipts) {
      expect(PromotionReceiptSchema.safeParse(candidate).success).toBe(false);
    }
  });

  it('validates FrozenPlan, UnitCertificate, SafePointRecord, ObligationRecord, DeclarativeWiringDelta, and InvocationRecord', () => {
    const unit = CompilationUnitSpecSchema.parse({
      id: 'core',
      name: 'Core',
      targetPath: 'crates/core',
      packageName: 'zstd-core',
      sourceFiles: ['lib/common/bitstream.h'],
      dependsOn: [],
      externalContract: 'crates/core/src/lib.rs',
      isPublicBoundary: true,
    });

    const task = TaskSpecSchema.parse({
      id: 'task-1',
      unitId: unit.id,
      name: 'Migrate bitstream',
      description: 'Port bitstream reader/writer',
      sourceFiles: ['lib/common/bitstream.h'],
      symbolNames: ['BIT_initDStream', 'BIT_readBits'],
      ownedPaths: ['crates/core/src/bitstream.rs'],
      dependsOn: [],
      difficulty: 'medium',
      estimatedLines: 220,
      acceptanceCriteria: ['All bitstream unit tests pass'],
      touchesPublicApi: false,
      touchesConcurrencyOrUnsafe: true,
      fanOut: 4,
    });

    const plan = FrozenPlanSchema.parse({
      planHash: 'd'.repeat(64),
      units: [unit],
      tasks: [task],
      effectiveParallelWidth: 3.5,
      serializationRatio: 0.2,
      createdAt: '2026-12-08T13:45:00.000Z',
    });
    expect(plan.tasks).toHaveLength(1);

    const obligation = ObligationRecordSchema.parse({
      id: 'obl-1',
      kind: 'skeleton-placeholder',
      subject: 'crates/core/src/bitstream.rs::BIT_readBits',
      ownerTaskId: task.id,
      unitId: unit.id,
      status: 'discharged',
      evidenceTreeOid: 'e'.repeat(40),
      evidence: 'Verified by cargo test',
    });
    expect(obligation.status).toBe('discharged');

    const cert = UnitCertificateSchema.parse({
      unitId: unit.id,
      generation: 1,
      planHash: plan.planHash,
      treeOid: 'f'.repeat(40),
      commitOid: '1'.repeat(40),
      prerequisiteContracts: { base: '2'.repeat(40) },
      checks: [GateResultSchema.parse({ ...validGateResult, tier: 2 })],
      certifiedAt: '2026-12-08T13:50:00.000Z',
    });

    const safePoint = SafePointRecordSchema.parse({
      name: 'cut-1',
      generation: 1,
      kind: 'cut',
      commitOid: cert.commitOid,
      treeOid: cert.treeOid,
      unitCerts: [cert],
      createdAt: '2026-12-08T13:51:00.000Z',
    });
    expect(safePoint.unitCerts).toHaveLength(1);

    const wiring = DeclarativeWiringDeltaSchema.parse({
      exports: ['pub use crate::bitstream::BitStream;'],
      modules: ['crates/core/src/bitstream.rs'],
      manifestDeps: { thiserror: '2' },
      manifestEntries: { features: { std: [] } },
    });
    expect(wiring.modules).toEqual(['crates/core/src/bitstream.rs']);

    const invocation = InvocationRecordSchema.parse({
      id: 'inv-1',
      generation: 1,
      stage: 'stage-3',
      role: 'implementer',
      taskId: task.id,
      unitId: unit.id,
      model: 'claude-sonnet-4.5',
      attempt: 1,
      inputTokens: 12000,
      cachedTokens: 8000,
      outputTokens: 1500,
      costUsd: 0.042,
      durationMs: 18400,
      transportRetries: 0,
      status: 'ok',
      createdAt: '2026-12-08T13:46:00.000Z',
    });
    expect(invocation.role).toBe('implementer');
  });
});
