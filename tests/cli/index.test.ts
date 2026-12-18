import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  VALID_INSPECT_VIEWS,
  createCli,
  formatInspectResult,
  formatPreflightReport,
  formatRunResult,
  isMainModule,
  parsePort,
  waitForProcessSignal,
  type CliRuntimeHandle,
  type CliVisualizerHandle,
  type InspectResultByView,
} from '../../src/index.js';
import type {
  AdoptResult,
  InspectView,
  OverviewInspectResult,
  PreflightReport,
  RetryResult,
  RuntimeRunResult,
} from '../../src/pipeline/index.js';
import { parseExportSource } from '../../src/pipeline/index.js';
import * as visualizer from '../../src/observability/visualizer-server.js';
import { asRunId, asUnitId, parseMigrationSpec, type MigrationSpec } from '../../src/spec/index.js';
import type { CostSummary } from '../../src/workspace/index.js';

function makeSpec(): MigrationSpec {
  return parseMigrationSpec({
    projectName: 'cli-demo',
    source: { path: './src', language: 'c' },
    target: { outputPath: './out', language: 'rust' },
  });
}

function makeHarness(overrides: {
  runtime?: Partial<CliRuntimeHandle>;
  loadSpec?: (configPath: string) => Promise<MigrationSpec>;
  runPreflight?: (spec: MigrationSpec, options?: { skipIndex?: boolean }) => Promise<PreflightReport>;
  visualizer?: Partial<CliVisualizerHandle>;
  openBrowser?: (url: string) => boolean;
  waitForShutdown?: () => Promise<void>;
} = {}) {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const exitCodes: number[] = [];

  const runtime: CliRuntimeHandle = {
    run: vi.fn<CliRuntimeHandle['run']>().mockResolvedValue({
      runId: 'cli-demo-1',
      generation: 0,
      status: 'completed',
    }),
    resume: vi.fn<CliRuntimeHandle['resume']>().mockResolvedValue({
      runId: 'cli-demo-1',
      generation: 1,
      status: 'completed',
    }),
    retry: vi.fn<CliRuntimeHandle['retry']>().mockResolvedValue({
      status: 'completed',
      targetId: 'task-1',
      generation: 2,
      commitOid: 'a'.repeat(40),
      treeOid: 'b'.repeat(40),
      invalidatedTaskIds: ['task-1'],
      preservedTaskIds: ['task-0'],
    }),
    adopt: vi.fn<CliRuntimeHandle['adopt']>().mockResolvedValue({
      safePoint: {
        name: 'adopted-1',
        kind: 'adopted',
        generation: 1,
        commitOid: 'c'.repeat(40),
        treeOid: 'd'.repeat(40),
        unitCerts: [],
        createdAt: '2026-12-08T00:00:00.000Z',
      },
      commitOid: 'c'.repeat(40),
      treeOid: 'd'.repeat(40),
      authoredDelta: { added: ['src/new.rs'], modified: ['src/lib.rs'], deleted: [] },
      gateResults: [],
    }),
    export: vi.fn<CliRuntimeHandle['export']>().mockResolvedValue({
      source: 'head',
      ref: 'refs/heads/migrated',
      commitOid: 'e'.repeat(40),
      changed: true,
    }),
    inspect: vi.fn<CliRuntimeHandle['inspect']>().mockResolvedValue({
      meta: {
        runId: asRunId('cli-demo-1'),
        planHash: 'p'.repeat(64),
        activeCommit: 'e'.repeat(40),
        status: 'completed',
        generation: 0,
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:01:00.000Z',
      },
      integrationTip: 'e'.repeat(40),
      safePointsCount: 3,
      unitsCount: 2,
      certifiedUnitsCount: 2,
      provisionalUnitsCount: 0,
      blockedUnitsCount: 0,
      unitEvidenceClasses: { core: 'unit-tests-only' },
      tasksCount: 4,
      integratedTasksCount: 4,
      obligationsOpen: 0,
      obligationsUnverified: 0,
      costUsd: 1.25,
    } satisfies OverviewInspectResult),
    ...overrides.runtime,
  };

  const loadSpec = overrides.loadSpec ?? vi.fn(async () => makeSpec());
  const runPreflight =
    overrides.runPreflight
    ?? vi.fn(async (): Promise<PreflightReport> => ({
      ok: true,
      summary: 'Preflight passed (6 checks)',
      checks: [
        { name: 'source-path', ok: true, severity: 'info', message: 'Source exists' },
        { name: 'sandbox-confinement', ok: true, severity: 'warning', message: 'Disabled' },
      ],
    }));

  const createRuntime = vi.fn(() => runtime);
  const visualizer: CliVisualizerHandle = {
    start: vi.fn<CliVisualizerHandle['start']>().mockResolvedValue({
      host: '127.0.0.1',
      port: 4173,
      url: 'http://127.0.0.1:4173',
    }),
    close: vi.fn<CliVisualizerHandle['close']>().mockResolvedValue(undefined),
    ...overrides.visualizer,
  };
  const createVisualizer = vi.fn(() => visualizer);
  const openBrowser = overrides.openBrowser ?? vi.fn(() => true);
  const waitForShutdown = overrides.waitForShutdown ?? vi.fn(async () => undefined);

  const cli = createCli({
    loadSpec,
    runPreflight,
    createRuntime,
    createVisualizer,
    openBrowser,
    waitForShutdown,
    stdout: (line) => stdoutLines.push(line),
    stderr: (line) => stderrLines.push(line),
    exit: (code) => exitCodes.push(code),
  });
  cli.exitOverride();
  cli.configureOutput({
    writeOut: (str) => stdoutLines.push(str),
    writeErr: (str) => stderrLines.push(str),
  });
  for (const sub of cli.commands) {
    sub.exitOverride();
    sub.configureOutput({
      writeOut: (str) => stdoutLines.push(str),
      writeErr: (str) => stderrLines.push(str),
    });
  }

  return {
    cli,
    runtime,
    visualizer,
    loadSpec,
    runPreflight,
    createRuntime,
    createVisualizer,
    openBrowser,
    waitForShutdown,
    stdoutLines,
    stderrLines,
    exitCodes,
  };
}

