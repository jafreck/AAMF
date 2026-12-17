/**
 * Comprehensive tests for Stage 1 UTF-8 prompt budgeting, optional rollback-guarded
 * $0 scheduling refinement, Stage 1 / Stage 2 projection parity, and end-to-end
 * cross-unit cycleBreaks propagation through Stage 3 & resume.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { findStronglyConnectedComponents } from '@jafreck/lore';
import {
  buildInitialObligations,
  estimateUnitDagCriticalPath,
  type SourceGraphSnapshot,
  type SourceIndexResult,
  type SourceIndexService,
} from '../../../src/analysis/index.js';
import {
  DEFAULT_MAX_DYNAMIC_BYTES,
  type AgentBackendAdapter,
  type BackendCommandRequest,
  type BackendCommandSpec,
  type BackendParsedOutput,
} from '../../../src/agents/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type FrozenPlan,
  type MigrationSpec,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../../src/spec/index.js';
import { AamfRuntime, type SchedulingRefinementRecord } from '../../../src/pipeline/index.js';
import { createKeyedFakeWorkspace } from '../../helpers/fake-git-workspace.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'pipeline', 'stage1-refinement');
const createdDirs: string[] = [];
const fakeWs = createKeyedFakeWorkspace();

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

async function writeTargetFile(cwd: string, relPath: string, content: string): Promise<void> {
  const full = join(cwd, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf-8');
}

class MockAdapter implements AgentBackendAdapter {
  readonly name = 'replay' as const;
  buildCommand(req: BackendCommandRequest): BackendCommandSpec {
    return {
      command: 'mock-agent',
      args: [req.role, req.taskId ?? '', req.unitId ?? '', String(req.attempt ?? 1)],
      env: { ...req.extraEnv },
      stdin: req.prompt.combinedPrompt,
    };
  }
  parseOutput(stdout: string, stderr: string, exitCode: number): BackendParsedOutput {
    if (exitCode !== 0) {
      return {
        success: false,
        textContent: stdout,
        usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
        error: stderr || `exit ${exitCode}`,
      };
    }
    return {
      success: true,
      textContent: stdout,
      usage: { inputTokens: 100, cachedTokens: 50, outputTokens: 40 },
    };
  }
}

interface MockReq {
  readonly role: AgentRole;
  readonly cwd: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly attempt: number;
  readonly prompt: string;
  readonly signal?: AbortSignal;
}

function createMockSandbox(
  onAgent: (req: MockReq) => Promise<{ json?: Record<string, unknown>; fail?: string; cancelled?: boolean }>,
): SandboxExecutor {
  return {
    confined: true,
    async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
      if (req.profile === 'online-agent' && req.command === 'mock-agent') {
        const [role, taskId, unitId, attemptStr] = req.args ?? [];
        const res = await onAgent({
          role: role as AgentRole,
          cwd: req.cwd,
          ...(taskId ? { taskId } : {}),
          ...(unitId ? { unitId } : {}),
          attempt: Number(attemptStr ?? '1'),
          prompt: req.stdin ?? '',
          signal: req.signal,
        });
        if (res.cancelled) {
          return { exitCode: 130, stdout: '', stderr: 'cancelled', durationMs: 2, timedOut: false, cancelled: true };
        }
        if (res.fail) {
          return { exitCode: 1, stdout: '', stderr: res.fail, durationMs: 2, timedOut: false };
        }
        return {
          exitCode: 0,
          stdout: `\`\`\`aamf-json\n${JSON.stringify(res.json ?? {})}\n\`\`\``,
          stderr: '',
          durationMs: 2,
          timedOut: false,
        };
      }
      if (req.command.includes('test')) {
        return {
          exitCode: 0,
          stdout: 'test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;\n',
          stderr: '',
          durationMs: 1,
          timedOut: false,
        };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1, timedOut: false };
    },
  };
}

interface SynthFile {
  readonly path: string;
  readonly lines: number;
}

interface SynthEdge {
  readonly from: string;
  readonly to: string;
  readonly count: number;
}

function createInMemorySourceIndex(
  sourceRoot: string,
  fileSpecs: readonly SynthFile[],
  edgeSpecs: readonly SynthEdge[],
): Pick<SourceIndexService, 'index'> {
  return {
    async index(spec: MigrationSpec): Promise<SourceIndexResult> {
      const files = fileSpecs.map((f, idx) => ({
        id: idx + 1,
        path: f.path,
        branch: spec.source.branch,
        language: spec.source.language,
        size_bytes: Math.max(64, f.lines * 30),
        last_hash: `h${idx + 1}`,
        source: '',
        layer: 'baseline',
        generation: 0,
      }));
      const fileIdByPath = new Map(files.map((f) => [f.path, f.id]));

      const symbols: {
        id: number;
        file_id: number;
        file_path: string;
        name: string;
        kind: string;
        start_line: number;
        end_line: number;
        signature: string;
        is_exported: number;
      }[] = [];
      const symbolsByFile = new Map<string, typeof symbols>();
      const primarySymByFile = new Map<string, number>();

      let symId = 1;
      for (const f of fileSpecs) {
        const fid = fileIdByPath.get(f.path)!;
        const list: typeof symbols = [];
        if (f.lines > 0) {
          const s = {
            id: symId++,
            file_id: fid,
            file_path: f.path,
            name: `sym_${f.path.replace(/[^a-zA-Z0-9]/g, '_')}`,
            kind: 'function',
            start_line: 1,
            end_line: f.lines,
            signature: `fn ${f.path}()`,
            is_exported: 1,
          };
          symbols.push(s);
          list.push(s);
          primarySymByFile.set(f.path, s.id);
        }
        symbolsByFile.set(f.path, list);
      }

      const callEdges: {
        ref_id: number;
        caller_id: number;
        caller_name: string;
        caller_kind: string;
        caller_file_id: number;
        caller_file_path: string;
        callee_id: number | null;
        callee_name: string;
        callee_kind: string | null;
        callee_file_id: number | null;
        callee_file_path: string | null;
        call_line: number;
        call_kind: string;
        resolution_method: string;
      }[] = [];

      let refId = 1;
      const adjSets = new Map<string, Set<string>>(files.map((f) => [f.path, new Set()]));
      for (const e of edgeSpecs) {
        const fromId = fileIdByPath.get(e.from);
        const toId = fileIdByPath.get(e.to);
        const callerSym = primarySymByFile.get(e.from);
        const calleeSym = primarySymByFile.get(e.to);
        if (!fromId || !toId || !callerSym || !calleeSym) continue;
        if (e.from !== e.to) adjSets.get(e.from)!.add(e.to);
        for (let k = 0; k < e.count; k++) {
          callEdges.push({
            ref_id: refId++,
            caller_id: callerSym,
            caller_name: `caller_${e.from}`,
            caller_kind: 'function',
            caller_file_id: fromId,
            caller_file_path: e.from,
            callee_id: calleeSym,
            callee_name: `callee_${e.to}`,
            callee_kind: 'function',
            callee_file_id: toId,
            callee_file_path: e.to,
            call_line: 5 + k,
            call_kind: 'direct',
            resolution_method: 'scip_definition',
          });
        }
      }

      const fileCallAdjacency = new Map<string, readonly string[]>(
        [...adjSets.entries()].map(([k, v]) => [k, [...v].sort()]),
      );
      const fileSccs = findStronglyConnectedComponents(
        files.map((f) => f.path),
        fileCallAdjacency,
        { includeSelfLoops: false },
      )
        .map((s) => [...s].sort())
        .sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));

      const graph = {
        branch: spec.source.branch,
        rootDir: sourceRoot,
        files,
        symbols,
        callEdges,
        typeRefs: [],
        relationships: [],
        fileByPath: new Map(files.map((f) => [f.path, f])),
        pathByFileId: new Map(files.map((f) => [f.id, f.path])),
        symbolsByFile,
        symbolById: new Map(symbols.map((s) => [s.id, s])),
        symbolMetricsById: new Map(),
        fileCallAdjacency,
        fileSccs,
      } as unknown as SourceGraphSnapshot;

      const totalLines = fileSpecs.reduce((s, f) => s + f.lines, 0);
      return {
        dbPath: join(spec.pipeline.stateDir, 'kb.db'),
        fingerprint: 'fp-synth',
        summary: {
          totalFiles: files.length,
          totalSymbols: symbols.length,
          totalEdges: callEdges.length,
          totalLines,
        } as SourceIndexResult['summary'],
        graph,
        fileSccs,
        obligations: buildInitialObligations(spec, graph),
        moduleDocsDir: join(spec.pipeline.stateDir, 'analysis', 'module-docs'),
        mcpUrl: '',
        close: async () => undefined,
      };
    },
  };
}

/**
 * Build a 22-file, >24k-line repo with a clear splittable middle-tier bottleneck:
 * - base: 3 files (400 lines each)
 * - big: 16 files (1,400 lines each = 22,400 lines; 4 core + 6 famA + 6 famB)
 *   In the unsplit plan, big is stateful-unit-branch (maxWidth=2 < 3) with 16 tasks (cost=16).
 *   Splitting famA and famB into parallel downstream units reduces CP from 20 to 14 (-30%).
 * - app: 3 files (400 lines each)
 */
