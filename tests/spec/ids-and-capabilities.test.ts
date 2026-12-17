import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  CommitOidSchema,
  RunIdSchema,
  TaskIdSchema,
  TreeOidSchema,
  UnitIdSchema,
  asCommitOid,
  asRunId,
  asTaskId,
  asTreeOid,
  asUnitId,
  type CommitOid,
  type RunId,
  type TaskId,
  type TreeOid,
  type UnitId,
} from '../../src/spec/index.js';
import {
  readIntegrationTip,
  resolveConvergenceCacheKey,
  type CacheKeyContext,
  type GitTipContext,
} from '../../src/pipeline/index.js';
import { candidateTextReadOptions } from '../../src/pipeline/stages/stage3/shared.js';
import { computeProfileFingerprint } from '../../src/pipeline/stages/stage3/unit-lifecycle.js';
import type { LanguagePackContext, SpecContext } from '../../src/pipeline/runtime/capabilities.js';

describe('branded domain identities', () => {
  it('validates non-empty trimmed identifiers and supports pragmatic synthetic IDs', () => {
    const commit = asCommitOid('commit-1');
    const tree = asTreeOid('tree-1');
    const unit = asUnitId('unit-core');
    const task = asTaskId('task-1');
    const run = asRunId('run-42');

    expect(commit).toBe('commit-1');
    expect(tree).toBe('tree-1');
    expect(unit).toBe('unit-core');
    expect(task).toBe('task-1');
    expect(run).toBe('run-42');

    expect(CommitOidSchema.parse('a'.repeat(40))).toBe('a'.repeat(40));
    expect(TreeOidSchema.parse('tree-1')).toBe('tree-1');
    expect(UnitIdSchema.parse('core')).toBe('core');
    expect(TaskIdSchema.parse('core-t1')).toBe('core-t1');
    expect(RunIdSchema.parse('run-1')).toBe('run-1');
  });

  it('rejects empty, whitespace-only, and untrimmed strings', () => {
    for (const bad of ['', '   ', ' lead', 'trail ', '\tmid\n']) {
      expect(() => asCommitOid(bad)).toThrow('Invalid CommitOid');
      expect(() => asTreeOid(bad)).toThrow('Invalid TreeOid');
      expect(() => asUnitId(bad)).toThrow('Invalid UnitId');
      expect(() => asTaskId(bad)).toThrow('Invalid TaskId');
      expect(() => asRunId(bad)).toThrow('Invalid RunId');

      expect(CommitOidSchema.safeParse(bad).success).toBe(false);
      expect(TreeOidSchema.safeParse(bad).success).toBe(false);
      expect(UnitIdSchema.safeParse(bad).success).toBe(false);
      expect(TaskIdSchema.safeParse(bad).success).toBe(false);
      expect(RunIdSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('enforces nominal non-assignability between distinct domain IDs while remaining assignable to string', () => {
    expectTypeOf<TreeOid>().not.toExtend<CommitOid>();
    expectTypeOf<CommitOid>().not.toExtend<TreeOid>();
    expectTypeOf<UnitId>().not.toExtend<TaskId>();
    expectTypeOf<TaskId>().not.toExtend<UnitId>();
    expectTypeOf<RunId>().not.toExtend<UnitId>();
    expectTypeOf<string>().not.toExtend<TreeOid>();
    expectTypeOf<string>().not.toExtend<CommitOid>();

    expectTypeOf<CommitOid>().toExtend<string>();
    expectTypeOf<TreeOid>().toExtend<string>();
    expectTypeOf<UnitId>().toExtend<string>();
    expectTypeOf<TaskId>().toExtend<string>();
    expectTypeOf<RunId>().toExtend<string>();
  });
});

describe('narrow capability contexts', () => {
  it('allows calling pipeline helpers with minimal capability stubs instead of a full PipelineContext', async () => {
    const gitTipCtx: GitTipContext = {
      gitRepo: {
        getTipCommit: vi.fn(async () => 'commit-tip-1'),
        getCommitTree: vi.fn(async () => 'tree-tip-1'),
      },
    };
    expect(await readIntegrationTip(gitTipCtx)).toEqual({
      activeCommit: 'commit-tip-1',
      activeTree: 'tree-tip-1',
    });

    const cacheCtx: CacheKeyContext = { cacheKey: 'custom-cache' };
    expect(resolveConvergenceCacheKey(cacheCtx)).toBe('custom-cache');
    expect(resolveConvergenceCacheKey({})).toBe('stage4-verify');

    const langCtx: LanguagePackContext = {
      languagePack: { sourceExtension: '.rs' } as LanguagePackContext['languagePack'],
    };
    expect(candidateTextReadOptions(langCtx, 'src/lib.rs')).toEqual({ skipBinary: false });
    expect(candidateTextReadOptions(langCtx, 'assets/logo.png')).toEqual({ skipBinary: true });

    const specCtx: SpecContext = {
      spec: {
        target: { language: 'rust', framework: undefined },
        verification: { offlineVerify: true },
        source: { buildProfiles: [{ name: 'release' }, { name: 'debug' }] },
      } as SpecContext['spec'],
    };
    expect(computeProfileFingerprint(specCtx)).toMatch(/^[0-9a-f]{16}$/);
  });
});
