import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentBackendAdapter } from '../../src/agents/index.js';
import { parseMigrationSpec } from '../../src/spec/index.js';
import { RunLedger } from '../../src/workspace/index.js';
import { resolveTargetLanguagePack } from '../../src/languages/registry.js';
import { OracleRunner } from '../../src/verification/oracle.js';
import { syncRustModuleTree } from '../../src/languages/rust-module-sync.js';
import { AamfRuntime, applyDeclarativeWiring, createLanguageExcludeMatcher } from '../../src/pipeline/index.js';
import { MockAdapter, createFailCapableMockSandbox as createMockSandbox, createFakeSourceIndex, createStage3Harness, writeTargetFile } from '../helpers/stage3-harness.js';

const { SCRATCH_ROOT, fakeWs, makeTempDir, cleanup } = createStage3Harness('wiring-and-baseline-regressions');

afterAll(async () => {
  await cleanup();
});

describe.concurrent('Declarative Wiring, Step B Temp Wiring & Stage 0 Baseline Regressions', () => {
  it('Stage 0 reuses a pre-seeded certified oracle-baseline at $0 and cleanly re-captures a stale baseline under real SandboxService', async () => {
    const architectPayload = JSON.stringify({
      status: 'completed',
      summary: '1 unit',
      outputFiles: [],
      units: [
        { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
      ],
      patterns: '# Patterns',
      boundaryContracts: [],
      ownershipSketch: {},
      risks: [],
    });

    const nodeArchitectBackend: AgentBackendAdapter = {
      name: 'replay',
      buildCommand() {
        return {
          command: process.execPath,
          args: ['-e', `process.stdout.write(${JSON.stringify(`\`\`\`aamf-json\n${architectPayload}\n\`\`\``)})`],
          env: {},
        };
      },
      parseOutput(stdout, stderr, exitCode) {
        if (exitCode !== 0) {
          return { success: false, textContent: stdout, usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 }, error: stderr || `exit ${exitCode}` };
        }
        return { success: true, textContent: stdout, usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 10 } };
      },
    };

    // Case 1: Pre-seeded valid certified baseline matching sourceRoot -> reused at $0 without running captureCommand or failing SandboxPolicyError
    const rootReuse = await makeTempDir('stage0-baseline-reuse', SCRATCH_ROOT);
    const sourceDir = join(rootReuse, 'source');
    const targetDir = join(rootReuse, 'target');
    const stateDir = join(rootReuse, 'state');
    const baselineDir = join(stateDir, 'oracle-baseline');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await mkdir(baselineDir, { recursive: true });
    const goldenContent = JSON.stringify({ expected: 42 });
    await writeFile(join(baselineDir, 'reference-baseline.json'), goldenContent, 'utf-8');
    const runner = new OracleRunner({
      confined: true,
      async exec() {
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
      },
    }, { captureCommand: 'capture' });
    const capture = await runner.captureGoldenBaseline(sourceDir, baselineDir, { sourceFingerprint: 'fp-v31-reg' });
    expect(capture.passed).toBe(true);

    const reuseSpec = parseMigrationSpec({
      projectName: 'stage0-reuse-demo',
      source: { path: sourceDir, language: 'c' },
      target: { outputPath: targetDir, language: 'rust' },
      oracle: {
        // Fails immediately if Stage 0 attempts re-capture instead of reusing the certified baseline
        captureCommand: 'exit 99',
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const rtReuse = new AamfRuntime(reuseSpec, {
      runId: 'run-baseline-reuse',
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }], 'fp-v31-reg'),
      backend: nodeArchitectBackend,
    });
    const reuseRes = await rtReuse.run({ until: 'plan' });
    expect(reuseRes.status).toBe('stopped');
    expect(reuseRes.stage0?.oracleBaselineDir).toBe(baselineDir);
    expect(reuseRes.stage0?.oracleBaselineRef).toBeTruthy();

    // Case 2: Pre-seeded stale baseline from a different sourceRoot -> re-captures cleanly under real SandboxService without protected-root overlap
    const rootStale = await makeTempDir('stage0-baseline-stale', SCRATCH_ROOT);
    const staleSourceDir = join(rootStale, 'source');
    const staleTargetDir = join(rootStale, 'target');
    const staleStateDir = join(rootStale, 'state');
    const staleBaselineDir = join(staleStateDir, 'oracle-baseline');
    await mkdir(join(staleSourceDir, 'src'), { recursive: true });
    await writeFile(join(staleSourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await mkdir(staleBaselineDir, { recursive: true });
    await writeFile(join(staleBaselineDir, 'stale.json'), '{"stale":true}', 'utf-8');
    await writeFile(
      join(staleBaselineDir, '.aamf-baseline-manifest.json'),
      JSON.stringify({
        version: 1,
        sourceRoot: '/some/other/source/root',
        capturedAt: new Date().toISOString(),
        files: { 'stale.json': createHash('sha256').update('{"stale":true}').digest('hex') },
        manifestHash: 'mismatch',
      }),
      'utf-8',
    );

    const staleSpec = parseMigrationSpec({
      projectName: 'stage0-stale-demo',
      source: { path: staleSourceDir, language: 'c' },
      target: { outputPath: staleTargetDir, language: 'rust' },
      oracle: {
        captureCommand: `${JSON.stringify(process.execPath)} -e "require('node:fs').writeFileSync(require('node:path').join(process.env.AAMF_ORACLE_DIR, 'fresh.json'), '{\\"fresh\\":true}')"`,
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir: staleStateDir, confinement: { enabled: false } },
    });

    const rtStale = new AamfRuntime(staleSpec, {
      runId: 'run-baseline-stale',
      sourceIndexService: createFakeSourceIndex(staleSourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      backend: nodeArchitectBackend,
    });
    const staleRes = await rtStale.run({ until: 'plan' });
    expect(staleRes.status).toBe('stopped');
    const refreshedManifest = JSON.parse(await readFile(join(staleBaselineDir, '.aamf-baseline-manifest.json'), 'utf-8')) as {
      sourceRoot: string;
      files: Record<string, string>;
    };
    expect(refreshedManifest.sourceRoot).toBe(resolve(staleSourceDir));
    expect(Object.keys(refreshedManifest.files)).toEqual(['fresh.json']);
  });

  it('createLanguageExcludeMatcher ignores OS metadata files (.DS_Store, Thumbs.db, ._*) without excluding normal files', () => {
    const matcher = createLanguageExcludeMatcher(resolveTargetLanguagePack('rust'));
    expect(matcher('.DS_Store', false)).toBe(true);
    expect(matcher('crates/core/.DS_Store', false)).toBe(true);
    expect(matcher('crates/core/._lib.rs', false)).toBe(true);
    expect(matcher('Thumbs.db', false)).toBe(true);
    expect(matcher('Desktop.ini', false)).toBe(true);
    expect(matcher('crates/core/src/lib.rs', false)).toBe(false);
    expect(matcher('.gitignore', false)).toBe(false);
  });

  it('applyDeclarativeWiring normalizes nested Rust module paths and syncRustModuleTree skips pub use ... as aliases', async () => {
    const root = await makeTempDir('rust-nested-wiring-and-alias');
    await writeTargetFile(root, 'crates/syntax/Cargo.toml', '[package]\nname = "syntax"\nversion = "0.1.0"\nedition = "2021"\n');
    await writeTargetFile(root, 'crates/syntax/src/lib.rs', 'pub mod existing;\n');
    await writeTargetFile(root, 'crates/syntax/src/parse/part_01.rs', 'pub fn parse() {}\n');
    await writeTargetFile(root, 'crates/syntax/src/fts3/mod.rs', 'pub use crate::fts3_eval as part_02;\n');
    await writeTargetFile(root, 'crates/syntax/src/fts3/part_02.rs', 'pub fn unused() {}\n');
    await writeTargetFile(root, 'crates/syntax/src/fts3_eval.rs', 'pub fn eval() {}\n');

    await applyDeclarativeWiring(
      root,
      { modules: ['parse::part_01', 'fts3/part_02.rs', 'crate::fts3_eval', 'lib'] },
      { added: [], modified: [], deleted: [] },
      resolveTargetLanguagePack('rust'),
      'crates/syntax',
    );
    const libAfterWiring = await readFile(join(root, 'crates/syntax/src/lib.rs'), 'utf-8');
    expect(libAfterWiring).toContain('pub mod parse;');
    expect(libAfterWiring).toContain('pub mod fts3;');
    expect(libAfterWiring).toContain('pub mod fts3_eval;');
    expect(libAfterWiring).not.toContain('::');
    expect(libAfterWiring).not.toContain('pub mod lib;');

    await syncRustModuleTree(root);
    const fts3Mod = await readFile(join(root, 'crates/syntax/src/fts3/mod.rs'), 'utf-8');
    expect(fts3Mod).not.toContain('pub mod part_02;');
    const parseMod = await readFile(join(root, 'crates/syntax/src/parse/mod.rs'), 'utf-8');
    expect(parseMod).toContain('pub mod part_01;');

    // Empty and invalid module names are safely ignored
    await applyDeclarativeWiring(
      root,
      { modules: ['', '   ', 'invalid module name', 'crate::'] },
      { added: [], modified: [], deleted: [] },
      resolveTargetLanguagePack('rust'),
      'crates/syntax',
    );
    const libUnchanged = await readFile(join(root, 'crates/syntax/src/lib.rs'), 'utf-8');
    expect(libUnchanged).toBe(libAfterWiring);
  });

  it('Wide-Unit Step B temporarily wires leaf modules for build/test/audit and restores pure leaf tree before retries and merge', async () => {
    const root = await makeTempDir('wide-unit-temp-leaf-wiring');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    for (const f of ['m1', 'm2', 'm3']) {
      await writeFile(join(sourceDir, `src/${f}.c`), `int ${f}_fn(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'wide-leaf-temp-wiring-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'every-task', sampleRate: 1, maxTaskRetries: 2 },
    });

    let m1AuditCalls = 0;
    let m1BuildSawWiredLib = false;
    let m1AuditSawTempWiringAndNotice = false;
    let m1Attempt2SawCleanLib = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wide-temp-wiring',
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/m1.c', symbol: 'm1_fn', lines: 500 },
        { path: 'src/m2.c', symbol: 'm2_fn', lines: 500 },
        { path: 'src/m3.c', symbol: 'm3_fn', lines: 500 },
      ]),
      backend: new MockAdapter(),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: '1 wide unit',
                outputFiles: [],
                units: [
                  { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/m1.c', 'src/m2.c', 'src/m3.c'], dependsOn: [] },
                ],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'implementer') {
            if (req.taskId?.startsWith('spine:')) {
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\n');
              await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub mod spine;\n');
              return { json: { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/wide/src/spine.rs', 'crates/wide/src/lib.rs'], testFiles: [], dischargedPlaceholders: [] } };
            }
            if (req.taskId?.startsWith('integrate:')) {
              return { json: { status: 'completed', summary: 'integrate', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] } };
            }
            const idx = Number(req.taskId?.slice(-2) ?? '1');
            const stem = `m${idx}`;
            const rel = `crates/wide/src/${stem}.rs`;
            if (stem === 'm1' && req.attempt === 2) {
              const lib = await readFile(join(req.cwd, 'crates/wide/src/lib.rs'), 'utf-8');
              const checkLedger = new RunLedger(join(stateDir, 'run.db'));
              const checkRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wide-temp-wiring' });
              let pinnedLib = '';
              try {
                const latest = req.taskId ? checkLedger.getLatestAttempt(req.taskId, 1) ?? checkLedger.getLatestAttempt(req.taskId, 0) : undefined;
                if (latest?.authoredTree) {
                  const entries = await checkRepo.readTreeEntries(latest.authoredTree);
                  const entry = entries.get('crates/wide/src/lib.rs');
                  if (entry) pinnedLib = await checkRepo.readBlob(entry.oid);
                }
              } finally {
                checkLedger.close();
              }
              // Worktree is pre-wired for the implementer on retry, while the persisted pure leaf tree stayed clean
              m1Attempt2SawCleanLib = lib.includes('pub mod m1;') && pinnedLib.length > 0 && !pinnedLib.includes('pub mod m1;');
            }
            await writeTargetFile(req.cwd, rel, `pub fn ${stem}_fn(x: i32) -> i32 { x + ${req.attempt} }\n#[test] fn t() {}\n`);
            return {
              json: {
                status: 'completed',
                summary: stem,
                taskId: req.taskId,
                implementedFiles: [rel],
                testFiles: [rel],
                dischargedPlaceholders: [],
                wiringDelta: { modules: [stem] },
              },
            };
          }
          if (req.role === 'auditor') {
            if (req.taskId?.endsWith('t01')) {
              m1AuditCalls += 1;
              const lib = await readFile(join(req.cwd, 'crates/wide/src/lib.rs'), 'utf-8');
              if (lib.includes('pub mod m1;') && req.prompt.includes('Wide-Unit Leaf Wiring')) {
                m1AuditSawTempWiringAndNotice = true;
              }
              if (m1AuditCalls === 1) {
                return {
                  json: {
                    status: 'completed',
                    summary: 'retry once',
                    outputFiles: [],
                    passed: false,
                    coverage: { checkedFiles: ['crates/wide/src/m1.rs'], checkedSymbols: ['m1_fn'] },
                    findings: [{ id: 'parity:crates/wide/src/m1.rs:m1_fn', severity: 'major', category: 'parity', message: 'fix m1', filePath: 'crates/wide/src/m1.rs', repairPaths: ['crates/wide/src/m1.rs'] }],
                  },
                };
              }
            }
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/wide/src/m1.rs'], checkedSymbols: ['m1_fn'] }, findings: [] } };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (execReq) => {
          if (execReq.command.includes('mock-build')) {
            const m1Exists = await readFile(join(execReq.cwd, 'crates/wide/src/m1.rs'), 'utf-8').then(() => true, () => false);
            if (m1Exists) {
              const lib = await readFile(join(execReq.cwd, 'crates/wide/src/lib.rs'), 'utf-8').catch(() => '');
              if (lib.includes('pub mod m1;')) {
                m1BuildSawWiredLib = true;
              }
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:wide' });
    expect(res.status).toBe('stopped');
    expect(m1BuildSawWiredLib).toBe(true);
    expect(m1AuditSawTempWiringAndNotice).toBe(true);
    expect(m1Attempt2SawCleanLib).toBe(true);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'wide')?.status).toBe('certified');
  });

  it('rebasedOnAuditorRequest preserves multi-attempt candidate edits, keeps pre-task checkpointTreeOid, forwards changelogDiff, does not burn attempt/audit budget, and surfaces rejected auditor apiChangeRequest', async () => {
    const root = await makeTempDir('auditor-rebase-preserve');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'auditor-rebase-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      // Tight budget (maxTaskRetries: 1 => maxAttempts = 2) so burning an attempt on auditor apiChangeRequest would fail!
      verification: { auditMode: 'every-task', sampleRate: 1, maxTaskRetries: 1, maxAuditRounds: 1 },
    });

    let appImplCalls = 0;
    let appTaskAuditCalls = 0;
    let attempt3SawPriorFiles = false;
    let attempt3SawChangelog = false;
    let attempt3SawPriorSection = false;
    let attempt4SawRejectedNote = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-auditor-preserve',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 40 },
        { path: 'src/app.c', symbol: 'app_fn', lines: 40, calls: ['core_fn'] },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: '2 units',
                outputFiles: [],
                units: [
                  { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                  { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
                ],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'implementer') {
            if (req.unitId === 'core') {
              await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] } };
            }
            appImplCalls += 1;
            if (appImplCalls === 1) {
              // Attempt 1 writes helper.rs + app.rs and fails build -> establishes multi-attempt edits
              await writeTargetFile(req.cwd, 'crates/app/src/helper.rs', '// PRESERVED_HELPER_V1\npub fn h() -> i32 { 1 }\n');
              await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// BUILD_FAIL_ATT1\npub fn app_fn(x: i32) -> i32 { x }\n');
              return { json: { status: 'completed', summary: 'att1', taskId: req.taskId, implementedFiles: ['crates/app/src/helper.rs', 'crates/app/src/app.rs'], testFiles: [], dischargedPlaceholders: [] } };
            }
            if (appImplCalls === 2) {
              // Attempt 2 fixes build (leaves helper.rs untouched); passes build, fails audit with merged apiChangeRequest on core!
              await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// ATT2_NEEDS_CORE_EXT\npub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'att2', taskId: req.taskId, implementedFiles: ['crates/app/src/app.rs'], testFiles: ['crates/app/src/app.rs'], dischargedPlaceholders: [] } };
            }
            if (appImplCalls === 3) {
              // Attempt 3 MUST still have helper.rs + app.rs materialized, receive core's changelogDiff, and NOT be out of budget!
              const helperTxt = await readFile(join(req.cwd, 'crates/app/src/helper.rs'), 'utf-8').catch(() => '');
              const appTxt = await readFile(join(req.cwd, 'crates/app/src/app.rs'), 'utf-8').catch(() => '');
              const coreTxt = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
              if (helperTxt.includes('PRESERVED_HELPER_V1') && appTxt.includes('ATT2_NEEDS_CORE_EXT') && coreTxt.includes('core_ext')) {
                attempt3SawPriorFiles = true;
              }
              if (req.prompt.includes('core_ext')) attempt3SawChangelog = true;
              if (req.prompt.includes('Prior Attempt Materialized')) attempt3SawPriorSection = true;
              // Modify app.rs ONLY — helper.rs must STILL be in final merged tree (proves checkpointTreeOid stayed pre-task base!)
              await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// ATT3_USES_CORE_EXT\npub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'att3', taskId: req.taskId, implementedFiles: ['crates/app/src/app.rs'], testFiles: ['crates/app/src/app.rs'], dischargedPlaceholders: [] } };
            }
            return { json: { status: 'completed', summary: 'extra', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] } };
          }
          if (req.role === 'resolver' && req.unitId === 'core') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\npub fn core_ext() -> i32 { 42 }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'added core_ext', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] } };
          }
          if (req.role === 'auditor') {
            if (req.unitId === 'app' && req.taskId) {
              appTaskAuditCalls += 1;
              if (appTaskAuditCalls === 1) {
                return {
                  json: {
                    status: 'completed',
                    summary: 'needs core_ext',
                    outputFiles: [],
                    passed: false,
                    coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
                    findings: [{ id: 'parity:app:needs-core-ext', severity: 'major', category: 'parity', message: 'Use core_ext', filePath: 'crates/app/src/app.rs', repairPaths: ['crates/app/src/app.rs'] }],
                    apiChangeRequest: {
                      targetUnit: 'core',
                      kind: 'additive',
                      reason: 'app needs core_ext',
                      proposedApi: 'pub fn core_ext() -> i32',
                    },
                  },
                };
              }
              // Second task-audit passes (proving taskAuditFailures wasn't incremented and re-audit saw clean diff!)
              return {
                json: {
                  status: 'completed',
                  summary: 'resolved',
                  outputFiles: [],
                  passed: true,
                  coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
                  findings: [],
                },
              };
            }
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${req.unitId}/src/lib.rs`], checkedSymbols: ['core_fn'] }, findings: [] } };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (req) => {
          if (req.command.includes('mock-build -p app')) {
            const appTxt = await readFile(join(req.cwd, 'crates/app/src/app.rs'), 'utf-8').catch(() => '');
            if (appTxt.includes('BUILD_FAIL_ATT1')) {
              return { exitCode: 1, stdout: '', stderr: 'compile error on attempt 1', durationMs: 1, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:app' });
    expect(res.status).toBe('stopped');
    expect(appImplCalls).toBe(3);
    expect(appTaskAuditCalls).toBe(2);
    expect(attempt3SawPriorFiles).toBe(true);
    expect(attempt3SawChangelog).toBe(true);
    expect(attempt3SawPriorSection).toBe(true);
    const appCert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'app');
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-auditor-preserve' });
    const appEntries = await gitRepo.readTreeEntries(appCert!.treeOid);
    // helper.rs from attempt 1 MUST be present in the merged tree!
    expect(appEntries.has('crates/app/src/helper.rs')).toBe(true);
    expect(await gitRepo.readBlob(appEntries.get('crates/app/src/helper.rs')!.oid)).toContain('PRESERVED_HELPER_V1');
    expect(await gitRepo.readBlob(appEntries.get('crates/app/src/app.rs')!.oid)).toContain('ATT3_USES_CORE_EXT');

    // Now also verify rejected auditor apiChangeRequest surfaces rejection reason in implementer diagnostics!
    const rejRoot = await makeTempDir('auditor-rebase-rejected');
    const rejTarget = join(rejRoot, 'target');
    const rejState = join(rejRoot, 'state');
    const rejSpec = parseMigrationSpec({
      ...spec,
      target: { ...spec.target, outputPath: rejTarget },
      pipeline: { ...spec.pipeline, stateDir: rejState },
      verification: { auditMode: 'every-task', sampleRate: 1, maxTaskRetries: 2, maxAuditRounds: 2 },
    });
    let rejAppImplCalls = 0;
    let rejAppAuditCalls = 0;
    const rtRej = new AamfRuntime(rejSpec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-auditor-rejected',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 40 },
        { path: 'src/app.c', symbol: 'app_fn', lines: 40, calls: ['core_fn'] },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '2 units',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          if (req.unitId === 'core') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] } };
          }
          rejAppImplCalls += 1;
          if (rejAppImplCalls === 2 && req.prompt.includes('Auditor API change request for "nonexistent" rejected')) {
            attempt4SawRejectedNote = true;
          }
          await writeTargetFile(req.cwd, 'crates/app/src/app.rs', `// ATT_${rejAppImplCalls}\npub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          return { json: { status: 'completed', summary: 'app', taskId: req.taskId, implementedFiles: ['crates/app/src/app.rs'], testFiles: ['crates/app/src/app.rs'], dischargedPlaceholders: [] } };
        }
        if (req.role === 'auditor') {
          if (req.unitId === 'app' && req.taskId) {
            rejAppAuditCalls += 1;
            if (rejAppAuditCalls === 1) {
              return {
                json: {
                  status: 'completed',
                  summary: 'wants bogus unit',
                  outputFiles: [],
                  passed: false,
                  coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
                  findings: [{ id: 'parity:app:fix-locally', severity: 'major', category: 'parity', message: 'Fix locally', filePath: 'crates/app/src/app.rs', repairPaths: ['crates/app/src/app.rs'] }],
                  apiChangeRequest: {
                    targetUnit: 'nonexistent',
                    kind: 'additive',
                    reason: 'bogus target unit',
                    proposedApi: 'fn nope()',
                  },
                },
              };
            }
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${req.unitId}/src/lib.rs`], checkedSymbols: ['core_fn'] }, findings: [] } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });
    const rejRes = await rtRej.run({ until: 'unit:app' });
    expect(rejRes.status).toBe('stopped');
    expect(attempt4SawRejectedNote).toBe(true);
  });

  it('applyDeclarativeWiring logs idempotent duplicate-export skips at debug and genuine malformed entries at warn', async () => {
    const dir = await makeTempDir('barrel-warn-level');
    await mkdir(join(dir, 'crates/demo/src'), { recursive: true });
    await writeFile(
      join(dir, 'crates/demo/src/lib.rs'),
      'pub mod a;\npub use a::ExistingSym;\n',
      'utf-8',
    );

    const debugMsgs: string[] = [];
    const warnMsgs: string[] = [];
    const spyLogger = {
      debug: (msg: string) => debugMsgs.push(msg),
      info: () => undefined,
      warn: (msg: string) => warnMsgs.push(msg),
      error: () => undefined,
    } as unknown as import('../../src/logging/logger.js').Logger;

    await applyDeclarativeWiring(
      dir,
      {
        modules: ['a'],
        exports: [
          'a::ExistingSym', // already bound -> debug
          'a::self', // already declared -> debug
          'a::{unclosed', // genuine malformed syntax -> warn
        ],
      },
      { added: [], modified: [], deleted: [] },
      resolveTargetLanguagePack('rust'),
      'crates/demo',
      spyLogger,
    );

    expect(debugMsgs.some((m) => m.includes('"ExistingSym"') && /already bound/i.test(m))).toBe(true);
    expect(debugMsgs.some((m) => m.includes('"a"') && /already declared/i.test(m))).toBe(true);
    expect(warnMsgs.some((m) => m.includes('malformed Rust use tree'))).toBe(true);
    expect(warnMsgs.some((m) => /already (?:bound|declared|exported)/i.test(m))).toBe(false);
  });
});