function buildSplittableBottleneckFixture() {
  const baseFiles = Array.from({ length: 3 }, (_, i) => `src/base_${i}.c`);
  const coreFiles = Array.from({ length: 4 }, (_, i) => `src/big_core_${i}.c`);
  const famAFiles = Array.from({ length: 6 }, (_, i) => `src/big_fama_${i}.c`);
  const famBFiles = Array.from({ length: 6 }, (_, i) => `src/big_famb_${i}.c`);
  const appFiles = Array.from({ length: 3 }, (_, i) => `src/app_${i}.c`);

  const files: SynthFile[] = [
    ...baseFiles.map((p) => ({ path: p, lines: 1400 })),
    ...coreFiles.map((p) => ({ path: p, lines: 1400 })),
    ...famAFiles.map((p) => ({ path: p, lines: 1400 })),
    ...famBFiles.map((p) => ({ path: p, lines: 1400 })),
    ...appFiles.map((p) => ({ path: p, lines: 1400 })),
  ];

  const edges: SynthEdge[] = [];
  // Chain base
  edges.push({ from: baseFiles[1]!, to: baseFiles[0]!, count: 4 });
  edges.push({ from: baseFiles[2]!, to: baseFiles[1]!, count: 4 });
  // Chain core -> base
  edges.push({ from: coreFiles[0]!, to: baseFiles[2]!, count: 5 });
  for (let i = 1; i < coreFiles.length; i++) {
    edges.push({ from: coreFiles[i]!, to: coreFiles[i - 1]!, count: 6 });
  }
  // Consumer family A: internal chain + outCalls into top of core chain (maxWidth stays 2 => stateful)
  for (let i = 1; i < famAFiles.length; i++) {
    edges.push({ from: famAFiles[i]!, to: famAFiles[i - 1]!, count: 6 });
  }
  for (const f of famAFiles) {
    edges.push({ from: f, to: coreFiles[3]!, count: 5 });
  }
  // Consumer family B: internal chain + outCalls into top of core chain (maxWidth stays 2 => stateful)
  for (let i = 1; i < famBFiles.length; i++) {
    edges.push({ from: famBFiles[i]!, to: famBFiles[i - 1]!, count: 6 });
  }
  for (const f of famBFiles) {
    edges.push({ from: f, to: coreFiles[3]!, count: 5 });
  }
  // App depends on famA & famB
  edges.push({ from: appFiles[0]!, to: famAFiles[5]!, count: 4 });
  edges.push({ from: appFiles[0]!, to: famBFiles[5]!, count: 4 });
  edges.push({ from: appFiles[1]!, to: appFiles[0]!, count: 4 });
  edges.push({ from: appFiles[2]!, to: appFiles[1]!, count: 4 });

  const unsplitArchOutput = {
    status: 'completed',
    summary: 'Initial unsplit architecture',
    outputFiles: [],
    units: [
      { id: 'base', name: 'Base', targetPath: 'crates/base', sourceFiles: baseFiles, dependsOn: [] },
      { id: 'big', name: 'Big', targetPath: 'crates/big', sourceFiles: [...coreFiles, ...famAFiles, ...famBFiles], dependsOn: ['base'] },
      { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: appFiles, dependsOn: ['big'] },
    ],
    patterns: '# Patterns\nClean modules.',
    boundaryContracts: [{ unitId: 'big', contract: 'Big engine API', sharedTypes: ['EngineCtx'] }],
    ownershipSketch: {},
    risks: [],
  };

  const splitArchOutput = {
    status: 'completed',
    summary: 'Refined architecture splitting famA and famB into parallel units',
    outputFiles: [],
    units: [
      { id: 'base', name: 'Base', targetPath: 'crates/base', sourceFiles: baseFiles, dependsOn: [] },
      { id: 'big-core', name: 'Big Core', targetPath: 'crates/big-core', sourceFiles: coreFiles, dependsOn: ['base'] },
      { id: 'big-fama', name: 'Big FamA', targetPath: 'crates/big-fama', sourceFiles: famAFiles, dependsOn: ['big-core'] },
      { id: 'big-famb', name: 'Big FamB', targetPath: 'crates/big-famb', sourceFiles: famBFiles, dependsOn: ['big-core'] },
      { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: appFiles, dependsOn: ['big-fama', 'big-famb'] },
    ],
    patterns: '# Patterns\nClean modules.',
    boundaryContracts: [{ unitId: 'big-core', contract: 'Shared core API', sharedTypes: ['CoreCtx'] }],
    ownershipSketch: {},
    risks: [],
  };

  return { files, edges, baseFiles, coreFiles, famAFiles, famBFiles, appFiles, unsplitArchOutput, splitArchOutput };
}

