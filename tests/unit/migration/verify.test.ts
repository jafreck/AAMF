import { describe, expect, it } from 'vitest';
import type { Plan, Source, Unit } from '../../../src/contracts.ts';
import { completeSourceRanges } from '../../../src/knowledge/snippets.ts';
import {
  loadUnitSourceContext,
  UNIT_RAW_CONTEXT_MAX_FILES,
  UNIT_RAW_CONTEXT_MAX_LINES,
} from '../../../src/migration/verify.ts';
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

  it('completes whole-file ranges alongside partial ranges, deduplicates repeated files, and skips 0-line files', () => {
    const lines = new Map([['a.ts', 5], ['god.ts', 20], ['empty.ts', 0]]);
    expect(completeSourceRanges(['a.ts', 'god.ts'], undefined, lines)).toBeUndefined();
    expect(
      completeSourceRanges(
        ['a.ts', 'a.ts', 'god.ts', 'empty.ts'],
        [{ path: 'god.ts', start: 11, end: 20 }],
        lines,
      ),
    ).toEqual([
      { path: 'god.ts', start: 11, end: 20 },
      { path: 'a.ts', start: 1, end: 5 },
    ]);
  });
});