describe('AAMF v2 CLI (src/index.ts)', () => {
  it('lists all 8 commands in help output', () => {
    const { cli } = makeHarness();
    const help = cli.helpInformation();
    for (const cmd of ['preflight', 'run', 'resume', 'retry', 'adopt', 'export', 'inspect', 'visualize']) {
      expect(help).toContain(cmd);
    }
  });

  it('dispatches preflight with --skip-index, --json, and non-zero exit on failure', async () => {
    const okHarness = makeHarness();
    await okHarness.cli.parseAsync(['preflight', '-c', 'migration.config.json', '--skip-index'], {
      from: 'user',
    });
    expect(okHarness.runPreflight).toHaveBeenCalledWith(expect.anything(), { skipIndex: true });
    expect(okHarness.stdoutLines.join('\n')).toContain('PASS: Preflight passed');
    expect(okHarness.stdoutLines.join('\n')).toContain('WARN');
    expect(okHarness.exitCodes).toEqual([]);

    const jsonHarness = makeHarness({
      runPreflight: vi.fn(async (): Promise<PreflightReport> => ({
        ok: false,
        summary: 'Preflight failed (1/2 failed): source-path',
        checks: [
          { name: 'source-path', ok: false, severity: 'error', message: 'Missing source dir' },
        ],
      })),
    });
    await jsonHarness.cli.parseAsync(['preflight', '-c', 'cfg.json', '--json'], { from: 'user' });
    const parsed = JSON.parse(jsonHarness.stdoutLines[0]!) as PreflightReport;
    expect(parsed.ok).toBe(false);
    expect(jsonHarness.exitCodes).toEqual([1]);

    // Human-readable failure formatting
    const formattedFail = formatPreflightReport(parsed);
    expect(formattedFail).toContain('FAIL');
    expect(formattedFail).toContain('source-path');
  });

  it('dispatches run with --until, --dry-run, and --log-level', async () => {
    const runResult: RuntimeRunResult = {
      runId: 'demo-1',
      generation: 0,
      status: 'completed',
      stage3: { integratedTasks: ['t1', 't2'], certifiedUnits: [], safeCuts: [] },
      stage4: {
        oracleCommit: 'a'.repeat(40),
        oracleTree: 'b'.repeat(40),
        operatorOraclePassed: false,
      },
      stage5: {
        verifiedCommit: 'a'.repeat(40),
        verifiedTree: 'b'.repeat(40),
        finalCommit: 'c'.repeat(40),
        finalTree: 'd'.repeat(40),
        assuranceLevel: 'built-and-audited',
        assuranceReasons: [],
        report: {} as never,
        reportJsonPath: '.aamf/reports/report.json',
        reportMarkdownPath: '.aamf/reports/report.md',
        stoppedAtVerified: false,
      },
    };
    const h = makeHarness({
      runtime: { run: vi.fn(async () => runResult) },
    });

    await h.cli.parseAsync(
      ['run', '-c', 'migration.config.json', '--until', 'unit:core', '--log-level', 'debug'],
      { from: 'user' },
    );
    expect(h.runtime.run).toHaveBeenCalledWith({ until: 'unit:core', dryRun: false });
    expect(h.stdoutLines.join('\n')).toContain('Tasks integrated: 2');
    expect(h.stdoutLines.join('\n')).toContain('Assurance level: built-and-audited');
    expect(h.exitCodes).toEqual([]);

    // Partial --until stopped result formats as stopped (never completed) and exits 0
    const stoppedHarness = makeHarness({
      runtime: {
        run: vi.fn(async (): Promise<RuntimeRunResult> => ({
          runId: 'demo-stopped',
          generation: 1,
          status: 'stopped',
          stoppedAt: 'verified',
          stopReason: 'Stopped cleanly at --until verified',
        })),
      },
    });
    await stoppedHarness.cli.parseAsync(
      ['run', '-c', 'migration.config.json', '--until', 'verified'],
      { from: 'user' },
    );
    const stoppedOutput = stoppedHarness.stdoutLines.join('\n');
    expect(stoppedOutput).toContain('Migration run demo-stopped stopped at --until verified (generation 1).');
    expect(stoppedOutput).not.toContain('completed');
    expect(stoppedHarness.exitCodes).toEqual([]);
    expect(formatRunResult({ runId: 'demo-2', generation: 0, status: 'stopped' })).toContain(
      'Migration run demo-2 stopped (generation 0).',
    );

    // Dry-run failing preflight exits 1
    const dryFail = makeHarness({
      runtime: {
        run: vi.fn(async (): Promise<RuntimeRunResult> => ({
          runId: 'demo-dry',
          generation: 0,
          status: 'dry-run',
          preflight: { ok: false, summary: 'Failed', checks: [] },
        })),
      },
    });
    await dryFail.cli.parseAsync(['run', '-c', 'migration.config.json', '--dry-run'], { from: 'user' });
    expect(dryFail.runtime.run).toHaveBeenCalledWith({ until: undefined, dryRun: true });
    expect(dryFail.stdoutLines.join('\n')).toContain('Dry-run completed');
    expect(dryFail.exitCodes).toEqual([1]);
  });

  it('dispatches resume (default and --from-safe-point with --until)', async () => {
    const h = makeHarness();
    await h.cli.parseAsync(['resume', '-c', 'cfg.json'], { from: 'user' });
    expect(h.runtime.resume).toHaveBeenCalledWith({ fromSafePoint: undefined, until: undefined });
    expect(h.exitCodes).toEqual([]);

    const h2 = makeHarness();
    await h2.cli.parseAsync(
      ['resume', '-c', 'cfg.json', '--from-safe-point', 'skeleton', '--until', 'verified'],
      { from: 'user' },
    );
    expect(h2.runtime.resume).toHaveBeenCalledWith({ fromSafePoint: 'skeleton', until: 'verified' });
    expect(h2.exitCodes).toEqual([]);
  });

  it('rejects embedded visualizer flags on run and resume and supports standalone live and static views', async () => {
    for (const command of ['run', 'resume']) {
      for (const flags of [['--visualize'], ['--visualize-port', '4901']]) {
        const h = makeHarness();
        await expect(h.cli.parseAsync([command, '-c', 'cfg.json', ...flags], { from: 'user' }))
          .rejects.toThrow(/unknown option/);
        expect(h.createRuntime).not.toHaveBeenCalled();
        expect(h.createVisualizer).not.toHaveBeenCalled();
      }
      const help = makeHarness().cli.commands.find((c) => c.name() === command)!.helpInformation();
      expect(help).not.toContain('--visualize');
    }

    // Standalone `aamf visualize` live server + --open
    const vis = makeHarness();
    await vis.cli.parseAsync(
      ['visualize', '-c', 'cfg.json', '--port', '4321', '--host', '127.0.0.1', '--open'],
      { from: 'user' },
    );
    expect(vis.createVisualizer).toHaveBeenCalledWith(expect.objectContaining({
      projectName: 'cli-demo',
      host: '127.0.0.1',
      port: 4321,
    }));
    expect(vis.visualizer.start).toHaveBeenCalled();
    expect(vis.openBrowser).toHaveBeenCalledWith('http://127.0.0.1:4173');
    expect(vis.waitForShutdown).toHaveBeenCalled();
    expect(vis.visualizer.close).toHaveBeenCalled();
    expect(vis.stdoutLines.join('\n')).toContain('Migration visualizer live at http://127.0.0.1:4173');
    expect(vis.createRuntime).not.toHaveBeenCalled();

    // Standalone `aamf visualize --output <path>` static export
    const exportDir = join(tmpdir(), 'aamf-tests', 'cli-vis-tests', randomUUID().slice(0, 8));
    const exportFile = join(exportDir, 'dashboard.html');
    await mkdir(exportDir, { recursive: true });
    try {
      const exp = makeHarness({
        loadSpec: vi.fn(async () => parseMigrationSpec({
          projectName: 'cli-demo',
          source: { path: './src', language: 'c' },
          target: { outputPath: './out', language: 'rust' },
          pipeline: { stateDir: join(exportDir, 'state') },
        })),
      });
      await exp.cli.parseAsync(['visualize', '-c', 'cfg.json', '--output', exportFile], { from: 'user' });
      const html = await readFile(exportFile, 'utf-8');
      expect(html).toContain('cli-demo');
      expect(html).toContain('State Legend');
      expect(exp.stdoutLines.join('\n')).toContain('Exported migration visualization');
      expect(exp.exitCodes).toEqual([]);

      // Default visualizer factory with real ephemeral server + immediate shutdown
      const realOut: string[] = [];
      const realCli = createCli({
        loadSpec: vi.fn(async () => parseMigrationSpec({
          projectName: 'cli-demo',
          source: { path: './src', language: 'c' },
          target: { outputPath: './out', language: 'rust' },
          pipeline: { stateDir: join(exportDir, 'state') },
        })),
        waitForShutdown: async () => undefined,
        stdout: (line) => realOut.push(line),
      });
      realCli.exitOverride();
      await realCli.parseAsync(['visualize', '-c', 'cfg.json', '--port', '0'], { from: 'user' });
      expect(realOut.join('\n')).toContain('Migration visualizer live at http://127.0.0.1:');

      // waitForProcessSignal resolves cleanly on SIGINT
      const sigPromise = waitForProcessSignal();
      process.emit('SIGINT', 'SIGINT');
      await expect(sigPromise).resolves.toBeUndefined();

      // `aamf visualize --plan <path>` works without -c/--config for pre-migration plan preview
      const planFile = join(exportDir, 'frozen-plan.json');
      const planExportHtml = join(exportDir, 'plan-preview.html');
      await writeFile(planFile, JSON.stringify({
        units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', dependsOn: [] }],
        tasks: [{ id: 't1', unitId: 'core', name: 'Task 1', dependsOn: [] }],
      }), 'utf-8');
      const planCli = makeHarness();
      await planCli.cli.parseAsync(['visualize', '--plan', planFile, '--output', planExportHtml], { from: 'user' });
      const planHtml = await readFile(planExportHtml, 'utf-8');
      expect(planHtml).toContain('"unitId":"core"');
      expect(planHtml).toContain('"taskId":"t1"');
      expect(planHtml).toContain('PLAN PREVIEW');
      expect(planCli.exitCodes).toEqual([]);

      // Missing both -c and --plan fails cleanly
      const missingArgs = makeHarness();
      await missingArgs.cli.parseAsync(['visualize'], { from: 'user' });
      expect(missingArgs.exitCodes).toEqual([1]);
      expect(missingArgs.stderrLines.join('\n')).toContain('Provide either -c/--config');
    } finally {
      await rm(exportDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('forwards configured wide-unit thresholds to plan previews, state loading, and the live visualizer', async () => {
    const root = join(process.cwd(), 'tmp', 'cli-vis-thresholds', randomUUID().slice(0, 8));
    const stateDir = join(root, 'state');
    const planPath = join(root, 'frozen-plan.json');
    const thresholds = { minParallelWidth: 5, minEstimatedLines: 15_000 };
    const spec = parseMigrationSpec({
      projectName: 'wide-cli',
      source: { path: './src', language: 'c' },
      target: { outputPath: './out', language: 'rust' },
      pipeline: { stateDir, wideUnit: thresholds },
    });
    const planLoader = vi.spyOn(visualizer, 'loadSnapshotFromPlanFile');
    const stateLoader = vi.spyOn(visualizer, 'loadSnapshotFromStateDir');
    await mkdir(stateDir, { recursive: true });
    await writeFile(planPath, JSON.stringify({
      units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', dependsOn: [] }],
      tasks: [{ id: 't1', unitId: 'core', name: 'Task 1', dependsOn: [] }],
    }), 'utf-8');
    try {
      const configured = () => makeHarness({ loadSpec: vi.fn(async () => spec) });
      const plan = configured();
      const planOutput = join(root, 'plan.html');
      await plan.cli.parseAsync(['visualize', '-c', 'cfg.json', '--plan', planPath, '--output', planOutput], { from: 'user' });
      expect(planLoader).toHaveBeenCalledWith(planPath, 'wide-cli', thresholds);
      expect(plan.exitCodes).toEqual([]);
      expect(await readFile(planOutput, 'utf8')).toContain('"wideUnitThresholds"');

      const state = configured();
      const stateOutput = join(root, 'state.html');
      await state.cli.parseAsync(['visualize', '-c', 'cfg.json', '--output', stateOutput], { from: 'user' });
      expect(stateLoader).toHaveBeenCalledWith(stateDir, {
        maxConvergenceRounds: spec.verification.maxConvergenceRounds,
        wideUnitThresholds: thresholds,
      });
      expect(state.exitCodes).toEqual([]);
      expect(await readFile(stateOutput, 'utf8')).toContain('"wideUnitThresholds"');

      const live = configured();
      await live.cli.parseAsync(['visualize', '-c', 'cfg.json', '--plan', planPath], { from: 'user' });
      expect(live.createVisualizer).toHaveBeenCalledWith(expect.objectContaining({ wideUnitThresholds: thresholds }));
      expect(live.exitCodes).toEqual([]);

      const liveState = configured();
      await liveState.cli.parseAsync(['visualize', '-c', 'cfg.json'], { from: 'user' });
      expect(liveState.createVisualizer).toHaveBeenCalledWith(expect.objectContaining({ stateDir, wideUnitThresholds: thresholds }));
      expect(liveState.exitCodes).toEqual([]);

      planLoader.mockClear();
      const withoutConfig = makeHarness();
      const defaultOutput = join(root, 'default.html');
      await withoutConfig.cli.parseAsync(['visualize', '--plan', planPath, '--output', defaultOutput], { from: 'user' });
      expect(planLoader).toHaveBeenCalledWith(planPath, 'migration-plan');
      expect(await readFile(defaultOutput, 'utf8')).not.toContain('"wideUnitThresholds"');
      await withoutConfig.cli.parseAsync(['visualize', '--plan', planPath], { from: 'user' });
      expect(withoutConfig.createVisualizer).toHaveBeenCalledWith(expect.not.objectContaining({ wideUnitThresholds: expect.anything() }));
      expect(withoutConfig.exitCodes).toEqual([]);
    } finally {
      planLoader.mockRestore();
      stateLoader.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('dispatches retry with --guidance and --model and handles requires-rewind with exit code 1', async () => {
    const ok = makeHarness();
    await ok.cli.parseAsync(
      ['retry', 'task-codec', '-c', 'cfg.json', '--guidance', 'Handle EOF cleanly', '--model', 'claude-opus-4.5'],
      { from: 'user' },
    );
    expect(ok.runtime.retry).toHaveBeenCalledWith('task-codec', {
      guidance: 'Handle EOF cleanly',
      model: 'claude-opus-4.5',
    });
    expect(ok.stdoutLines.join('\n')).toContain('Surgical retry for "task-1" completed');
    expect(ok.exitCodes).toEqual([]);

    const rewindResult: RetryResult = {
      status: 'requires-rewind',
      targetId: 'task-codec',
      invalidatedTaskIds: ['task-codec', 'task-cli'],
      invalidatedUnitIds: ['core', 'cli'],
      nearestSafePoint: 'cut-1',
      reason: 'preimage conflict at src/lib.rs',
    };
    const rewind = makeHarness({ runtime: { retry: vi.fn(async () => rewindResult) } });
    await rewind.cli.parseAsync(['retry', 'task-codec', '-c', 'cfg.json'], { from: 'user' });
    expect(rewind.stdoutLines.join('\n')).toContain('requires rewind');
    expect(rewind.stdoutLines.join('\n')).toContain('aamf resume --from-safe-point cut-1');
    expect(rewind.exitCodes).toEqual([1]);
  });

  it('dispatches adopt with <ref-or-patch> and --message', async () => {
    const adoptResult: AdoptResult = {
      safePoint: {
        name: 'adopted-42',
        kind: 'adopted',
        generation: 1,
        commitOid: 'f'.repeat(40),
        treeOid: 'e'.repeat(40),
        unitCerts: [],
        createdAt: '2026-12-08T00:00:00.000Z',
      },
      commitOid: 'f'.repeat(40),
      treeOid: 'e'.repeat(40),
      authoredDelta: { added: ['a.rs'], modified: ['b.rs'], deleted: ['c.rs'] },
      gateResults: [],
    };
    const h = makeHarness({ runtime: { adopt: vi.fn(async () => adoptResult) } });
    await h.cli.parseAsync(['adopt', 'fix.patch', '-c', 'cfg.json', '--message', 'Manual fix'], {
      from: 'user',
    });
    expect(h.runtime.adopt).toHaveBeenCalledWith('fix.patch', { message: 'Manual fix' });
    expect(h.stdoutLines.join('\n')).toContain('Adopted changes at safe point "adopted-42"');
    expect(h.stdoutLines.join('\n')).toContain('Files changed: 3');
    expect(h.exitCodes).toEqual([]);
  });

  it('dispatches export with the default head source, --ref and --expect', async () => {
    const h = makeHarness();
    await h.cli.parseAsync(['export', '-c', 'cfg.json', '--ref', 'refs/heads/migrated'], { from: 'user' });
    expect(h.runtime.export).toHaveBeenCalledWith('head', { ref: 'refs/heads/migrated' });
    expect(h.stdoutLines.join('\n')).toContain('Exported head to refs/heads/migrated.');
    expect(h.exitCodes).toEqual([]);

    const expected = '1'.repeat(40);
    const cas = makeHarness({
      runtime: {
        export: vi.fn<CliRuntimeHandle['export']>().mockResolvedValue({
          source: 'unit:core@v2',
          ref: 'refs/heads/core',
          commitOid: expected,
          changed: false,
        }),
      },
    });
    await cas.cli.parseAsync(
      ['export', 'unit:core@v2', '-c', 'cfg.json', '--ref', 'refs/heads/core', '--expect', expected],
      { from: 'user' },
    );
    expect(cas.runtime.export).toHaveBeenCalledWith('unit:core@v2', { ref: 'refs/heads/core', expectedOld: expected });
    expect(cas.stdoutLines.join('\n')).toContain('refs/heads/core already points at unit:core@v2.');
  });

  it('rejects export without --ref', async () => {
    const h = makeHarness();
    await expect(h.cli.parseAsync(['export', 'head', '-c', 'cfg.json'], { from: 'user' })).rejects.toThrow(/--ref/);
    expect(h.runtime.export).not.toHaveBeenCalled();
  });

  it('parses export sources head, safe:<name>, unit:<id> and unit:<id>@v<N>', () => {
    expect(parseExportSource('head')).toEqual({ kind: 'head' });
    expect(parseExportSource('safe:skeleton')).toEqual({ kind: 'safe-point', name: 'skeleton' });
    expect(parseExportSource('unit:core')).toEqual({ kind: 'unit', unitId: 'core' });
    expect(parseExportSource('unit:core@v3')).toEqual({ kind: 'unit', unitId: 'core', version: 3 });
    for (const bad of ['', 'safe:', 'unit:', 'unit:core@3', 'unit:core@vX', 'tip']) {
      expect(() => parseExportSource(bad)).toThrow(/Invalid export source/);
    }
  });

  it('dispatches inspect for all 7 views (formatted and --json) and defaults to overview', async () => {
    const viewFixtures: InspectResultByView = {
      overview: {
        meta: {
          runId: asRunId('run-1'),
          planHash: 'p'.repeat(64),
          activeCommit: '1'.repeat(40),
          status: 'running',
          generation: 2,
          createdAt: '2026-12-08T00:00:00.000Z',
          updatedAt: '2026-12-08T00:05:00.000Z',
        },
        integrationTip: '1'.repeat(40),
        safePointsCount: 2,
        unitsCount: 2,
        certifiedUnitsCount: 1,
        provisionalUnitsCount: 0,
        blockedUnitsCount: 0,
        unitEvidenceClasses: { core: 'unit-tests-only' },
        tasksCount: 3,
        integratedTasksCount: 2,
        obligationsOpen: 1,
        obligationsUnverified: 0,
        costUsd: 2.5,
      },
      'safe-points': [
        {
          name: 'skeleton',
          kind: 'stage',
          generation: 0,
          commitOid: '2'.repeat(40),
          treeOid: '3'.repeat(40),
          unitCerts: [],
          createdAt: '2026-12-08T00:00:00.000Z',
        },
      ],
      units: [
        {
          unitId: asUnitId('core'),
          generation: 0,
          packageName: 'core',
          targetPath: 'crates/core',
          status: 'certified',
          unitVersion: 1,
          certCommit: '4'.repeat(40),
        },
      ],
      tasks: [
        {
          taskId: 't1',
          unitId: 'core',
          generation: 0,
          ownedPaths: ['crates/core/src/a.rs'],
          dependsOn: [],
          status: 'integrated',
          integratedCommit: '5'.repeat(40),
        },
      ],
      obligations: [
        {
          id: 'ob-1',
          kind: 'source-file',
          subject: 'src/a.c',
          status: 'discharged',
        },
      ],
      cost: {
        invocations: 5,
        costBasis: 'estimated',
        usageCoverage: { complete: 3, partial: 1, unavailable: 1, unknown: 0 },
        providerCache: { readReceipts: 0, readTokens: 0, readFraction: null, inputTokens: 0,
          readWriteReceipts: 0, freshInputTokens: 0, cacheWriteCostUsd: 0 },
        inputTokens: 10_000,
        cachedTokens: 4_000,
        cacheWriteTokens: 500,
        outputTokens: 1_500,
        durationMs: 12_000,
        costUsd: 0.42,
        byRole: {
          implementer: {
            invocations: 3,
            inputTokens: 6_000,
            cachedTokens: 2_000,
            cacheWriteTokens: 350,
            outputTokens: 1_000,
            durationMs: 8_000,
            costUsd: 0.3,
          },
        },
        byModel: {},
        byStage: {},
      },
      failures: {
        failedTasks: [],
        failedAttempts: [],
        failedGates: [],
        failedInvocations: [],
        unsettledInvocations: [],
      },
    };

    // Default inspect view (no [view] argument -> overview)
    const defHarness = makeHarness({
      runtime: { inspect: vi.fn(async (v: InspectView) => viewFixtures[v]) },
    });
    await defHarness.cli.parseAsync(['inspect', '-c', 'cfg.json'], { from: 'user' });
    expect(defHarness.runtime.inspect).toHaveBeenCalledWith('overview');
    expect(defHarness.stdoutLines.join('\n')).toContain('Run ID: run-1');
    expect(defHarness.stdoutLines.join('\n')).toContain('Estimated cost: $2.5000');

    // Every valid inspect view in both human and --json modes
    for (const view of VALID_INSPECT_VIEWS) {
      const hHuman = makeHarness({ runtime: { inspect: vi.fn(async () => viewFixtures[view]) } });
      await hHuman.cli.parseAsync(['inspect', view, '-c', 'cfg.json'], { from: 'user' });
      expect(hHuman.runtime.inspect).toHaveBeenCalledWith(view);
      expect(hHuman.stdoutLines[0]!.length).toBeGreaterThan(0);
      if (view === 'cost') {
        expect(hHuman.stdoutLines[0]).toContain('1 partial, 1 unavailable');
        expect(hHuman.stdoutLines[0]).toContain('Estimated cost: $0.4200');
      }
      expect(hHuman.exitCodes).toEqual([]);

      const hJson = makeHarness({ runtime: { inspect: vi.fn(async () => viewFixtures[view]) } });
      await hJson.cli.parseAsync(['inspect', view, '-c', 'cfg.json', '--json'], { from: 'user' });
      expect(JSON.parse(hJson.stdoutLines[0]!)).toEqual(viewFixtures[view]);
      expect(hJson.exitCodes).toEqual([]);
    }

    // Empty collection formatting
    expect(formatInspectResult('safe-points', [])).toContain('No safe points');
    expect(formatInspectResult('units', [])).toContain('No compilation units');
    expect(formatInspectResult('tasks', [])).toContain('No tasks');
    expect(formatInspectResult('obligations', [])).toContain('No obligations');
    expectTypeOf<Parameters<typeof formatInspectResult<'cost'>>[1]>().toEqualTypeOf<CostSummary>();
  });

  it('exits non-zero on invalid inspect view, invalid --until, invalid --log-level, and missing config', async () => {
    const badView = makeHarness();
    await badView.cli.parseAsync(['inspect', 'bogus-view', '-c', 'cfg.json'], { from: 'user' });
    expect(badView.exitCodes).toEqual([1]);
    expect(badView.stderrLines.join('\n')).toContain('Invalid inspect view');

    const badUntil = makeHarness();
    await badUntil.cli.parseAsync(['run', '-c', 'cfg.json', '--until', 'nonsense'], { from: 'user' });
    expect(badUntil.exitCodes).toEqual([1]);
    expect(badUntil.stderrLines.join('\n')).toContain('Unsupported stop boundary');

    const badLevel = makeHarness();
    await badLevel.cli.parseAsync(['run', '-c', 'cfg.json', '--log-level', 'trace'], { from: 'user' });
    expect(badLevel.exitCodes).toEqual([1]);
    expect(badLevel.stderrLines.join('\n')).toContain('Invalid log level');

    expect(parsePort('0')).toBe(0);
    expect(parsePort('8080')).toBe(8080);
    expect(() => parsePort('-1')).toThrow(/Invalid port/);
    expect(() => parsePort('70000')).toThrow(/Invalid port/);
    expect(() => parsePort('abc')).toThrow(/Invalid port/);

    const badPort = makeHarness();
    await badPort.cli.parseAsync(['visualize', '-c', 'cfg.json', '--port', '99999'], { from: 'user' });
    expect(badPort.exitCodes).toEqual([1]);
    expect(badPort.stderrLines.join('\n')).toContain('Invalid port');

    // Real loadMigrationSpec error on missing config file
    const stderrLines: string[] = [];
    const exitCodes: number[] = [];
    const realCli = createCli({
      stderr: (line) => stderrLines.push(line),
      exit: (code) => exitCodes.push(code),
    });
    realCli.exitOverride();
    await realCli.parseAsync(['preflight', '-c', join(process.cwd(), 'does-not-exist-config.json')], {
      from: 'user',
    });
    expect(exitCodes).toEqual([1]);
    expect(stderrLines.join('\n')).toContain('Configuration file not found');

    // Non-Error rejection formatting
    const stringErr = makeHarness({
      loadSpec: vi.fn(async () => {
        throw 'boom-string';
      }),
    });
    await stringErr.cli.parseAsync(['run', '-c', 'cfg.json'], { from: 'user' });
    expect(stringErr.exitCodes).toEqual([1]);
    expect(stringErr.stderrLines.join('\n')).toContain('boom-string');

    // Missing required -c option triggers Commander parse error
    const missingOpt = makeHarness();
    await expect(
      missingOpt.cli.parseAsync(['run'], { from: 'user' }),
    ).rejects.toThrow(/required option.*--config/i);
  });

  it('evaluates isMainModule accurately for matching, non-matching, and missing argv entries', () => {
    expect(isMainModule(import.meta.url, undefined)).toBe(false);
    const fakePath = join(process.cwd(), 'package.json');
    expect(isMainModule(pathToFileURL(fakePath).href, fakePath)).toBe(true);
    expect(isMainModule(pathToFileURL(fakePath).href, join(process.cwd(), 'tsconfig.json'))).toBe(false);
    const nonExistent = join(process.cwd(), 'nonexistent-entry-point.js');
    expect(isMainModule(pathToFileURL(nonExistent).href, nonExistent)).toBe(true);
  });
});
