import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  AgentAssignment,
  AgentResult,
  CheckResult,
  CommunityResolution,
  Dispatch,
  DispatchEnvironment,
  Source,
} from '../../src/contracts.ts';
import { validatePlan } from '../../src/knowledge/index.ts';
import { MigrationPausedError } from '../../src/migration/services.ts';
import { database, migrate, replan } from '../../src/run.ts';
import { queryRun, readFacts } from '../../src/state/read-model.ts';
import { FakeGit } from '../shared/fake-git.ts';
import { makeSource, makeSpec } from '../shared/fixtures.ts';

async function writeTargetFile(cwd: string, relPath: string, content: string): Promise<void> {
  const dest = join(cwd, relPath);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, content, 'utf8');
}

async function withTempRoot(prefix: string, body: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function validated(env: DispatchEnvironment, result: AgentResult): Promise<AgentResult> {
  await env.validateResponse?.(result);
  return result;
}

const buildPass = async (): Promise<CheckResult[]> => [
  { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
];

function makeDispatch(
  handle: (assignment: AgentAssignment, env: DispatchEnvironment) => Promise<AgentResult | undefined>,
): Dispatch {
  return async (assignment, env) => {
    const custom = await handle(assignment, env);
    if (custom) return custom;
    if (assignment.job === 'scaffold') {
      await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
      return { status: 'pass', summary: 'Scaffolded', findings: [] };
    }
    if (assignment.job === 'task') {
      for (const file of assignment.scope) {
        await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
      }
      return { status: 'pass', summary: 'Implemented', findings: [] };
    }
    return { status: 'pass', summary: 'OK', findings: [] };
  };
}

describe('large-codebase scaling fake integration', () => {
  it('splits a mega-file via Lore symbol communities, runs scoped JIT plan-unit with single-validation and skip-ref protection', () =>
    withTempRoot('raa-fi-jit-split-', async root => {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 2, onExhausted: 'pause' },
      });
      const commOrder = 'c-111111111111';
      const commAuth = 'c-222222222222';
      const commHelper = 'c-333333333333';
      const godText = Array.from({ length: 20 }, (_, i) => `export const g${i + 1} = ${i + 1};`).join('\n') + '\n';
      const communities = new Map<string, CommunityResolution>([
        [commOrder, {
          id: commOrder,
          parentId: null,
          label: 'god.ts:order',
          kind: 'symbol_slice',
          level: 0,
          fileCount: 1,
          symbolCount: 1,
          totalLines: 10,
          hubSymbols: ['order'],
          sampleFiles: ['src/god.ts'],
          canDrillDown: false,
          wholeFiles: [],
          partialFiles: [{ filePath: 'src/god.ts', totalLines: 20, ownedLines: 10, ranges: [{ start: 1, end: 10 }] }],
          symbols: [{ id: 'sym-order', filePath: 'src/god.ts', name: 'order', kind: 'function', signature: null, startLine: 1, endLine: 10 }],
          truncatedSymbols: false,
        }],
        [commAuth, {
          id: commAuth,
          parentId: null,
          label: 'god.ts:auth',
          kind: 'symbol_slice',
          level: 0,
          fileCount: 1,
          symbolCount: 1,
          totalLines: 10,
          hubSymbols: ['auth'],
          sampleFiles: ['src/god.ts'],
          canDrillDown: false,
          wholeFiles: [],
          partialFiles: [{ filePath: 'src/god.ts', totalLines: 20, ownedLines: 10, ranges: [{ start: 11, end: 20 }] }],
          symbols: [{ id: 'sym-auth', filePath: 'src/god.ts', name: 'auth', kind: 'function', signature: null, startLine: 11, endLine: 20 }],
          truncatedSymbols: false,
        }],
        [commHelper, {
          id: commHelper,
          parentId: null,
          label: 'helper.ts',
          kind: 'file',
          level: 0,
          fileCount: 1,
          symbolCount: 1,
          totalLines: 1,
          hubSymbols: ['helper'],
          sampleFiles: ['src/helper.ts'],
          canDrillDown: false,
          wholeFiles: ['src/helper.ts'],
          partialFiles: [],
          symbols: [{ id: 'sym-helper', filePath: 'src/helper.ts', name: 'helper', kind: 'function', signature: null, startLine: 1, endLine: 1 }],
          truncatedSymbols: false,
        }],
      ]);
      const source = makeSource(
        root,
        { 'src/god.ts': godText, 'src/helper.ts': 'export const helper = 1;\n' },
        {
          communities,
          fileGraph: [{ sourceFile: 'src/god.ts', targetFile: 'src/helper.ts', weight: 1, kinds: { call: 1 } }],
          symbolEdges: [
            { fromFile: 'src/god.ts', fromLine: 15, toFile: 'src/god.ts', toSymbolId: 'sym-order', toStartLine: 1, toEndLine: 10, kind: 'call', name: 'order' },
            { fromFile: 'src/god.ts', fromLine: 5, toFile: 'src/helper.ts', toSymbolId: 'sym-helper', toStartLine: 1, toEndLine: 1, kind: 'call', name: 'helper' },
          ],
        },
      );
      const git = new FakeGit('jit-split-run');
      let planValidateCalls = 0;
      let helperSkipRejected = false;
      const planUnitOrder: string[] = [];
      let authUnitGraphSeen = '';

      const dispatch = makeDispatch(async (assignment, env) => {
        if (assignment.job === 'plan') {
          return validated(env, {
            status: 'pass',
            summary: 'JIT community plan',
            findings: [],
            plan: {
              architecture: 'Split mega-file with JIT task planning',
              skippedSources: [],
              units: [
                { id: 'helper', root: 'out/helper', contract: 'Helper', dependsOn: [], clusters: [commHelper], tasks: [] },
                { id: 'order', root: 'out/order', contract: 'Order', dependsOn: [], clusters: [commOrder], tasks: [] },
                { id: 'auth', root: 'out/auth', contract: 'Auth', dependsOn: [], clusters: [commAuth], tasks: [] },
              ],
            },
          });
        }
        if (assignment.job === 'plan-unit') {
          const unitId = assignment.unit!.id;
          planUnitOrder.push(unitId);
          if (unitId === 'helper' && !helperSkipRejected) {
            helperSkipRejected = true;
            return validated(env, {
              status: 'pass',
              summary: 'Try skipping referenced helper',
              findings: [],
              tasks: [{ id: 'helper-noop', description: 'Skip', sources: ['src/helper.ts'], paths: ['out/helper/h.js'], dependsOn: [] }],
              skippedSources: [{ path: 'src/helper.ts', reason: 'Attempt to skip referenced file' }],
            });
          }
          if (unitId === 'helper') {
            return validated(env, {
              status: 'pass',
              summary: 'Planned helper',
              findings: [],
              tasks: [{ id: 'helper-t1', description: 'Port helper', sources: ['src/helper.ts'], paths: ['out/helper/h.js'], dependsOn: [] }],
              skippedSources: [],
            });
          }
          if (unitId === 'order') {
            return validated(env, {
              status: 'pass',
              summary: 'Planned order slice',
              findings: [],
              tasks: [{
                id: 'order-t1',
                description: 'Port order slice',
                sources: ['src/god.ts'],
                paths: ['out/order/order.js'],
                dependsOn: [],
                ranges: [{ path: 'src/god.ts', start: 1, end: 10 }],
              }],
              skippedSources: [],
            });
          }
          authUnitGraphSeen = assignment.sourceContext ?? '';
          return validated(env, {
            status: 'pass',
            summary: 'Planned auth slice',
            findings: [],
            tasks: [{
              id: 'auth-t1',
              description: 'Port auth slice',
              sources: ['src/god.ts'],
              paths: ['out/auth/auth.js'],
              dependsOn: [],
              ranges: [{ path: 'src/god.ts', start: 11, end: 20 }],
            }],
            skippedSources: [],
          });
        }
        return undefined;
      });

      const cp = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check: buildPass,
        git,
        validatePlan: (s, src, p, opts) => {
          planValidateCalls++;
          return validatePlan(s, src, p, opts);
        },
      });
      expect(cp.name).toBe('final');
      expect(planValidateCalls).toBe(1);
      expect(planUnitOrder).toEqual(['helper', 'helper', 'order', 'auth']);
      expect(JSON.parse(authUnitGraphSeen)).toMatchObject({
        files: [{ file: 'src/god.ts', lines: 20, ranges: [{ start: 11, end: 20 }] }],
      });

      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.units.find(u => u.id === 'order')?.dependsOn).toEqual(['helper']);
      expect(facts.units.find(u => u.id === 'auth')?.dependsOn).toEqual(['order']);
      expect(facts.attempts.filter(a => a.kind === 'plan-unit').length).toBeGreaterThanOrEqual(4);
    }));

  it('replanUnit preserves done units with Lore edges to replanned units and passes scoped replan context', () =>
    withTempRoot('raa-fi-replan-locked-', async root => {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 1, onExhausted: 'pause' },
      });
      const source = makeSource(
        root,
        { 'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n' },
        { fileGraph: [{ sourceFile: 'a.ts', targetFile: 'b.ts', weight: 2, kinds: { call: 2 } }] },
      );
      const git = new FakeGit('replan-locked-run');
      let replanSeen: { sourceContext?: string; details?: Record<string, unknown> } = {};
      let replanValidateCalls = 0;

      const dispatch = makeDispatch(async (assignment, env) => {
        if (assignment.job === 'plan') {
          return validated(env, {
            status: 'pass',
            summary: 'Initial plan with inverted order so alpha completes before beta',
            findings: [],
            plan: {
              architecture: 'Alpha first, then beta',
              skippedSources: [],
              units: [
                { id: 'alpha', root: 'out/alpha', contract: 'Alpha', dependsOn: [], tasks: [{ id: 'alpha-t1', description: 'Alpha', sources: ['a.ts'], paths: ['out/alpha/a.js'], dependsOn: [] }] },
                { id: 'beta', root: 'out/beta', contract: 'Beta', dependsOn: ['alpha'], tasks: [{ id: 'beta-t1', description: 'Beta', sources: ['b.ts'], paths: ['out/beta/b.js'], dependsOn: [] }] },
              ],
            },
          });
        }
        if (assignment.job === 'replan') {
          replanSeen = { sourceContext: assignment.sourceContext, details: assignment.details };
          return validated(env, {
            status: 'pass',
            summary: 'Replanned beta without touching done alpha',
            findings: [],
            planPatch: {
              units: [{
                id: 'beta',
                root: 'out/beta',
                contract: 'Beta v2',
                dependsOn: ['alpha'],
                tasks: [{ id: 'beta-t2', description: 'Beta v2', sources: ['b.ts'], paths: ['out/beta/b2.js'], dependsOn: [] }],
              }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
            },
          });
        }
        return undefined;
      });

      await migrate(spec, 'run', 'unit:alpha', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check: buildPass,
        git,
      });

      const updatedPlan = await replan(spec, 'beta', { reason: 'Refine beta' }, new AbortController().signal, {
        index: async () => source,
        dispatch,
        check: buildPass,
        git,
        validatePlan: (s, src, p, opts) => {
          replanValidateCalls++;
          return validatePlan(s, src, p, opts);
        },
      });
      expect(replanValidateCalls).toBe(1);
      expect(updatedPlan.units.find(u => u.id === 'alpha')?.dependsOn).toEqual([]);
      expect(updatedPlan.units.find(u => u.id === 'beta')?.tasks[0]?.id).toBe('beta-t2');
      expect('unitSummaries' in (replanSeen.details ?? {})).toBe(true);
      expect('currentPlan' in (replanSeen.details ?? {})).toBe(false);
      expect(JSON.parse(replanSeen.sourceContext ?? '{}')).toMatchObject({ files: [{ file: 'b.ts' }] });
    }));

  it('pauses cleanly without aborting running sibling units when plan-unit exhausts retries under onExhausted pause', () =>
    withTempRoot('raa-fi-plan-unit-pause-', async root => {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 1, onExhausted: 'pause' },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, { 'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n' });
      const git = new FakeGit('plan-unit-pause-run');

      let releaseBeta!: () => void;
      const betaGate = new Promise<void>(resolve => { releaseBeta = resolve; });
      let betaStarted!: () => void;
      const betaStartedPromise = new Promise<void>(resolve => { betaStarted = resolve; });
      let alphaPlanAttempts = 0;
      let betaSawAbort = false;

      const dispatch = makeDispatch(async (assignment, env) => {
        if (assignment.job === 'plan') {
          return validated(env, {
            status: 'pass',
            summary: 'Two independent JIT/inline sibling units',
            findings: [],
            plan: {
              architecture: 'Concurrent alpha (JIT) and beta (inline)',
              skippedSources: [],
              units: [
                { id: 'alpha', root: 'out/alpha', contract: 'Alpha JIT', dependsOn: [], sources: ['a.ts'], tasks: [] },
                { id: 'beta', root: 'out/beta', contract: 'Beta inline', dependsOn: [], tasks: [{ id: 'beta-t1', description: 'Beta', sources: ['b.ts'], paths: ['out/beta/b.js'], dependsOn: [] }] },
              ],
            },
          });
        }
        if (assignment.job === 'plan-unit' && assignment.unit?.id === 'alpha') {
          await betaStartedPromise;
          alphaPlanAttempts++;
          if (alphaPlanAttempts >= 2) releaseBeta();
          return { status: 'failed', summary: 'Unable to plan alpha tasks', findings: [] };
        }
        if (assignment.job === 'task' && assignment.task?.id === 'beta-t1') {
          betaStarted();
          env.signal.addEventListener('abort', () => { betaSawAbort = true; }, { once: true });
          await betaGate;
          if (env.signal.aborted) betaSawAbort = true;
          await writeTargetFile(env.cwd, 'out/beta/b.js', 'export const b = 2;\n');
          return { status: 'pass', summary: 'Beta done', findings: [] };
        }
        return undefined;
      });

      await expect(
        migrate(spec, 'run', 'final', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check: buildPass,
          git,
        }),
      ).rejects.toThrow(MigrationPausedError);

      expect(alphaPlanAttempts).toBe(2);
      expect(betaSawAbort).toBe(false);
      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.run.status).toBe('paused');
      expect(facts.units.find(u => u.id === 'alpha')?.status).toBe('paused');
      expect(facts.units.find(u => u.id === 'beta')?.status).toBe('done');
    }));

  it('retries concurrent plan-unit on TaskIdCollisionError with refreshed reservedTaskIds', () =>
    withTempRoot('raa-fi-plan-unit-collision-', async root => {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 2, onExhausted: 'pause' },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, { 'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n' });
      const git = new FakeGit('plan-unit-collision-run');

      let arrived = 0;
      let releaseBoth!: () => void;
      const bothValidated = new Promise<void>(resolve => { releaseBoth = resolve; });
      const attemptsByUnit = new Map<string, number>();
      const reservedOnRetry = new Map<string, string[]>();

      const dispatch = makeDispatch(async (assignment, env) => {
        if (assignment.job === 'plan') {
          return validated(env, {
            status: 'pass',
            summary: 'Two concurrent JIT sibling units',
            findings: [],
            plan: {
              architecture: 'Concurrent JIT alpha and beta',
              skippedSources: [],
              units: [
                { id: 'alpha', root: 'out/alpha', contract: 'Alpha', dependsOn: [], sources: ['a.ts'], tasks: [] },
                { id: 'beta', root: 'out/beta', contract: 'Beta', dependsOn: [], sources: ['b.ts'], tasks: [] },
              ],
            },
          });
        }
        if (assignment.job === 'plan-unit') {
          const unitId = assignment.unit!.id;
          const count = (attemptsByUnit.get(unitId) ?? 0) + 1;
          attemptsByUnit.set(unitId, count);
          const srcFile = unitId === 'alpha' ? 'a.ts' : 'b.ts';
          const outFile = `out/${unitId}/${unitId}.js`;
          if (count === 1) {
            const colliding = await validated(env, {
              status: 'pass',
              summary: 'Pick colliding task ID',
              findings: [],
              tasks: [{ id: 'shared-task', description: `Port ${unitId}`, sources: [srcFile], paths: [outFile], dependsOn: [] }],
              skippedSources: [],
            });
            arrived++;
            if (arrived === 2) releaseBoth();
            await bothValidated;
            return colliding;
          }
          const rawReserved = assignment.details?.reservedTaskIds;
          reservedOnRetry.set(
            unitId,
            Array.isArray(rawReserved) ? rawReserved.filter((item): item is string => typeof item === 'string') : [],
          );
          return validated(env, {
            status: 'pass',
            summary: 'Pick unique task ID after collision',
            findings: [],
            tasks: [{ id: `${unitId}-unique`, description: `Port ${unitId}`, sources: [srcFile], paths: [outFile], dependsOn: [] }],
            skippedSources: [],
          });
        }
        return undefined;
      });

      const cp = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check: buildPass,
        git,
      });
      expect(cp.name).toBe('final');
      expect((attemptsByUnit.get('alpha') ?? 0) + (attemptsByUnit.get('beta') ?? 0)).toBe(3);
      expect(reservedOnRetry.size).toBe(1);
      expect([...reservedOnRetry.values()][0]).toContain('shared-task');

      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.tasks.map(t => t.id)).toContain('shared-task');
      expect(facts.tasks.length).toBe(2);
    }));

  it('replanUnit succeeds after a completed JIT unit skipped files and alongside a completed 0-line unit', () =>
    withTempRoot('raa-fi-jit-skip-replan-', async root => {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 1, onExhausted: 'pause' },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\nexport const a2 = 2;\n',
        'dead.ts': 'export const dead = 0;\nexport const dead2 = 0;\n',
        'empty.ts': '',
        'b.ts': 'export const b = 2;\n',
      });
      const git = new FakeGit('jit-skip-replan-run');

      const dispatch = makeDispatch(async (assignment, env) => {
        if (assignment.job === 'plan') {
          return validated(env, {
            status: 'pass',
            summary: 'JIT alpha with dead file, 0-line empty unit, and beta',
            findings: [],
            plan: {
              architecture: 'Alpha + empty + beta',
              skippedSources: [],
              units: [
                { id: 'alpha', root: 'out/alpha', contract: 'Alpha', dependsOn: [], sources: ['a.ts', 'dead.ts'], tasks: [] },
                { id: 'empty-u', root: 'out/empty', contract: 'Empty', dependsOn: [], tasks: [{ id: 'empty-t1', description: 'Empty', sources: ['empty.ts'], paths: ['out/empty/e.js'], dependsOn: [] }] },
                { id: 'beta', root: 'out/beta', contract: 'Beta', dependsOn: ['alpha', 'empty-u'], tasks: [{ id: 'beta-t1', description: 'Beta', sources: ['b.ts'], paths: ['out/beta/b.js'], dependsOn: [] }] },
              ],
            },
          });
        }
        if (assignment.job === 'plan-unit' && assignment.unit?.id === 'alpha') {
          return validated(env, {
            status: 'pass',
            summary: 'Skip dead.ts and port a.ts',
            findings: [],
            tasks: [{ id: 'alpha-t1', description: 'Port a', sources: ['a.ts'], paths: ['out/alpha/a.js'], dependsOn: [] }],
            skippedSources: [{ path: 'dead.ts', reason: 'Unreferenced dead file' }],
          });
        }
        if (assignment.job === 'replan') {
          return validated(env, {
            status: 'pass',
            summary: 'Replan beta cleanly after alpha JIT skip and empty-u completion',
            findings: [],
            planPatch: {
              units: [{
                id: 'beta',
                root: 'out/beta',
                contract: 'Beta v2',
                dependsOn: ['alpha', 'empty-u'],
                tasks: [{ id: 'beta-t2', description: 'Beta v2', sources: ['b.ts'], paths: ['out/beta/b2.js'], dependsOn: [] }],
              }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
            },
          });
        }
        return undefined;
      });

      await migrate(spec, 'run', 'unit:alpha', new AbortController().signal, { index: async () => source, dispatch, check: buildPass, git });
      await migrate(spec, 'resume', 'unit:empty-u', new AbortController().signal, { index: async () => source, dispatch, check: buildPass, git });

      const updated = await replan(spec, 'beta', { reason: 'Adjust beta after JIT skip' }, new AbortController().signal, {
        index: async () => source,
        dispatch,
        check: buildPass,
        git,
      });
      expect(updated.units.find(u => u.id === 'alpha')?.sourceLines).toBe(2);
      expect(updated.units.find(u => u.id === 'empty-u')?.sourceLines).toBe(0);
      expect(updated.units.find(u => u.id === 'beta')?.tasks[0]?.id).toBe('beta-t2');
    }));

  it('scopes unit repair, review, and mixed whole+split tasks to owned ranges, excludes unit-skipped files, and avoids raw context on oversized units', () =>
    withTempRoot('raa-fi-verify-scaling-', async root => {
      const spec = makeSpec(root, {
        checks: { review: 'unit' },
        budgets: { maxRepairAttempts: 2, maxReviewRounds: 1, onExhausted: 'pause' },
      });
      const godLines = Array.from({ length: 20 }, (_, i) => `export const g${i + 1} = ${i + 1};`).join('\n') + '\n';
      const bigLines = `${'export const big = 1;\n'.repeat(4_100)}`;
      const baseSource = makeSource(root, {
        'src/god.ts': godLines,
        'src/helper.ts': 'export const helper = 42;\n',
        'src/dead.ts': 'export const dead = 0;\n',
        'src/big.ts': bigLines,
      });
      const contextCalls: Array<{ files: readonly string[]; ranges?: readonly unknown[] }> = [];
      const source: Source = {
        ...baseSource,
        async context(files, ranges) {
          contextCalls.push({ files, ranges });
          return baseSource.context(files, ranges);
        },
      };
      const git = new FakeGit('verify-scaling-run');

      let mixedTaskContext = '';
      let sliceRepairContext = '';
      let sliceReviewContext = '';
      let bigReviewContext = '';
      let sliceCheckCalls = 0;

      const dispatch = makeDispatch(async (assignment, env) => {
        if (assignment.job === 'plan') {
          return validated(env, {
            status: 'pass',
            summary: 'Plan mixed whole+split unit (JIT with dead file) + large unit',
            findings: [],
            plan: {
              architecture: 'Split slice + helper + big unit',
              skippedSources: [],
              units: [
                { id: 'slice-a', root: 'out/slice-a', contract: 'Slice A + helper + dead', dependsOn: [], sources: ['src/god.ts', 'src/helper.ts', 'src/dead.ts'], ranges: [{ path: 'src/god.ts', start: 1, end: 10 }], tasks: [] },
                { id: 'slice-b', root: 'out/slice-b', contract: 'Slice B', dependsOn: [], sources: ['src/god.ts'], ranges: [{ path: 'src/god.ts', start: 11, end: 20 }], tasks: [{ id: 'slice-b-t1', description: 'Port slice B', sources: ['src/god.ts'], paths: ['out/slice-b/b.js'], dependsOn: [], ranges: [{ path: 'src/god.ts', start: 11, end: 20 }] }] },
                { id: 'big-u', root: 'out/big', contract: 'Big unit', dependsOn: [], sources: ['src/big.ts'], tasks: [{ id: 'big-t1', description: 'Port big', sources: ['src/big.ts'], paths: ['out/big/big.js'], dependsOn: [] }] },
              ],
            },
          });
        }
        if (assignment.job === 'plan-unit' && assignment.unit?.id === 'slice-a') {
          return validated(env, {
            status: 'pass',
            summary: 'Skip dead file and port whole helper + split slice A in one task',
            findings: [],
            tasks: [{ id: 'slice-a-t1', description: 'Port slice A and helper', sources: ['src/god.ts', 'src/helper.ts'], paths: ['out/slice-a/a.js'], dependsOn: [], ranges: [{ path: 'src/god.ts', start: 1, end: 10 }] }],
            skippedSources: [{ path: 'src/dead.ts', reason: 'Unused legacy file' }],
          });
        }
        if (assignment.job === 'task' && assignment.task?.id === 'slice-a-t1') {
          mixedTaskContext = assignment.sourceContext ?? '';
          return undefined;
        }
        if (assignment.job === 'repair' && assignment.unit?.id === 'slice-a') {
          sliceRepairContext = assignment.sourceContext ?? '';
          await writeTargetFile(env.cwd, 'out/slice-a/a.js', 'export const repaired = true;\n');
          return { status: 'pass', summary: 'Repaired slice A', findings: [] };
        }
        if (assignment.job === 'review') {
          if (assignment.unit?.id === 'slice-a') sliceReviewContext = assignment.sourceContext ?? '';
          if (assignment.unit?.id === 'big-u') bigReviewContext = assignment.sourceContext ?? '';
          return { status: 'pass', summary: 'Reviewed OK', findings: [] };
        }
        return undefined;
      });

      const check = async (params: { scope: string; unit?: { id: string } }): Promise<CheckResult[]> => {
        if (params.scope === 'unit' && params.unit?.id === 'slice-a') {
          sliceCheckCalls++;
          if (sliceCheckCalls === 1) {
            return [{ name: 'build', passed: false, severity: 'hard', exitCode: 1, durationMs: 5, output: 'Fix slice-a' }];
          }
        }
        return buildPass();
      };

      const cp = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(cp.name).toBe('final');

      const expectedMixedContext = [
        expect.objectContaining({ file: 'src/god.ts', ranges: [{ path: 'src/god.ts', start: 1, end: 10 }], text: expect.stringContaining('g1 = 1') }),
        expect.objectContaining({ file: 'src/helper.ts', ranges: [{ path: 'src/helper.ts', start: 1, end: 1 }], text: 'export const helper = 42;\n' }),
      ];
      expect(JSON.parse(mixedTaskContext)).toEqual(expectedMixedContext);
      expect(mixedTaskContext).not.toContain('g11 = 11');
      expect(JSON.parse(sliceRepairContext)).toEqual(expectedMixedContext);
      expect(sliceRepairContext).not.toContain('g11 = 11');
      expect(sliceRepairContext).not.toContain('src/dead.ts');
      expect(JSON.parse(sliceReviewContext)).toEqual(expectedMixedContext);
      expect(sliceReviewContext).not.toContain('g11 = 11');

      expect(JSON.parse(bigReviewContext)).toMatchObject({ files: [{ file: 'src/big.ts', lines: 4_100 }] });
      expect(contextCalls.filter(call => call.files.includes('src/big.ts'))).toHaveLength(1);
    }));
});
