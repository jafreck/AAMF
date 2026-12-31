import { describe, expect, it } from 'vitest';
import type { Plan, Revision, Source, Unit } from '../../../src/contracts.ts';
import {
  boundedTargetDiff,
  loadUnitSourceContext,
  TARGET_DIFF_MAX_CHARS,
  TARGET_DIFF_MAX_FILES,
  TARGET_DIFF_MAX_LINES,
  TARGET_DIFF_SUMMARY_MAX_FILES,
  UNIT_RAW_CONTEXT_MAX_FILES,
  UNIT_RAW_CONTEXT_MAX_LINES,
} from '../../../src/migration/verify.ts';
import type { DiffStatEntry, Git } from '../../../src/workspace/index.ts';
import { makeSource } from '../../shared/fixtures.ts';

describe('loadUnitSourceContext', () => {
  it('excludes plan.skippedSources on both task-bearing and JIT units while slicing split files and keeping whole files intact', async () => {
    const source = makeSource('/tmp/verify-unit-test', {
      'src/whole.ts': 'export const w1 = 1;\nexport const w2 = 2;\n',
      'src/god.ts': 'line1\nline2\nline3\nline4\nline5\nline6\n',
      'src/skipped.ts': 'export const unused = 0;\n',
    });
    const taskBearingUnit: Unit = {
      id: 'slice-a',
      root: 'out/slice-a',
      contract: 'Slice A',
      dependsOn: [],
      sources: ['src/whole.ts', 'src/god.ts', 'src/skipped.ts'],
      ranges: [{ path: 'src/god.ts', start: 4, end: 6 }],
      tasks: [
        {
          id: 't1',
          description: 'Port whole, slice, and stale skipped ref',
          sources: ['src/whole.ts', 'src/god.ts', 'src/skipped.ts'],
          paths: ['out/slice-a/index.js'],
          dependsOn: [],
          ranges: [{ path: 'src/god.ts', start: 4, end: 6 }],
        },
      ],
    };
    const jitUnit: Unit = {
      id: 'jit-u',
      root: 'out/jit-u',
      contract: 'JIT unit',
      dependsOn: [],
      sources: ['src/whole.ts', 'src/skipped.ts'],
      tasks: [],
    };
    const plan: Plan = {
      architecture: 'Arch',
      units: [taskBearingUnit, jitUnit],
      skippedSources: [{ path: 'src/skipped.ts', reason: 'Legacy dead code' }],
    };

    const taskRaw = await loadUnitSourceContext(source, plan, taskBearingUnit);
    expect(JSON.parse(taskRaw!)).toEqual([
      {
        file: 'src/whole.ts',
        lines: 2,
        ranges: [{ path: 'src/whole.ts', start: 1, end: 2 }],
        text: 'export const w1 = 1;\nexport const w2 = 2;\n',
      },
      {
        file: 'src/god.ts',
        lines: 6,
        ranges: [{ path: 'src/god.ts', start: 4, end: 6 }],
        text: 'line4\nline5\nline6\n',
      },
    ]);

    const jitRaw = await loadUnitSourceContext(source, plan, jitUnit);
    expect(JSON.parse(jitRaw!)).toEqual([
      {
        file: 'src/whole.ts',
        lines: 2,
        ranges: [{ path: 'src/whole.ts', start: 1, end: 2 }],
        text: 'export const w1 = 1;\nexport const w2 = 2;\n',
      },
    ]);
  });

  it('preserves full whole-owned files even when intra-unit tasks use partial task.ranges', async () => {
    const source = makeSource('/tmp/verify-whole-task-ranges', {
      'src/mod.ts': 'import x from "y";\nexport const a = 1;\nexport const b = 2;\n',
    });
    const unit: Unit = {
      id: 'mod-u',
      root: 'out/mod',
      contract: 'Whole mod',
      dependsOn: [],
      sources: ['src/mod.ts'],
      tasks: [
        {
          id: 't1',
          description: 'Port a',
          sources: ['src/mod.ts'],
          paths: ['out/mod/a.js'],
          dependsOn: [],
          ranges: [{ path: 'src/mod.ts', start: 2, end: 2 }],
        },
        {
          id: 't2',
          description: 'Port b',
          sources: ['src/mod.ts'],
          paths: ['out/mod/b.js'],
          dependsOn: [],
          ranges: [{ path: 'src/mod.ts', start: 3, end: 3 }],
        },
      ],
    };
    const plan: Plan = { architecture: 'Arch', units: [unit], skippedSources: [] };

    const raw = await loadUnitSourceContext(source, plan, unit);
    expect(JSON.parse(raw!)).toEqual([
      {
        file: 'src/mod.ts',
        lines: 3,
        ranges: [{ path: 'src/mod.ts', start: 1, end: 3 }],
        text: 'import x from "y";\nexport const a = 1;\nexport const b = 2;\n',
      },
    ]);
  });

  it('measures exact line/file thresholds using owned slice lines rather than total file lines', async () => {
    const exactLines = `${'const x = 1;\n'.repeat(UNIT_RAW_CONTEXT_MAX_LINES)}`;
    const overLines = `${'const x = 1;\n'.repeat(UNIT_RAW_CONTEXT_MAX_LINES + 1)}`;
    const baseSource = makeSource('/tmp/verify-threshold-lines', {
      'src/exact.ts': exactLines,
      'src/over.ts': overLines,
    });
    let contextCalls = 0;
    const instrumented: Source = {
      ...baseSource,
      async context(files, ranges) {
        contextCalls++;
        return baseSource.context(files, ranges);
      },
    };
    const exactUnit: Unit = {
      id: 'exact',
      root: 'out/exact',
      contract: 'Exact threshold',
      dependsOn: [],
      sources: ['src/exact.ts'],
      tasks: [{ id: 't-exact', description: 'Exact', sources: ['src/exact.ts'], paths: ['out/exact/a.js'], dependsOn: [] }],
    };
    const overUnit: Unit = {
      id: 'over',
      root: 'out/over',
      contract: 'Over threshold',
      dependsOn: [],
      sources: ['src/over.ts'],
      tasks: [{ id: 't-over', description: 'Over', sources: ['src/over.ts'], paths: ['out/over/a.js'], dependsOn: [] }],
    };
    const smallSliceOfOverUnit: Unit = {
      id: 'slice-of-over',
      root: 'out/slice',
      contract: 'Small slice of big file',
      dependsOn: [],
      sources: ['src/over.ts'],
      ranges: [{ path: 'src/over.ts', start: 1, end: 10 }],
      tasks: [{
        id: 't-slice',
        description: 'Slice',
        sources: ['src/over.ts'],
        paths: ['out/slice/a.js'],
        dependsOn: [],
        ranges: [{ path: 'src/over.ts', start: 1, end: 10 }],
      }],
    };
    const plan: Plan = {
      architecture: 'Arch',
      units: [exactUnit, overUnit, smallSliceOfOverUnit],
      skippedSources: [],
    };

    await loadUnitSourceContext(instrumented, plan, exactUnit);
    expect(contextCalls).toBe(1);

    await loadUnitSourceContext(instrumented, plan, smallSliceOfOverUnit);
    expect(contextCalls).toBe(2);

    const overResult = await loadUnitSourceContext(instrumented, plan, overUnit);
    expect(contextCalls).toBe(2);
    expect(JSON.parse(overResult!)).toMatchObject({
      files: [{ file: 'src/over.ts', lines: UNIT_RAW_CONTEXT_MAX_LINES + 1 }],
    });
  });

  it('switches to unitGraph at exact file count threshold and honors fallbackToCommunityGraph when empty', async () => {
    const filesMap: Record<string, string> = {};
    const names: string[] = [];
    for (let i = 0; i <= UNIT_RAW_CONTEXT_MAX_FILES; i++) {
      const name = `src/f${String(i).padStart(2, '0')}.ts`;
      filesMap[name] = `export const v${i} = ${i};\n`;
      names.push(name);
    }
    const baseSource = makeSource('/tmp/verify-threshold-files', filesMap);
    let contextCalls = 0;
    const instrumented: Source = {
      ...baseSource,
      async context(files, ranges) {
        contextCalls++;
        return baseSource.context(files, ranges);
      },
    };
    const atLimitUnit: Unit = {
      id: 'at-limit',
      root: 'out/at-limit',
      contract: '20 files',
      dependsOn: [],
      sources: names.slice(0, UNIT_RAW_CONTEXT_MAX_FILES),
      tasks: [{ id: 't1', description: '20 files', sources: names.slice(0, UNIT_RAW_CONTEXT_MAX_FILES), paths: ['out/at-limit/a.js'], dependsOn: [] }],
    };
    const overLimitUnit: Unit = {
      id: 'over-limit',
      root: 'out/over-limit',
      contract: '21 files',
      dependsOn: [],
      sources: names,
      tasks: [{ id: 't2', description: '21 files', sources: names, paths: ['out/over-limit/a.js'], dependsOn: [] }],
    };
    const emptyUnit: Unit = {
      id: 'empty',
      root: 'out/empty',
      contract: 'All skipped',
      dependsOn: [],
      sources: [names[0]!],
      tasks: [],
    };
    const plan: Plan = {
      architecture: 'Arch',
      units: [atLimitUnit, overLimitUnit, emptyUnit],
      skippedSources: [{ path: names[0]!, reason: 'Skipped' }],
    };

    await loadUnitSourceContext(instrumented, { ...plan, skippedSources: [] }, atLimitUnit);
    expect(contextCalls).toBe(1);

    const overResult = await loadUnitSourceContext(instrumented, { ...plan, skippedSources: [] }, overLimitUnit);
    expect(contextCalls).toBe(1);
    expect(JSON.parse(overResult!).files).toHaveLength(UNIT_RAW_CONTEXT_MAX_FILES + 1);

    expect(await loadUnitSourceContext(instrumented, plan, emptyUnit, false)).toBeUndefined();
    const fallback = await loadUnitSourceContext(instrumented, plan, emptyUnit, true);
    expect(JSON.parse(fallback!)).toMatchObject({ totals: { files: UNIT_RAW_CONTEXT_MAX_FILES + 1 } });
  });
});

