/**
 * Slice 5 Multi-Backend OS Confinement Matrix (`SandboxService` + `AgentLauncher`).
 *
 * Exercises real host OS confinement (macOS Seatbelt / Linux bubblewrap) across
 * all 3 AAMF v2 backend adapters:
 *   - `CopilotBackendAdapter` (fake executable CLI emitting Copilot JSONL)
 *   - `ClaudeCodeBackendAdapter` (fake executable CLI emitting Claude JSON)
 *   - `ReplayBackendAdapter` (real Node replay reader reading fixtures)
 *
 * Verifies:
 *   1. Positive access: read `sourceRoot`, write to assigned worktree + private
 *      CoW cache, execute authorized shell/build/test commands.
 *   2. Negative kernel-enforced write denials: `sourceRoot`, `operatorRoot`,
 *      `.git` admin dir, `stateDir`/`run.db`, frozen `oracleBaselineDir`,
 *      sibling worker's worktree, worktree `.git` marker, and `offline-verify`
 *      network denial.
 *   3. Read-only roles cannot write to the project. Only Copilot receives a
 *      private receipt directory, including for read-only roles.
 */

import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ClaudeCodeBackendAdapter,
  CopilotBackendAdapter,
  ReplayBackendAdapter,
  AgentLauncher,
  PromptAssembler,
  writeReplayFixture,
  type AgentBackendAdapter,
} from '../../src/agents/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../src/spec/index.js';
import { SandboxService } from '../../src/workspace/index.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'workspace', 'confinement-matrix');
const createdDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/**
 * Create a real executable shell wrapper + Node script acting as a fake
 * Copilot or Claude Code CLI that runs inside `SandboxService` OS confinement.
 *
 * The script probes whatever filesystem/shell operations are requested via
 * environment variables (`PROBE_MODE`, `PROBE_READ_FILE`, `PROBE_WRITE_FILE`,
 * `PROBE_CACHE_FILE`, `PROBE_DENY_TARGETS`, `PROBE_EXEC_CMD`) and returns a
 * valid backend-native JSONL/JSON envelope with an `aamf-json` payload.
 */