afterAll(async () => {
  fakeWs.clear();
  while (createdDirs.length > 0) {
    await rm(createdDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe.concurrent('Stage 1 scheduling refinement, UTF-8 prompt budgeting, and cycleBreaks propagation', () => {
  it('skips scheduling refinement with zero extra architect calls for small repos, concurrency=1, giant single-file dominance, unsplittable monoliths, and missing line metrics', async () => {
    // (a) Small repo (4 files)
    {
      const root = await makeTempDir('ineligible-small');
      const spec = parseMigrationSpec({
        projectName: 'small-repo',
        source: { path: join(root, 'src'), language: 'c' },
        target: { outputPath: join(root, 'out'), language: 'rust' },
        agents: { runtime: 'replay', concurrency: 4 },
        pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
      });
      await mkdir(spec.source.path, { recursive: true });
      let archCalls = 0;
      const runtime = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        backend: new MockAdapter(),
        enableTargetIndex: false,
        sourceIndexService: createInMemorySourceIndex(
          spec.source.path,
          [
            { path: 'a.c', lines: 6000 },
            { path: 'b.c', lines: 6000 },
            { path: 'c.c', lines: 6000 },
            { path: 'd.c', lines: 6000 },
          ],
          [],
        ),
        sandbox: createMockSandbox(async () => {
          archCalls += 1;
          return {
            json: {
              status: 'completed',
              summary: 'small arch',
              outputFiles: [],
              units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['a.c', 'b.c', 'c.c', 'd.c'], dependsOn: [] }],
              patterns: '# P',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }),
      });
      const res = await runtime.run({ until: 'plan' });
      expect(archCalls).toBe(1);
      expect(res.stage1?.schedulingRefinement?.decision).toBe('skipped');
      expect(res.stage1?.schedulingRefinement?.reason).toContain('fewer-than-20');
    }

    // (b) concurrency === 1 on an otherwise splittable repo
    {
      const fx = buildSplittableBottleneckFixture();
      const root = await makeTempDir('ineligible-c1');
      const spec = parseMigrationSpec({
        projectName: 'conc-one',
        source: { path: join(root, 'src'), language: 'c' },
        target: { outputPath: join(root, 'out'), language: 'rust' },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
      });
      await mkdir(spec.source.path, { recursive: true });
      let archCalls = 0;
      const runtime = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        backend: new MockAdapter(),
        enableTargetIndex: false,
        sourceIndexService: createInMemorySourceIndex(spec.source.path, fx.files, fx.edges),
        sandbox: createMockSandbox(async () => {
          archCalls += 1;
          return { json: fx.unsplitArchOutput };
        }),
      });
      const res = await runtime.run({ until: 'plan' });
      expect(archCalls).toBe(1);
      expect(res.stage1?.schedulingRefinement?.decision).toBe('skipped');
      expect(res.stage1?.schedulingRefinement?.reason).toBe('concurrency-lte-1');
    }

    // (c) Giant single-file dominance (<20% lines outside largest file)
    {
      const fx = buildSplittableBottleneckFixture();
      const dominatedFiles = fx.files.map((f) =>
        f.path === fx.coreFiles[0]
          ? { ...f, lines: 100_000 }
          : fx.coreFiles.includes(f.path) || fx.famAFiles.includes(f.path) || fx.famBFiles.includes(f.path)
            ? { ...f, lines: 500 }
            : f,
      );
      const root = await makeTempDir('ineligible-giant-file');
      const spec = parseMigrationSpec({
        projectName: 'giant-file',
        source: { path: join(root, 'src'), language: 'c' },
        target: { outputPath: join(root, 'out'), language: 'rust' },
        agents: { runtime: 'replay', concurrency: 4 },
        pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
      });
      await mkdir(spec.source.path, { recursive: true });
      let archCalls = 0;
      const runtime = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        backend: new MockAdapter(),
        enableTargetIndex: false,
        sourceIndexService: createInMemorySourceIndex(spec.source.path, dominatedFiles, fx.edges),
        sandbox: createMockSandbox(async () => {
          archCalls += 1;
          return { json: fx.unsplitArchOutput };
        }),
      });
      const res = await runtime.run({ until: 'plan' });
      expect(archCalls).toBe(1);
      expect(res.stage1?.schedulingRefinement?.decision).toBe('skipped');
      expect(res.stage1?.schedulingRefinement?.reason).toBe('no-eligible-bottleneck-unit');
    }

    // (d) Genuinely unsplittable monolith (all big files form a symmetric dense clique)
    {
      const fx = buildSplittableBottleneckFixture();
      const bigAll = [...fx.coreFiles, ...fx.famAFiles, ...fx.famBFiles];
      const denseEdges: SynthEdge[] = [];
      for (let i = 0; i < bigAll.length; i++) {
        for (let j = 0; j < bigAll.length; j++) {
          if (i !== j) denseEdges.push({ from: bigAll[i]!, to: bigAll[j]!, count: 4 });
        }
      }
      const root = await makeTempDir('ineligible-monolith');
      const spec = parseMigrationSpec({
        projectName: 'dense-monolith',
        source: { path: join(root, 'src'), language: 'c' },
        target: { outputPath: join(root, 'out'), language: 'rust' },
        agents: { runtime: 'replay', concurrency: 4 },
        pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
      });
      await mkdir(spec.source.path, { recursive: true });
      let archCalls = 0;
      const runtime = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        backend: new MockAdapter(),
        enableTargetIndex: false,
        sourceIndexService: createInMemorySourceIndex(spec.source.path, fx.files, denseEdges),
        sandbox: createMockSandbox(async () => {
          archCalls += 1;
          return { json: fx.unsplitArchOutput };
        }),
      });
      const res = await runtime.run({ until: 'plan' });
      expect(archCalls).toBe(1);
      expect(res.stage1?.schedulingRefinement?.decision).toBe('skipped');
      expect(res.stage1?.schedulingRefinement?.reason).toBe('no-eligible-bottleneck-unit');
    }

    // (e) Missing line metrics (<90% usable line proxies)
    {
      const fx = buildSplittableBottleneckFixture();
      // Zero out 3 of 22 files => 19/22 = 86.4% < 90%
      const missingLineFiles = fx.files.map((f, idx) => (idx < 3 ? { ...f, lines: 0 } : f));
      const root = await makeTempDir('ineligible-missing-lines');
      const spec = parseMigrationSpec({
        projectName: 'missing-lines',
        source: { path: join(root, 'src'), language: 'c' },
        target: { outputPath: join(root, 'out'), language: 'rust' },
        agents: { runtime: 'replay', concurrency: 4 },
        pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
      });
      await mkdir(spec.source.path, { recursive: true });
      let archCalls = 0;
      const runtime = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        backend: new MockAdapter(),
        enableTargetIndex: false,
        sourceIndexService: createInMemorySourceIndex(spec.source.path, missingLineFiles, fx.edges),
        sandbox: createMockSandbox(async () => {
          archCalls += 1;
          return { json: fx.unsplitArchOutput };
        }),
      });
      const res = await runtime.run({ until: 'plan' });
      expect(archCalls).toBe(1);
      expect(res.stage1?.schedulingRefinement?.decision).toBe('skipped');
      expect(res.stage1?.schedulingRefinement?.reason).toContain('line-proxy-coverage');
    }
  });

  it('accepts a valid >=10% critical-path improvement, verifies Stage 1 / Stage 2 projection parity, and persists scheduling-refinement.json', async () => {
    const fx = buildSplittableBottleneckFixture();
    const root = await makeTempDir('refine-accept');
    const spec = parseMigrationSpec({
      projectName: 'refine-accept',
      source: { path: join(root, 'src'), language: 'c' },
      target: { outputPath: join(root, 'out'), language: 'rust' },
      agents: { runtime: 'replay', concurrency: 4 },
      pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
    });
    await mkdir(spec.source.path, { recursive: true });

    const architectPrompts: string[] = [];
    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      backend: new MockAdapter(),
      enableTargetIndex: false,
      sourceIndexService: createInMemorySourceIndex(spec.source.path, fx.files, fx.edges),
      sandbox: createMockSandbox(async (req) => {
        architectPrompts.push(req.prompt);
        return { json: architectPrompts.length === 1 ? fx.unsplitArchOutput : fx.splitArchOutput };
      }),
    });

    const res = await runtime.run({ until: 'skeleton' });
    expect(architectPrompts).toHaveLength(2);
    expect(architectPrompts[1]).toContain('Optional $0 scheduling refinement');
    expect(architectPrompts[1]).toContain('Candidate Consumer Clusters Inside `big`');

    const record = JSON.parse(
      await readFile(join(spec.pipeline.stateDir, 'plan', 'scheduling-refinement.json'), 'utf-8'),
    ) as SchedulingRefinementRecord;
    expect(record.decision).toBe('accepted');
    expect(record.flaggedUnitId).toBe('big');
    expect(record.refinedEstimate).toBeDefined();
    expect(record.refinedEstimate!.totalEstimatedCost).toBeLessThanOrEqual(
      record.originalEstimate.totalEstimatedCost * 0.9,
    );
    expect(res.stage1?.unitCount).toBe(5);

    // Stage 1 dry-run projection parity with Stage 2 frozen-plan.json!
    const stage2Plan = res.stage2!.plan;
    const stage2Cp = estimateUnitDagCriticalPath(
      stage2Plan,
      spec.agents.concurrency,
      spec.pipeline.wideUnit,
    );
    expect(stage2Plan.units.length).toBe(record.refinedEstimate!.unitCount);
    expect(stage2Plan.tasks.length).toBe(record.refinedEstimate!.taskCount);
    expect(stage2Cp.totalEstimatedCost).toBe(record.refinedEstimate!.totalEstimatedCost);
  });

  it('cleanly rolls back on invalid refined proposal, failed launch, <10% improvement, or excessive unit growth, and propagates cancellation', async () => {
    const fx = buildSplittableBottleneckFixture();

    const cases: {
      readonly label: string;
      readonly secondResponse: () => { json?: Record<string, unknown>; fail?: string };
      readonly expectedReasonPart: string;
    }[] = [
      {
        label: 'invalid-proposal',
        secondResponse: () => ({
          json: {
            ...fx.splitArchOutput,
            // Missing appFiles => invalid proposal
            units: fx.splitArchOutput.units.filter((u) => u.id !== 'app'),
          },
        }),
        expectedReasonPart: 'invalid-refined-proposal',
      },
      {
        label: 'failed-launch',
        secondResponse: () => ({ fail: 'transient provider error' }),
        expectedReasonPart: 'launch-failed',
      },
      {
        label: 'unchanged',
        secondResponse: () => ({ json: fx.unsplitArchOutput }),
        expectedReasonPart: 'insufficient-cp-improvement',
      },
      {
        label: 'excessive-unit-growth',
        secondResponse: () => ({
          json: {
            status: 'completed',
            summary: 'Over-fragmented into +5 parallel units',
            outputFiles: [],
            units: [
              { id: 'base', name: 'Base', targetPath: 'crates/base', sourceFiles: fx.baseFiles, dependsOn: [] },
              { id: 'big-core', name: 'Core', targetPath: 'crates/big-core', sourceFiles: fx.coreFiles, dependsOn: ['base'] },
              { id: 'fa1', name: 'FA1', targetPath: 'crates/fa1', sourceFiles: fx.famAFiles.slice(0, 2), dependsOn: ['big-core'] },
              { id: 'fa2', name: 'FA2', targetPath: 'crates/fa2', sourceFiles: fx.famAFiles.slice(2, 4), dependsOn: ['big-core'] },
              { id: 'fa3', name: 'FA3', targetPath: 'crates/fa3', sourceFiles: fx.famAFiles.slice(4, 6), dependsOn: ['big-core'] },
              { id: 'fb1', name: 'FB1', targetPath: 'crates/fb1', sourceFiles: fx.famBFiles.slice(0, 3), dependsOn: ['big-core'] },
              { id: 'fb2', name: 'FB2', targetPath: 'crates/fb2', sourceFiles: fx.famBFiles.slice(3, 6), dependsOn: ['big-core'] },
              { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: fx.appFiles, dependsOn: ['fa1', 'fa2', 'fa3', 'fb1', 'fb2'] },
            ],
            patterns: '# P',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          },
        }),
        expectedReasonPart: 'excessive-unit-growth',
      },
    ];

    for (const tc of cases) {
      const root = await makeTempDir(`rollback-${tc.label}`);
      const spec = parseMigrationSpec({
        projectName: `rb-${tc.label.replace(/[^a-z0-9]/g, '-')}`,
        source: { path: join(root, 'src'), language: 'c' },
        target: { outputPath: join(root, 'out'), language: 'rust' },
        agents: { runtime: 'replay', concurrency: 4 },
        pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
      });
      await mkdir(spec.source.path, { recursive: true });
      let callCount = 0;
      const runtime = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        backend: new MockAdapter(),
        enableTargetIndex: false,
        maxTransportRetries: 0,
        sourceIndexService: createInMemorySourceIndex(spec.source.path, fx.files, fx.edges),
        sandbox: createMockSandbox(async () => {
          callCount += 1;
          return callCount === 1 ? { json: fx.unsplitArchOutput } : tc.secondResponse();
        }),
      });

      const res = await runtime.run({ until: 'plan' });
      expect(callCount).toBe(2);
      expect(res.stage1?.unitCount).toBe(3); // Rolled back cleanly to original valid proposal!
      expect(res.stage1?.schedulingRefinement?.decision).toBe('rolled-back');
      expect(res.stage1?.schedulingRefinement?.reason).toContain(tc.expectedReasonPart);
    }

    // Cancellation during refinement MUST propagate (never silently roll back)
    {
      const root = await makeTempDir('refine-cancel');
      const spec = parseMigrationSpec({
        projectName: 'refine-cancel',
        source: { path: join(root, 'src'), language: 'c' },
        target: { outputPath: join(root, 'out'), language: 'rust' },
        agents: { runtime: 'replay', concurrency: 4 },
        pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
      });
      await mkdir(spec.source.path, { recursive: true });
      const ac = new AbortController();
      let callCount = 0;
      const runtime = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        backend: new MockAdapter(),
        enableTargetIndex: false,
        maxTransportRetries: 0,
        sourceIndexService: createInMemorySourceIndex(spec.source.path, fx.files, fx.edges),
        sandbox: createMockSandbox(async () => {
          callCount += 1;
          if (callCount === 1) return { json: fx.unsplitArchOutput };
          ac.abort();
          return { cancelled: true };
        }),
      });
      await expect(runtime.run({ until: 'plan', signal: ac.signal })).rejects.toThrow(/cancelled|abort/i);
      expect(callCount).toBe(2);
    }
  });

  it('keeps both correctness repair and scheduling refinement diagnostics 100% visible under UTF-8 budgeting on a 1,000+-file repository', async () => {
    const fx = buildSplittableBottleneckFixture();
    // Add 1,040 independent small files split across 2 parallel wide-unit leaf units (520 each, 20 lines each)
    // so raw file inventory exceeds 96 KiB while base -> big -> app remains the unique critical path (cost 22).
    const extraFiles1: SynthFile[] = Array.from({ length: 520 }, (_, i) => ({
      path: `src/extra1/module_${String(i).padStart(4, '0')}.c`,
      lines: 20,
    }));
    const extraFiles2: SynthFile[] = Array.from({ length: 520 }, (_, i) => ({
      path: `src/extra2/module_${String(i).padStart(4, '0')}.c`,
      lines: 20,
    }));
    const allFiles = [...fx.files, ...extraFiles1, ...extraFiles2];
    const extraPaths1 = extraFiles1.map((f) => f.path);
    const extraPaths2 = extraFiles2.map((f) => f.path);

    const root = await makeTempDir('large-budget-1062');
    const spec = parseMigrationSpec({
      projectName: 'large-budget',
      source: { path: join(root, 'src'), language: 'c' },
      target: { outputPath: join(root, 'out'), language: 'rust' },
      agents: { runtime: 'replay', concurrency: 16 },
      pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
    });
    await mkdir(spec.source.path, { recursive: true });

    const validUnsplit = {
      ...fx.unsplitArchOutput,
      units: [
        { id: 'base', name: 'Base', targetPath: 'crates/base', sourceFiles: fx.baseFiles, dependsOn: [] },
        { id: 'big', name: 'Big', targetPath: 'crates/big', sourceFiles: [...fx.coreFiles, ...fx.famAFiles, ...fx.famBFiles], dependsOn: ['base'] },
        { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: fx.appFiles, dependsOn: ['big'] },
        { id: 'extra-a', name: 'Extra A', targetPath: 'crates/extra-a', sourceFiles: extraPaths1, dependsOn: [] },
        { id: 'extra-b', name: 'Extra B', targetPath: 'crates/extra-b', sourceFiles: extraPaths2, dependsOn: [] },
      ],
    };
    const validSplit = {
      ...fx.splitArchOutput,
      units: [
        { id: 'base', name: 'Base', targetPath: 'crates/base', sourceFiles: fx.baseFiles, dependsOn: [] },
        { id: 'big-core', name: 'Big Core', targetPath: 'crates/big-core', sourceFiles: fx.coreFiles, dependsOn: ['base'] },
        { id: 'big-fama', name: 'Big FamA', targetPath: 'crates/big-fama', sourceFiles: fx.famAFiles, dependsOn: ['big-core'] },
        { id: 'big-famb', name: 'Big FamB', targetPath: 'crates/big-famb', sourceFiles: fx.famBFiles, dependsOn: ['big-core'] },
        { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: fx.appFiles, dependsOn: ['big-fama', 'big-famb'] },
        { id: 'extra-a', name: 'Extra A', targetPath: 'crates/extra-a', sourceFiles: extraPaths1, dependsOn: [] },
        { id: 'extra-b', name: 'Extra B', targetPath: 'crates/extra-b', sourceFiles: extraPaths2, dependsOn: [] },
      ],
    };

    const capturedPrompts: string[] = [];
    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      backend: new MockAdapter(),
      enableTargetIndex: false,
      sourceIndexService: createInMemorySourceIndex(spec.source.path, allFiles, fx.edges),
      sandbox: createMockSandbox(async (req) => {
        capturedPrompts.push(req.prompt);
        if (capturedPrompts.length === 1) {
          // Intentionally omit app files to trigger correctness repair diagnostic
          return {
            json: {
              ...validUnsplit,
              units: validUnsplit.units.filter((u) => u.id !== 'app'),
            },
          };
        }
        if (capturedPrompts.length === 2) return { json: validUnsplit };
        return { json: validSplit };
      }),
    });

    const res = await runtime.run({ until: 'plan' });
    expect(capturedPrompts).toHaveLength(3);
    expect(res.stage1?.repairRounds).toBe(1);
    expect(res.stage1?.schedulingRefinement?.decision).toBe('accepted');

    // Attempt 1: file inventory was budgeted cleanly with explicit omitted marker
    expect(capturedPrompts[0]).toContain('omitted; full inventory available in moduleDocsDir');
    // Attempt 2 (correctness repair): repair diagnostics 100% intact and NOT truncated
    expect(capturedPrompts[1]).toContain('Retry Diagnostics (Attempt 1)');
    expect(capturedPrompts[1]).toContain('uncovered-source-file');
    expect(capturedPrompts[1]).toContain('omitted; full inventory available in moduleDocsDir');
    expect(capturedPrompts[1]).not.toContain('truncated to stay within Layer 3 dynamic budget');
    // Attempt 3 (scheduling refinement): scheduling diagnostics 100% intact and NOT truncated
    expect(capturedPrompts[2]).toContain('Optional $0 scheduling refinement');
    expect(capturedPrompts[2]).toContain('Candidate Consumer Clusters Inside `big`');
    expect(capturedPrompts[2]).toContain('omitted; full inventory available in moduleDocsDir');
    expect(capturedPrompts[2]).not.toContain('truncated to stay within Layer 3 dynamic budget');
    // Dynamic suffix budget respected on every attempt
    for (const p of capturedPrompts) {
      const dynamicPart = p.split('\n\n---\n\n').at(-1) ?? '';
      expect(Buffer.byteLength(dynamicPart, 'utf-8')).toBeLessThanOrEqual(DEFAULT_MAX_DYNAMIC_BYTES);
    }
  });

  it('propagates cross-unit cycleBreaks into charter.md (even with custom charter), FrozenPlan, and both involved units Stage 3 prompts across initial run and resume', async () => {
    const root = await makeTempDir('cycle-breaks-e2e');
    const sourceDir = join(root, 'src');
    const targetDir = join(root, 'out');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int a_fn(void) { return 1; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int b_fn(void) { return 2; }\n');

    const spec = parseMigrationSpec({
      projectName: 'cycle-breaks-prop',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const cycleBreakContract = 'SEAM_CONTRACT_ALPHA_BETA_CALLBACK_TRAIT';
    const boundaryContractText = 'ALPHA_PUBLIC_TRAIT_SURFACE';

    // Mutual call cycle between src/a.c and src/b.c
    const srcIdx = createInMemorySourceIndex(
      sourceDir,
      [
        { path: 'src/a.c', lines: 30 },
        { path: 'src/b.c', lines: 30 },
      ],
      [
        { from: 'src/a.c', to: 'src/b.c', count: 2 },
        { from: 'src/b.c', to: 'src/a.c', count: 2 },
      ],
    );

    const promptsByUnit = new Map<string, string[]>();
    const makeSandbox = () =>
      createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'Two units breaking mutual SCC with explicit cycleBreak',
              outputFiles: [],
              units: [
                { id: 'alpha', name: 'Alpha', targetPath: 'crates/alpha', sourceFiles: ['src/a.c'], dependsOn: [] },
                { id: 'beta', name: 'Beta', targetPath: 'crates/beta', sourceFiles: ['src/b.c'], dependsOn: ['alpha'], externalContract: 'BETA_EXPLICIT_PUBLIC_ABI' },
              ],
              patterns: '# Patterns\nClean traits.',
              // Custom charter omitting the cycleBreak & boundaryContract text to verify Stage 1 preserves them!
              charter: '# Custom Architect Charter\nFollow strict error handling.',
              boundaryContracts: [
                { unitId: 'alpha', contract: boundaryContractText, sharedTypes: ['AlphaHandle'] },
                { unitId: 'alpha', contract: 'SECOND_ALPHA_CONTRACT' },
              ],
              cycleBreaks: [
                { fromUnit: 'alpha', toUnit: 'beta', contract: cycleBreakContract, units: ['alpha', 'beta'] },
              ],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.unitId) {
          const list = promptsByUnit.get(req.unitId) ?? [];
          list.push(req.prompt);
          promptsByUnit.set(req.unitId, list);
        }
        if (req.role === 'implementer') {
          const targetFile =
            req.unitId === 'alpha' ? 'crates/alpha/src/a.rs' : 'crates/beta/src/b.rs';
          await writeTargetFile(req.cwd, targetFile, 'pub fn ok() -> i32 { 1 }\n');
          return {
            json: {
              status: 'completed',
              summary: `Implemented ${req.taskId}`,
              taskId: req.taskId ?? 't',
              implementedFiles: [targetFile],
              testFiles: [],
              dischargedPlaceholders: [],
              outputFiles: [targetFile],
            },
          };
        }
        if (req.role === 'auditor') {
          return {
            json: {
              status: 'completed',
              summary: 'Audited ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: [`crates/${req.unitId}/src/lib.rs`], checkedSymbols: ['ok'] },
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      });

    // Run through Stage 2 + unit:alpha first, then RESUME to run unit:beta via hydratePersistedState!
    const runtime1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      backend: new MockAdapter(),
      enableTargetIndex: false,
      sourceIndexService: srcIdx,
      sandbox: makeSandbox(),
    });
    const run1 = await runtime1.run({ until: 'unit:alpha' });

    // 1. Custom charter preserved explicit cycleBreak & boundaryContract
    const charterDisk = await readFile(join(stateDir, 'plan', 'charter.md'), 'utf-8');
    expect(charterDisk).toContain('Custom Architect Charter');
    expect(charterDisk).toContain(cycleBreakContract);
    expect(charterDisk).toContain('[units: alpha, beta]');
    expect(charterDisk).toContain(boundaryContractText);
    expect(charterDisk).toContain('SECOND_ALPHA_CONTRACT');

    // 2. FrozenPlan persisted cycleBreaks and boundaryContracts
    const frozenPlan = JSON.parse(
      await readFile(join(stateDir, 'plan', 'frozen-plan.json'), 'utf-8'),
    ) as FrozenPlan;
    expect(frozenPlan.cycleBreaks).toEqual([
      { fromUnit: 'alpha', toUnit: 'beta', contract: cycleBreakContract, units: ['alpha', 'beta'] },
    ]);
    expect(frozenPlan.boundaryContracts?.some((bc) => bc.contract === boundaryContractText)).toBe(true);
    expect(frozenPlan.boundaryContracts?.some((bc) => bc.contract === 'SECOND_ALPHA_CONTRACT')).toBe(true);
    expect(frozenPlan.boundaryContracts?.some((bc) => bc.unitId === 'beta' && bc.contract === 'BETA_EXPLICIT_PUBLIC_ABI')).toBe(true);
    expect(frozenPlan.units.find(u => u.id === 'alpha')?.externalContract).toBeUndefined();
    expect(frozenPlan.units.find(u => u.id === 'beta')?.externalContract).toBe('BETA_EXPLICIT_PUBLIC_ABI');
    expect(run1.stage3?.certifiedUnits.map((c) => c.unitId)).toEqual(['alpha']);

    // 3. Initial run unit `alpha` prompt received the cycleBreak in Layer 2!
    const alphaPrompts = promptsByUnit.get('alpha') ?? [];
    expect(alphaPrompts.length).toBeGreaterThan(0);
    for (const p of alphaPrompts) {
      expect(p).toContain('Cross-Unit Seam & Cycle-Break Contracts');
      expect(p).toContain(cycleBreakContract);
    }

    // 4. Fresh runtime instance resumes -> hydrates state from disk -> executes & certifies `beta`
    const runtime2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      backend: new MockAdapter(),
      enableTargetIndex: false,
      sourceIndexService: srcIdx,
      sandbox: makeSandbox(),
    });
    const resumed = await runtime2.resume({ until: 'verified' });
    expect(resumed.stage3?.certifiedUnits.map((c) => c.unitId)).toContain('beta');

    // 5. Resumed unit `beta` prompt ALSO received the cycleBreak in Layer 2!
    const betaPrompts = promptsByUnit.get('beta') ?? [];
    expect(betaPrompts.length).toBeGreaterThan(0);
    for (const p of betaPrompts) {
      expect(p).toContain('Cross-Unit Seam & Cycle-Break Contracts');
      expect(p).toContain(cycleBreakContract);
      expect(p).toContain(boundaryContractText);
    }
  });
});