function makeDiffGit(
  stats: readonly DiffStatEntry[],
  diffText: string,
): { readonly git: Pick<Git, 'diff' | 'diffStat'>; readonly calls: { diff: number; diffStatScopes: (readonly string[] | undefined)[] } } {
  const calls: { diff: number; diffStatScopes: (readonly string[] | undefined)[] } = {
    diff: 0,
    diffStatScopes: [],
  };
  const filterByScope = (entries: readonly DiffStatEntry[], paths?: readonly string[]) =>
    entries.filter(entry => !paths?.length || paths.includes('.') || paths.some(p => entry.path === p || entry.path.startsWith(`${p}/`)));
  return {
    calls,
    git: {
      async diffStat(_base, _head, paths) {
        calls.diffStatScopes.push(paths);
        return filterByScope(stats, paths);
      },
      async diff() {
        calls.diff++;
        return diffText;
      },
    },
  };
}

describe('boundedTargetDiff', () => {
  const base: Revision = { commit: 'a'.repeat(40), tree: '1'.repeat(40) };
  const head: Revision = { commit: 'b'.repeat(40), tree: '2'.repeat(40) };

  it('returns empty string without invoking git.diff when no scoped files changed', async () => {
    const { git, calls } = makeDiffGit([{ path: 'other/a.js', added: 2, deleted: 0, binary: false }], 'unused');
    expect(await boundedTargetDiff(git, base, head, ['unit-a'])).toBe('');
    expect(calls.diff).toBe(0);
  });

  it('returns full diff for small changes both unscoped and scoped', async () => {
    const stats: DiffStatEntry[] = Array.from({ length: TARGET_DIFF_MAX_FILES }, (_, i) => ({
      path: `src/unit/f${String(i).padStart(2, '0')}.js`,
      added: 3,
      deleted: 1,
      binary: false,
    }));
    const rawDiff = '--- a/src/unit/f00.js\n+++ b/src/unit/f00.js\n+export const ok = true;\n';
    const { git, calls } = makeDiffGit(stats, rawDiff);

    expect(await boundedTargetDiff(git, base, head)).toBe(rawDiff);
    expect(await boundedTargetDiff(git, base, head, ['src/unit'])).toBe(rawDiff);
    expect(calls.diff).toBe(2);
    expect(calls.diffStatScopes).toEqual([undefined, ['src/unit']]);
  });

  it('returns a bounded summary without calling git.diff when file count exceeds threshold (unscoped and scoped)', async () => {
    const stats: DiffStatEntry[] = Array.from({ length: TARGET_DIFF_MAX_FILES + 1 }, (_, i) => ({
      path: `src/large-unit/f${String(i).padStart(3, '0')}.js`,
      added: 2,
      deleted: 1,
      binary: false,
    }));
    const { git, calls } = makeDiffGit(stats, 'should-not-be-called');

    const unscoped = await boundedTargetDiff(git, base, head);
    const scoped = await boundedTargetDiff(git, base, head, ['src/large-unit']);
    expect(calls.diff).toBe(0);
    for (const summary of [unscoped, scoped]) {
      expect(summary).toContain(`Target diff summary (${TARGET_DIFF_MAX_FILES + 1} changed files`);
      expect(summary).toContain('- src/large-unit/f000.js (+2/-1)');
      expect(summary).toContain(`- src/large-unit/f${String(TARGET_DIFF_MAX_FILES).padStart(3, '0')}.js (+2/-1)`);
      expect(summary).not.toContain('more changed files');
    }
  });

  it('truncates summary list when changed files exceed summary cap', async () => {
    const total = TARGET_DIFF_SUMMARY_MAX_FILES + 5;
    const stats: DiffStatEntry[] = Array.from({ length: total }, (_, i) => ({
      path: `src/f${String(i).padStart(4, '0')}.js`,
      added: 1,
      deleted: 0,
      binary: false,
    }));
    const { git, calls } = makeDiffGit(stats, 'should-not-be-called');

    const summary = await boundedTargetDiff(git, base, head);
    expect(calls.diff).toBe(0);
    expect(summary).toContain(`Target diff summary (${total} changed files`);
    expect(summary).toContain(`- src/f${String(TARGET_DIFF_SUMMARY_MAX_FILES - 1).padStart(4, '0')}.js (+1/-0)`);
    expect(summary).not.toContain(`- src/f${String(TARGET_DIFF_SUMMARY_MAX_FILES).padStart(4, '0')}.js`);
    expect(summary).toContain('... and 5 more changed files');
  });

  it('gates on changed line count, binary files, and oversized single-line diffs', async () => {
    const manyLines = makeDiffGit(
      [{ path: 'src/big.js', added: TARGET_DIFF_MAX_LINES + 1, deleted: 0, binary: false }],
      'should-not-be-called',
    );
    const lineSummary = await boundedTargetDiff(manyLines.git, base, head, ['src/big.js']);
    expect(manyLines.calls.diff).toBe(0);
    expect(lineSummary).toContain(`- src/big.js (+${TARGET_DIFF_MAX_LINES + 1}/-0)`);

    const binaryChange = makeDiffGit(
      [{ path: 'assets/logo.png', added: 0, deleted: 0, binary: true }],
      'should-not-be-called',
    );
    const binarySummary = await boundedTargetDiff(binaryChange.git, base, head);
    expect(binaryChange.calls.diff).toBe(0);
    expect(binarySummary).toContain('- assets/logo.png (binary)');

    const hugeSingleLine = makeDiffGit(
      [{ path: 'src/bundle.min.js', added: 1, deleted: 0, binary: false }],
      'x'.repeat(TARGET_DIFF_MAX_CHARS + 1),
    );
    const charSummary = await boundedTargetDiff(hugeSingleLine.git, base, head, ['src/bundle.min.js']);
    expect(hugeSingleLine.calls.diff).toBe(1);
    expect(charSummary).toContain('- src/bundle.min.js (+1/-0)');
  });
});