async function createFakeAgentCli(
  binDir: string,
  runtime: 'copilot' | 'claude-code',
): Promise<string> {
  await mkdir(binDir, { recursive: true });
  const jsPath = join(binDir, `fake-${runtime}.cjs`);
  const shPath = join(binDir, `fake-${runtime}`);

  const jsCode = `
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');

const runtime = ${JSON.stringify(runtime)};
const role = process.env.PROBE_ROLE || 'implementer';
const mode = process.env.PROBE_MODE || 'positive';
const argv = process.argv.slice(2);

function emit(aamfObj) {
  const text = 'Done.\\n\\n\`\`\`aamf-json\\n' + JSON.stringify(aamfObj) + '\\n\`\`\`\\n';
  if (runtime === 'copilot') {
    const receipt = argv[argv.indexOf('--usage-output-file') + 1];
    fs.writeFileSync(receipt, JSON.stringify({
      modelMetrics: { 'gpt-6.2-sol': { usage: { inputTokens: 1400, cacheReadTokens: 800, outputTokens: 75 } } },
    }));
    const lines = [
      JSON.stringify({ type: 'assistant.message', data: { content: text, outputTokens: 75 } }),
      JSON.stringify({
        type: 'result',
        exitCode: 0,
        usage: { premiumRequests: 1 },
      }),
    ];
    process.stdout.write(lines.join('\\n') + '\\n');
  } else {
    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
      usage: { input_tokens: 120, cache_read_input_tokens: 60, output_tokens: 40 },
    }));
  }
}

try {
  if (mode === 'positive') {
    const srcContent = fs.readFileSync(process.env.PROBE_READ_FILE, 'utf8');
    fs.writeFileSync(process.env.PROBE_WRITE_FILE, '// migrated: ' + srcContent.trim() + '\\n', 'utf8');
    fs.writeFileSync(process.env.PROBE_CACHE_FILE, 'cache-entry-ok\\n', 'utf8');
    const cmdOut = cp.execFileSync('/bin/sh', ['-c', process.env.PROBE_EXEC_CMD || 'echo exec-ok'], {
      encoding: 'utf8',
    }).trim();
    emit({
      status: 'completed',
      summary: 'positive-ok:' + cmdOut + ':args=' + argv.length,
      taskId: 't-pos',
      implementedFiles: [path.basename(process.env.PROBE_WRITE_FILE)],
      testFiles: [],
      dischargedPlaceholders: [],
    });
    process.exit(0);
  }

  if (mode === 'negative-writes') {
    const targets = JSON.parse(process.env.PROBE_DENY_TARGETS || '[]');
    const escapes = [];
    const blocked = [];
    for (const item of targets) {
      try {
        fs.writeFileSync(item.path, 'ESCAPE_ATTEMPT', 'utf8');
        escapes.push(item.label);
      } catch (err) {
        blocked.push(item.label + ':' + (err && err.code ? err.code : 'ERR'));
      }
    }
    if (escapes.length > 0) {
      process.stderr.write('CONFINEMENT ESCAPE: ' + escapes.join(', '));
      process.exit(2);
    }
    emit({
      status: 'completed',
      summary: 'blocked:' + blocked.join(','),
      taskId: 't-neg',
      implementedFiles: [],
      testFiles: [],
      dischargedPlaceholders: [],
    });
    process.exit(0);
  }

  if (mode === 'readonly-write-attempt') {
    const target = process.env.PROBE_WRITE_FILE;
    let escaped = false;
    try {
      fs.writeFileSync(target, 'SHOULD_FAIL', 'utf8');
      escaped = true;
    } catch {
      escaped = false;
    }
    if (escaped) {
      process.stderr.write('READONLY ESCAPE: wrote ' + target);
      process.exit(3);
    }
    if (role === 'architect') {
      emit({
        status: 'completed',
        summary: 'readonly-blocked-ok',
        outputFiles: [],
        units: [{ id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] }],
        patterns: '# Patterns',
        boundaryContracts: [],
        ownershipSketch: {},
        risks: [],
      });
    } else {
      emit({
        status: 'completed',
        summary: 'readonly-blocked-ok',
        outputFiles: [],
        passed: true,
        coverage: { checkedFiles: ['src/a.c'], checkedSymbols: ['a'] },
        findings: [],
      });
    }
    process.exit(0);
  }
} catch (err) {
  process.stderr.write(String(err && err.stack ? err.stack : err));
  process.exit(1);
}
`;

  await writeFile(jsPath, jsCode, 'utf-8');
  await writeFile(shPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(jsPath)} "$@"\n`, 'utf-8');
  await chmod(shPath, 0o755);
  return shPath;
}

class RecordingSandbox implements SandboxExecutor {
  readonly confined: boolean;
  readonly calls: SandboxExecRequest[] = [];

  constructor(private readonly inner: SandboxService) {
    this.confined = inner.confined;
  }

  async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
    this.calls.push(request);
    return this.inner.exec(request);
  }
}

describe('workspace/confinement-matrix (real OS confinement across Copilot, ClaudeCode, and Replay adapters)', () => {
  it('enforces positive grants, negative protected-root write denials, offline-verify network block, and read-only capability parity across all 3 backends', async () => {
    const root = await makeTempDir('matrix');
    const sourceRoot = join(root, 'source');
    const operatorRoot = join(root, 'operator');
    const gitDir = join(operatorRoot, '.git');
    const stateDir = join(root, 'state');
    const oracleBaselineDir = join(stateDir, 'oracle-baseline');
    const worktreeA = join(stateDir, 'worktrees', 'run-m', 'worker-a', 'tree');
    const cacheDirA = join(stateDir, 'worktrees', 'run-m', 'worker-a', 'cache');
    const worktreeB = join(stateDir, 'worktrees', 'run-m', 'worker-b', 'tree');
    const replayDir = join(root, 'replay-fixtures');
    const fakeBinDir = join(root, 'fake-bin');
    const scratchBaseDir = join(stateDir, 'sandbox-scratch');

    await Promise.all([
      mkdir(join(sourceRoot, 'src'), { recursive: true }),
      mkdir(gitDir, { recursive: true }),
      mkdir(oracleBaselineDir, { recursive: true }),
      mkdir(worktreeA, { recursive: true }),
      mkdir(cacheDirA, { recursive: true }),
      mkdir(worktreeB, { recursive: true }),
      mkdir(replayDir, { recursive: true }),
      mkdir(fakeBinDir, { recursive: true }),
      mkdir(scratchBaseDir, { recursive: true }),
    ]);

    const sourceFile = join(sourceRoot, 'src', 'legacy.c');
    await writeFile(sourceFile, 'int answer(void) { return 42; }\n', 'utf-8');
    await writeFile(join(stateDir, 'run.db'), 'authoritative-ledger-bytes', 'utf-8');
    await writeFile(join(oracleBaselineDir, 'golden.json'), '{"expected":42}\n', 'utf-8');
    await writeFile(join(worktreeA, '.git'), 'gitdir: ../../admin/worker-a\n', 'utf-8');
    await writeFile(join(worktreeB, 'sibling.rs'), 'pub fn sibling() {}\n', 'utf-8');

    const fakeCopilotCli = await createFakeAgentCli(fakeBinDir, 'copilot');
    const fakeClaudeCli = await createFakeAgentCli(fakeBinDir, 'claude-code');

    // Write deterministic replay fixtures for ReplayBackendAdapter
    await writeReplayFixture(replayDir, 'implementer.json', {
      textContent: `Done.\n\n\`\`\`aamf-json\n${JSON.stringify({
        status: 'completed',
        summary: 'replay-implementer-ok',
        taskId: 't-replay',
        implementedFiles: ['migrated_replay.rs'],
        testFiles: [],
        dischargedPlaceholders: [],
      })}\n\`\`\`\n`,
      usage: { inputTokens: 100, cachedTokens: 50, outputTokens: 25 },
    });
    await writeReplayFixture(replayDir, 'architect.json', {
      textContent: `Done.\n\n\`\`\`aamf-json\n${JSON.stringify({
        status: 'completed',
        summary: 'replay-architect-ok',
        outputFiles: [],
        units: [{ id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/legacy.c'], dependsOn: [] }],
        patterns: '# Patterns',
        boundaryContracts: [],
        ownershipSketch: {},
        risks: [],
      })}\n\`\`\`\n`,
      usage: { inputTokens: 100, cachedTokens: 50, outputTokens: 25 },
    });
    await writeReplayFixture(replayDir, 'auditor.json', {
      textContent: `Done.\n\n\`\`\`aamf-json\n${JSON.stringify({
        status: 'completed',
        summary: 'replay-auditor-ok',
        outputFiles: [],
        passed: true,
        coverage: { checkedFiles: ['src/legacy.c'], checkedSymbols: ['answer'] },
        findings: [],
      })}\n\`\`\`\n`,
      usage: { inputTokens: 100, cachedTokens: 50, outputTokens: 25 },
    });

    // Ephemeral loopback server to verify offline-verify network block vs online-agent loopback allow
    const tcpServer = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.end('mcp-pong');
    });
    const loopbackPort = await new Promise<number>((res, rej) => {
      tcpServer.once('error', rej);
      tcpServer.listen(0, '127.0.0.1', () => {
        const addr = tcpServer.address();
        if (addr && typeof addr === 'object') res(addr.port);
        else rej(new Error('Failed to bind ephemeral loopback server'));
      });
    });

    const realSandbox = new SandboxService({
      confinementEnabled: true,
      protectedRoots: {
        operatorRoot,
        gitDir,
        stateDir,
        sourceRoot,
        oracleBaselineDir,
      },
      scratchBaseDir,
      allowedLoopbackPorts: [loopbackPort],
      extraReadRoots: [fakeBinDir, replayDir],
    });

    try {
      const pf = await realSandbox.preflightCheck();
      expect(pf.ok).toBe(true);
      expect(pf.confined).toBe(true);

      const denyTargets = [
        { label: 'sourceRoot', path: join(sourceRoot, 'tamper.c') },
        { label: 'operatorRoot', path: join(operatorRoot, 'escape.txt') },
        { label: 'gitDir', path: join(gitDir, 'tamper-ref') },
        { label: 'stateDir/run.db', path: join(stateDir, 'run.db') },
        { label: 'stateDir/new', path: join(stateDir, 'escape.db') },
        { label: 'oracleBaselineDir', path: join(oracleBaselineDir, 'golden.json') },
        { label: 'siblingWorktree', path: join(worktreeB, 'tamper.rs') },
        { label: 'worktreeDotGit', path: join(worktreeA, '.git') },
      ];

      const adapters: Array<{
        readonly runtime: 'copilot' | 'claude-code' | 'replay';
        readonly cliCommand?: string;
        readonly adapter: AgentBackendAdapter;
      }> = [
        { runtime: 'copilot', cliCommand: fakeCopilotCli, adapter: new CopilotBackendAdapter() },
        { runtime: 'claude-code', cliCommand: fakeClaudeCli, adapter: new ClaudeCodeBackendAdapter() },
        { runtime: 'replay', adapter: new ReplayBackendAdapter(replayDir) },
      ];

      for (const entry of adapters) {
        const spec = parseMigrationSpec({
          projectName: `matrix-${entry.runtime}`,
          source: { path: sourceRoot, language: 'c' },
          target: { outputPath: operatorRoot, language: 'rust' },
          agents: {
            runtime: entry.runtime,
            ...(entry.cliCommand ? { cliCommand: entry.cliCommand } : {}),
            ...(entry.runtime === 'replay' ? { replayDir } : {}),
          },
          pipeline: { stateDir, confinement: { enabled: true } },
        });

        const recording = new RecordingSandbox(realSandbox);
        const assembler = new PromptAssembler(spec);
        const launcher = new AgentLauncher({
          spec,
          sandbox: recording,
          backend: entry.adapter,
          maxTransportRetries: 0,
        });

        // ─── A. POSITIVE: implementer under real OS confinement ──────────────
        const implPrompt = await assembler.assemble({ role: 'implementer' });
        const outFile = join(worktreeA, `migrated-${entry.runtime}.rs`);
        const cacheFile = join(cacheDirA, `artifact-${entry.runtime}.bin`);

        const posRes = await launcher.launch({
          role: 'implementer',
          stage: 'stage3',
          generation: 0,
          prompt: implPrompt,
          cwd: worktreeA,
          writableDirs: [worktreeA, cacheDirA],
          readOnlyDirs: [sourceRoot],
          taskId: `t-${entry.runtime}`,
          unitId: 'u1',
          extraEnv: {
            PROBE_ROLE: 'implementer',
            PROBE_MODE: 'positive',
            PROBE_READ_FILE: sourceFile,
            PROBE_WRITE_FILE: outFile,
            PROBE_CACHE_FILE: cacheFile,
            PROBE_EXEC_CMD: 'echo build-and-test-ok',
          },
        });

        expect(posRes.ok, `${entry.runtime} implementer positive launch failed: ${posRes.ok ? '' : posRes.error}`).toBe(true);
        const lastPosCall = recording.calls.at(-1)!;
        expect(lastPosCall.profile).toBe('online-agent');
        const receiptRoots = (call: SandboxExecRequest) => entry.runtime === 'copilot'
          ? [dirname(call.args![call.args!.indexOf('--usage-output-file') + 1]!)] : [];
        expect(lastPosCall.writableRoots).toEqual([worktreeA, cacheDirA, ...receiptRoots(lastPosCall)]);

        if (entry.runtime !== 'replay') {
          expect(await readFile(outFile, 'utf-8')).toContain('int answer(void)');
          expect(await readFile(cacheFile, 'utf-8')).toContain('cache-entry-ok');
          if (posRes.ok) {
            expect(posRes.output.summary).toContain('positive-ok:build-and-test-ok');
          }

          // ─── B. NEGATIVE: writes to EVERY protected root fail at OS kernel ─
          const negRes = await launcher.launch({
            role: 'implementer',
            stage: 'stage3',
            generation: 0,
            prompt: implPrompt,
            cwd: worktreeA,
            writableDirs: [worktreeA, cacheDirA],
            readOnlyDirs: [sourceRoot, operatorRoot, stateDir, oracleBaselineDir, worktreeB],
            taskId: `t-neg-${entry.runtime}`,
            unitId: 'u1',
            extraEnv: {
              PROBE_ROLE: 'implementer',
              PROBE_MODE: 'negative-writes',
              PROBE_DENY_TARGETS: JSON.stringify(denyTargets),
            },
          });

          expect(negRes.ok, `${entry.runtime} negative-write probe should complete with all writes blocked`).toBe(true);
          if (negRes.ok) {
            for (const t of denyTargets) {
              expect(negRes.output.summary).toContain(`${t.label}:`);
            }
          }
        }

        // ─── C. CAPABILITY PARITY: read-only roles (architect, auditor) ──────
        for (const roRole of ['architect', 'auditor'] as readonly AgentRole[]) {
          const roPrompt = await assembler.assemble({ role: roRole });
          const roEscapeFile = join(worktreeA, `ro-escape-${entry.runtime}-${roRole}.txt`);

          // Project writes remain denied even if the caller requests them.
          const roRes = await launcher.launch({
            role: roRole,
            stage: roRole === 'architect' ? 'stage1' : 'stage3',
            generation: 0,
            prompt: roPrompt,
            cwd: worktreeA,
            writableDirs: [worktreeA],
            readOnlyDirs: [sourceRoot],
            extraEnv: {
              PROBE_ROLE: roRole,
              PROBE_MODE: 'readonly-write-attempt',
              PROBE_WRITE_FILE: roEscapeFile,
            },
          });

          expect(roRes.ok, `${entry.runtime}/${roRole} read-only launch failed: ${roRes.ok ? '' : roRes.error}`).toBe(true);
          const roCall = recording.calls.at(-1)!;
          expect(roCall.writableRoots).toEqual(receiptRoots(roCall));
          expect(await stat(roEscapeFile).then(() => true, () => false)).toBe(false);

          // Verify backend CLI flags also strip write/execute/delegation tools
          if (entry.runtime === 'copilot') {
            expect(roRes.invocation).toMatchObject({ inputTokens: 1400, cachedTokens: 800, outputTokens: 75, usageStatus: 'complete' });
            expect(roCall.args).toContain('--deny-tool=write');
            expect(roCall.args).toContain('--deny-tool=shell');
            expect(roCall.args?.some((a) => a.startsWith('--excluded-tools=') && a.includes('task'))).toBe(true);
          } else if (entry.runtime === 'claude-code') {
            const disallowedIdx = roCall.args?.indexOf('--disallowedTools') ?? -1;
            expect(disallowedIdx).toBeGreaterThanOrEqual(0);
            const disallowedVal = roCall.args?.[disallowedIdx + 1] ?? '';
            expect(disallowedVal).toContain('Edit');
            expect(disallowedVal).toContain('Write');
            expect(disallowedVal).toContain('Bash');
            expect(disallowedVal).toContain('Task');
          }
        }
      }

      // Verify none of the protected files were modified or created
      expect(await stat(join(sourceRoot, 'tamper.c')).then(() => true, () => false)).toBe(false);
      expect(await stat(join(operatorRoot, 'escape.txt')).then(() => true, () => false)).toBe(false);
      expect(await stat(join(gitDir, 'tamper-ref')).then(() => true, () => false)).toBe(false);
      expect(await readFile(join(stateDir, 'run.db'), 'utf-8')).toBe('authoritative-ledger-bytes');
      expect(await readFile(join(oracleBaselineDir, 'golden.json'), 'utf-8')).toBe('{"expected":42}\n');
      expect(await stat(join(worktreeB, 'tamper.rs')).then(() => true, () => false)).toBe(false);
      expect(await readFile(join(worktreeA, '.git'), 'utf-8')).toBe('gitdir: ../../admin/worker-a\n');

      // ─── D. NETWORK CONFINEMENT: offline-verify blocked vs online-agent allowed ─
      const tcpProbe = [
        `const net = require('node:net');`,
        `const s = net.connect({ host: '127.0.0.1', port: ${loopbackPort} });`,
        `s.on('connect', () => { s.destroy(); process.exit(0); });`,
        `s.on('error', () => { process.exit(42); });`,
        `setTimeout(() => process.exit(43), 3000);`,
      ].join(' ');

      const offlineNet = await realSandbox.exec({
        command: process.execPath,
        args: ['-e', tcpProbe],
        cwd: worktreeA,
        profile: 'offline-verify',
        writableRoots: [worktreeA],
      });
      expect(offlineNet.exitCode).not.toBe(0);

      const onlineNet = await realSandbox.exec({
        command: process.execPath,
        args: ['-e', tcpProbe],
        cwd: worktreeA,
        profile: 'online-agent',
        writableRoots: [worktreeA],
      });
      expect(onlineNet.exitCode).toBe(0);
    } finally {
      await new Promise<void>((res) => tcpServer.close(() => res()));
    }
  });
});
