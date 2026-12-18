import { projectRunState } from '../../../src/observability/run-state-projector.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildCodebaseSummary, openDb } from '@jafreck/lore';
import { buildInitialObligations, extractSourceGraphSnapshot, type SourceIndexResult, type SourceIndexService } from '../../../src/analysis/index.js';
import type { BackendCommandRequest, BackendCommandSpec } from '../../../src/agents/index.js';
import { parseMigrationSpec, type AgentRole, type MigrationSpec } from '../../../src/spec/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { createKeyedFakeWorkspace } from '../../helpers/fake-git-workspace.js';
import { isMemoryPath } from '../../helpers/memory-workspace-fs.js';
import { createTestResources, writeWorkspaceFile as writeTargetFile } from '../../helpers/test-resources.js';
import { MockAdapter, createMockSandbox } from '../../helpers/runtime-regression-fixtures.js';

const resources = createTestResources();
const fakeWs = createKeyedFakeWorkspace();
const makeTempDir = (label: string, storage: 'memory' | 'disk' = 'memory') =>
  resources.directory(storage, `edge-cases-${label}`);
afterAll(async () => {
  fakeWs.clear();
  await resources.cleanup();
});

describe('Runtime seam and retry context', () => {

  it('wires Stage 1 giant-symbol submoduleSplits, Stage 2 SCC seam contracts, and Stage 3 deferredCycleDeps prompts', async () => {
    const baseDir = await makeTempDir('scc-and-splits');
    const sourceDir = join(baseDir, 'src-repo');
    const outputDir = join(baseDir, 'target');
    const stateDir = join(baseDir, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/mega.c'), 'int mega_exec(void) { return 0; }\n');
    await writeFile(join(sourceDir, 'src/scc_a.c'), 'int scc_a_fn(void) { return 0; }\n');
    await writeFile(join(sourceDir, 'src/scc_b.c'), 'int scc_b_fn(void) { return 0; }\n');

    const spec = parseMigrationSpec({
      projectName: 'scc-splits-e2e',
      source: { path: sourceDir, language: 'c' },
      target: { outputPath: outputDir, language: 'rust', commands: {} },
      agents: { concurrency: 2 },
      pipeline: {
        stateDir,
        maxLinesPerTask: 250,
        coalesceSmallTasks: false,
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
    });

    const sourceIndexService: Pick<SourceIndexService, 'index'> = {
      async index(s: MigrationSpec): Promise<SourceIndexResult> {
        const dbPath = join(s.pipeline.stateDir, 'kb.db');
        await mkdir(dirname(dbPath), { recursive: true });
        const wdb = openDb(isMemoryPath(dbPath) ? ':memory:' : dbPath);
        try {
          wdb.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run(s.source.branch, 0);
          wdb.prepare('DELETE FROM symbol_refs').run();
          wdb.prepare('DELETE FROM symbols').run();
          wdb.prepare('DELETE FROM files').run();
          const insFile = wdb.prepare(
            `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, 500, 'baseline', 0)`,
          );
          const fMega = Number(insFile.run('src/mega.c', s.source.branch, 'c').lastInsertRowid);
          const fSccA = Number(insFile.run('src/scc_a.c', s.source.branch, 'c').lastInsertRowid);
          const fSccB = Number(insFile.run('src/scc_b.c', s.source.branch, 'c').lastInsertRowid);
          const insSym = wdb.prepare(
            `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
             VALUES (?, ?, 'function', ?, ?, ?, 1, 'baseline', 0)`,
          );
          // Giant monolithic symbol: 400 lines (0..399 -> 1..400) > maxLinesPerTask (250)
          const sMega = Number(insSym.run(fMega, 'mega_exec', 0, 399, 'int mega_exec(void)').lastInsertRowid);
          // Oversized 2-file SCC: 200 + 200 = 400 lines > maxLinesPerTask (250)
          const sSccA = Number(insSym.run(fSccA, 'scc_a_fn', 0, 199, 'int scc_a_fn(void)').lastInsertRowid);
          const sSccB = Number(insSym.run(fSccB, 'scc_b_fn', 0, 199, 'int scc_b_fn(void)').lastInsertRowid);
          wdb.prepare(
            `INSERT INTO symbol_metrics (symbol_id, line_count, param_count, cyclomatic, max_nesting, layer, generation)
             VALUES (?, 400, 0, 95, 5, 'baseline', 0)`,
          ).run(sMega);
          const insCall = wdb.prepare(
            `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
             VALUES (?, ?, ?, ?, ?, 'direct', 'scip_definition', 'baseline', 0)`,
          );
          for (let i = 0; i < 16; i++) {
            insCall.run(sSccB, fSccB, sSccA, 'scc_a_fn', 10 + i);
          }
          insCall.run(sSccA, fSccA, sSccB, 'scc_b_fn', 12);
          const summary = buildCodebaseSummary(wdb, { branch: s.source.branch });
          const graph = extractSourceGraphSnapshot(wdb, { branch: s.source.branch, rootDir: sourceDir });
          return {
            dbPath,
            fingerprint: 'fp-scc-splits',
            summary,
            graph,
            fileSccs: graph.fileSccs,
            obligations: buildInitialObligations(s, graph),
            moduleDocsDir: join(s.pipeline.stateDir, 'analysis', 'module-docs'),
            mcpUrl: '',
            close: async () => undefined,
          };
        } finally {
          wdb.close();
        }
      },
    };

    const capturedPrompts: { role: AgentRole; prompt: string; taskId?: string }[] = [];
    const authoredPaths = new Map<string, string>();
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-scc-splits',
      sandbox: createMockSandbox(async (req) => {
        capturedPrompts.push({ role: req.role, prompt: req.prompt, taskId: req.taskId });
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'Single engine unit with submoduleSplits',
              outputFiles: [],
              units: [
                {
                  id: 'engine',
                  name: 'Engine',
                  targetPath: 'crates/engine',
                  sourceFiles: ['src/mega.c', 'src/scc_a.c', 'src/scc_b.c'],
                  dependsOn: [],
                },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              submoduleSplits: {
                'src/mega.c': [
                  { name: 'mega part 1', targetPath: 'crates/engine/src/mega_p1.rs', startLine: 1, endLine: 200, symbols: ['mega_exec'] },
                  { name: 'mega part 2', targetPath: 'crates/engine/src/mega_p2.rs', startLine: 201, endLine: 400 },
                ],
              },
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          const targetSectionIdx = req.prompt.lastIndexOf('Owned Target Paths');
          const searchSlice = targetSectionIdx >= 0 ? req.prompt.slice(targetSectionIdx) : req.prompt;
          const targetMatch = searchSlice.match(/crates\/engine\/src\/[a-z0-9_]+\.rs/);
          const outFile = targetMatch?.[0] ?? 'crates/engine/src/scc_a.rs';
          await writeTargetFile(req.cwd, outFile, 'pub fn impl_fn() -> i32 { 1 }\n#[test] fn t() { assert_eq!(impl_fn(), 1); }\n');
          if (req.taskId) authoredPaths.set(req.taskId, outFile);
          return {
            json: {
              status: 'completed',
              taskId: req.taskId ?? 'engine-t01',
              summary: 'Implemented',
              outputFiles: [outFile],
            },
          };
        }
        if (req.role === 'auditor') {
          const targetPath = req.taskId ? authoredPaths.get(req.taskId) : undefined;
          const obligations = targetPath
            ? [...req.prompt.matchAll(/^- "(intra-cycle-stub:[^"]+)":/gm)].map((match) => ({
              obligationId: match[1]!, targetPath,
            }))
            : [];
          return {
            json: {
              status: 'completed',
              summary: 'Passed audit',
              outputFiles: [],
              coverage: { checkedFiles: [targetPath ?? 'crates/engine/src/scc_a.rs'], checkedSymbols: ['scc_a_fn'] },
              placeholderWitnesses: obligations,
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
      backend: new MockAdapter(),
      sourceIndexService,
    });

    const res = await rt.run({ until: 'unit:engine' });
    expect(res.status).toBe('stopped');

    // Stage 1 saw giant symbol & forwarded submoduleSplits
    const archPrompt = capturedPrompts.find((p) => p.role === 'architect')!.prompt;
    expect(archPrompt).toContain('Giant Monolithic Symbols (Consider submoduleSplits)');
    expect(archPrompt).toContain('mega_exec');
    expect(archPrompt).toContain('cyclomatic=95');
    expect(res.stage1?.proposal.submoduleSplits?.['src/mega.c']).toHaveLength(2);

    // Stage 3 injected Deferred Intra-Unit Cycle Seams into at least one implementer prompt
    const implPrompts = capturedPrompts.filter((p) => p.role === 'implementer');
    expect(implPrompts.some((p) => p.prompt.includes('Deferred Intra-Unit Cycle Seams'))).toBe(true);

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const observed = ledger.listGateResults().flatMap(gate =>
        gate.passed && Array.isArray(gate.evidence?.['placeholderWitnesses']) ? gate.evidence['placeholderWitnesses'] as unknown[] : [],
      );
      const placeholders = ledger.listObligations({ unitId: 'engine' }).filter(obligation => obligation.kind === 'skeleton-placeholder');
      expect(placeholders.length).toBeGreaterThan(0);
      for (const placeholder of placeholders) {
        expect(placeholder.status).toBe('discharged');
        expect(observed).toContainEqual(expect.objectContaining({ obligationId: placeholder.id }));
      }
    } finally {
      ledger.close();
    }

    expect((await projectRunState(stateDir))?.units).toEqual(expect.arrayContaining([expect.objectContaining({ unitId: 'engine' })]));
  });

  it('routes localized attempt-2 fix to balanced model, escalates attempt-3 back to frontier, and injects Stage 2 pre-sliced Lore boundary context', async () => {
    const root = await makeTempDir('localized-retry-and-boundary');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/base.c'), 'int base_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/heavy.c'), 'int heavy_fn(int x) { return base_fn(x) + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'localized-boundary',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: {
        runtime: 'replay',
        concurrency: 1,
        tiers: {
          fast: { model: 'fast-m', effort: 'low' },
          balanced: { model: 'balanced-m', effort: 'medium' },
          frontier: { model: 'frontier-m', effort: 'high' },
        },
        retryEscalation: { onAttempt: 2, tier: 'frontier', effort: 'max' },
      },
      pipeline: { stateDir, maxLinesPerTask: 300, confinement: { enabled: false } },
      verification: { maxTaskRetries: 2, auditMode: 'every-task', sampleRate: 0 },
    });

    // Source index with cross-unit call edge heavy_fn -> base_fn and high complexity on heavy_fn so difficulty === 'high'
    const sourceIndexService: Pick<SourceIndexService, 'index'> = {
      async index(s: MigrationSpec): Promise<SourceIndexResult> {
        const dbPath = join(s.pipeline.stateDir, 'kb.db');
        await mkdir(dirname(dbPath), { recursive: true });
        const wdb = openDb(isMemoryPath(dbPath) ? ':memory:' : dbPath);
        try {
          wdb.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run(s.source.branch, 0);
          wdb.prepare('DELETE FROM symbol_refs').run();
          wdb.prepare('DELETE FROM symbols').run();
          wdb.prepare('DELETE FROM files').run();
          const insFile = wdb.prepare(
            `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, 'c', 500, 'baseline', 0)`,
          );
          const fBase = Number(insFile.run('src/base.c', s.source.branch).lastInsertRowid);
          const fHeavy = Number(insFile.run('src/heavy.c', s.source.branch).lastInsertRowid);
          const insSym = wdb.prepare(
            `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
             VALUES (?, ?, 'function', ?, ?, ?, 1, 'baseline', 0)`,
          );
          const sBase = Number(insSym.run(fBase, 'base_fn', 0, 15, 'int base_fn(int x)').lastInsertRowid);
          // 290 lines + cyclomatic=200 + max_nesting=8 + public boundary -> classified as difficulty='high' (frontier)
          const sHeavy = Number(insSym.run(fHeavy, 'heavy_fn', 0, 289, 'int heavy_fn(int x)').lastInsertRowid);
          wdb.prepare(
            `INSERT INTO symbol_metrics (symbol_id, line_count, param_count, cyclomatic, max_nesting, layer, generation)
             VALUES (?, 290, 1, 200, 8, 'baseline', 0)`,
          ).run(sHeavy);
          wdb.prepare(
            `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
             VALUES (?, ?, ?, 'base_fn', 5, 'direct', 'scip_definition', 'baseline', 0)`,
          ).run(sHeavy, fHeavy, sBase);
          const summary = buildCodebaseSummary(wdb, { branch: s.source.branch });
          const graph = extractSourceGraphSnapshot(wdb, { branch: s.source.branch, rootDir: sourceDir });
          return {
            dbPath,
            fingerprint: 'fp-localized',
            summary,
            graph,
            fileSccs: graph.fileSccs,
            obligations: buildInitialObligations(s, graph),
            moduleDocsDir: join(s.pipeline.stateDir, 'analysis', 'module-docs'),
            mcpUrl: '',
            close: async () => undefined,
          };
        } finally {
          wdb.close();
        }
      },
    };

    const recordedModels: Array<{ role: AgentRole; unitId?: string; attempt: number; model: string; effort?: string }> = [];
    const heavyPrompts: string[] = [];
    let heavyImplCalls = 0;
    let heavyAuditCalls = 0;
    let restoredProgressOnResume = false;

    class RecordingAdapter extends MockAdapter {
      override buildCommand(req: BackendCommandRequest): BackendCommandSpec {
        recordedModels.push({
          role: req.role,
          ...(req.unitId ? { unitId: req.unitId } : {}),
          attempt: req.attempt ?? 1,
          model: req.model.model,
          ...(req.model.effort ? { effort: req.model.effort } : {}),
        });
        return super.buildCommand(req);
      }
    }

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-loc-bnd',
      backend: new RecordingAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: '2-unit DAG',
                outputFiles: [],
                units: [
                  { id: 'base', name: 'Base', targetPath: 'crates/base', sourceFiles: ['src/base.c'], dependsOn: [] },
                  { id: 'heavy', name: 'Heavy', targetPath: 'crates/heavy', sourceFiles: ['src/heavy.c'], dependsOn: ['base'], isPublicBoundary: true },
                ],
                patterns: '# Patterns',
                boundaryContracts: [],
                risks: [],
              },
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId ?? 'base';
            if (uid === 'heavy') {
              heavyPrompts.push(req.prompt);
              heavyImplCalls += 1;
              if (heavyImplCalls === 1) {
                const progress = (await projectRunState(spec.pipeline.stateDir))!;
                restoredProgressOnResume = progress.tasksCompleted === 1 && progress.unitsCertified === 1;
              }
            }
            const outRel = `crates/${uid}/src/${uid}.rs`;
            await writeTargetFile(
              req.cwd,
              outRel,
              `pub fn ${uid}_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(${uid}_fn(1), 2); }\n`
                + (uid === 'heavy' ? `// heavy candidate ${heavyImplCalls}\n` : ''),
            );
            return {
              json: {
                status: 'completed',
                taskId: req.taskId ?? `${uid}-t01`,
                summary: `impl ${uid}`,
                outputFiles: [outRel],
              },
            };
          }
          if (req.role === 'auditor') {
            if (req.unitId === 'heavy' && req.taskId) {
              heavyAuditCalls += 1;
              // On attempt 2, fail audit with 3 findings -> attempt 3 must escalate back to frontier
              if (heavyAuditCalls === 1) {
                return {
                  json: {
                    status: 'completed',
                    summary: '3 audit findings',
                    outputFiles: [],
                    coverage: { checkedFiles: ['crates/heavy/src/heavy.rs'], checkedSymbols: ['heavy_fn'] },
                    findings: [
                      { id: 'f1', severity: 'critical', category: 'parity', message: 'issue 1', repairPaths: ['crates/heavy/src/heavy.rs'] },
                      { id: 'f2', severity: 'major', category: 'parity', message: 'issue 2', repairPaths: ['crates/heavy/src/heavy.rs'] },
                      { id: 'f3', severity: 'major', category: 'parity', message: 'issue 3', repairPaths: ['crates/heavy/src/heavy.rs'] },
                    ],
                  },
                };
              }
            }
            const uid = req.unitId ?? 'base';
            return {
              json: {
                status: 'completed',
                summary: 'audit ok',
                outputFiles: [],
                coverage: { checkedFiles: [`crates/${uid}/src/${uid}.rs`], checkedSymbols: [`${uid}_fn`] },
                findings: [],
              },
            };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (req) => {
          // Fail mock-test ONLY on heavy's attempt 1 -> localized command failure!
          const isMockTest =
            req.command.includes('mock-test') || (req.args ?? []).some((a) => a.includes('mock-test'));
          if (isMockTest && heavyImplCalls === 1) {
            return {
              exitCode: 1,
              stdout: 'test t ... FAILED\n',
              stderr: '',
              durationMs: 1,
              timedOut: false,
            };
          }
          return undefined;
        },
      ),
    });

    await rt.run({ until: 'unit:base' });
    const res = await rt.resume({ until: 'unit:heavy' });
    expect(res.status).toBe('stopped');
    expect(restoredProgressOnResume).toBe(true);

    // Stage 3 model routing for frontier-difficulty `heavy` task:
    // attempt 1 -> frontier-m (high), attempt 2 (localized test failure) -> balanced-m (max), attempt 3 -> frontier-m (max)
    const heavyImplModels = recordedModels.filter((m) => m.role === 'implementer' && m.unitId === 'heavy');
    expect(heavyImplModels.map((m) => [m.attempt, m.model, m.effort])).toEqual([
      [1, 'frontier-m', 'high'],
      [2, 'balanced-m', 'max'],
      [3, 'frontier-m', 'max'],
    ]);
    const [first, localized, broader] = heavyPrompts;
    expect(first).toContain('Unit Spine & Sibling Target Context');
    expect(first).not.toContain('Current Candidate Diff');
    for (const prompt of [localized, broader]) {
      expect(prompt).toContain('Current Candidate Diff');
      expect(prompt).toContain('Retry Diagnostics');
      expect(prompt).toContain('Acceptance Criteria');
      expect(prompt).toContain('Structural Wiring & Public Boundary Contract');
      expect(prompt).toContain('Assigned Source Coverage');
      expect(prompt).toContain('- `src/heavy.c`\n  1-290: unavailable');
      expect(prompt).not.toContain('Unit Spine & Sibling Target Context');
      expect(prompt).not.toContain('Dependency Declarations (optional)');
    }
    expect(localized).toContain('+// heavy candidate 1');
    expect(localized).toContain('test t ... FAILED');
    expect(broader).toContain('+// heavy candidate 2');
    expect(broader).not.toContain('+// heavy candidate 1');
    expect(broader).toContain('issue 3');
  });
});
