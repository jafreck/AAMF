import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  attributeDeclaredTestOutputs,
  classifyTransientFailure,
  detectOutputFiles,
  extractTokenUsageFields,
  hasMeaningfulTokenUsage,
  isRateLimitErrorText,
  isTransportErrorText,
  normalizeStructuredTokenUsage,
  parseRetryAfterMs,
  readNumericField,
  snapshotOutputFiles,
  writeAgentLog,
} from '../../src/core/output-artifact-tracker.js';
import { parseCopilotJsonl } from '../../src/core/copilot-backend.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function makeTestWriterContext(root: string, targetRoot: string): Promise<string> {
  const contextPath = join(root, 'context.json');
  await writeFile(
    contextPath,
    JSON.stringify({
      agent: 'test-writer',
      config: { target: { outputPath: targetRoot } },
    }),
    'utf-8',
  );
  return contextPath;
}

describe('output-artifact-tracker snapshotOutputFiles & detectOutputFiles', () => {
  it('skips Cargo target/ and managed dependency/cache dirs while preserving legitimate src/target/ directories', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-artifact-tracker-'));
    tempDirs.push(root);
    const targetRoot = join(root, 'project');

    // Rust workspace root: Cargo.toml + target/ (build artifacts — must be excluded)
    await mkdir(join(targetRoot, 'target', 'debug', 'deps'), { recursive: true });
    await writeFile(join(targetRoot, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf-8');
    await writeFile(join(targetRoot, 'target', 'debug', 'deps', 'demo.rlib'), 'binary', 'utf-8');

    // Always-excluded dirs (.git, node_modules)
    await mkdir(join(targetRoot, '.git', 'objects'), { recursive: true });
    await writeFile(join(targetRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf-8');
    await mkdir(join(targetRoot, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(targetRoot, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};', 'utf-8');

    // Legitimate source directory named `target` WITHOUT sibling Cargo.toml/pom.xml (must be preserved)
    await mkdir(join(targetRoot, 'src', 'target'), { recursive: true });
    await writeFile(join(targetRoot, 'src', 'lib.rs'), 'pub mod target;\n', 'utf-8');
    const sourceTargetFile = join(targetRoot, 'src', 'target', 'foo.rs');
    await writeFile(sourceTargetFile, 'pub fn foo() -> i32 { 1 }\n', 'utf-8');

    const contextPath = await makeTestWriterContext(root, targetRoot);
    const baseline = await snapshotOutputFiles(contextPath);

    const snapshotPaths = [...baseline.keys()];
    expect(snapshotPaths).toContain(join(targetRoot, 'Cargo.toml'));
    expect(snapshotPaths).toContain(join(targetRoot, 'src', 'lib.rs'));
    expect(snapshotPaths).toContain(sourceTargetFile);
    expect(snapshotPaths.some(p => p.includes(`${join(targetRoot, 'target')}`))).toBe(false);
    expect(snapshotPaths.some(p => p.includes('.git'))).toBe(false);
    expect(snapshotPaths.some(p => p.includes('node_modules'))).toBe(false);

    // Modifying src/target/foo.rs IS detected; writing into Cargo target/ is NOT detected
    await writeFile(sourceTargetFile, 'pub fn foo() -> i32 { 2 }\n', 'utf-8');
    await writeFile(join(targetRoot, 'target', 'debug', 'deps', 'new.tmp'), 'ephemeral', 'utf-8');

    const changed = await detectOutputFiles(contextPath, baseline);
    expect(changed).toEqual([sourceTargetFile]);
  });

  it('skips Maven target/ when pom.xml is a sibling', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-artifact-maven-'));
    tempDirs.push(root);
    const targetRoot = join(root, 'java-project');

    await mkdir(join(targetRoot, 'target', 'classes'), { recursive: true });
    await mkdir(join(targetRoot, 'src', 'main'), { recursive: true });
    await writeFile(join(targetRoot, 'pom.xml'), '<project/>', 'utf-8');
    await writeFile(join(targetRoot, 'target', 'classes', 'App.class'), 'bytecode', 'utf-8');
    const appJava = join(targetRoot, 'src', 'main', 'App.java');
    await writeFile(appJava, 'class App {}', 'utf-8');

    const contextPath = await makeTestWriterContext(root, targetRoot);
    const snapshot = await snapshotOutputFiles(contextPath);

    expect([...snapshot.keys()]).toContain(appJava);
    expect([...snapshot.keys()].some(p => p.includes('App.class'))).toBe(false);
  });

  it('gracefully skips transient ENOENT entries disappearing mid-scan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-artifact-enoent-'));
    tempDirs.push(root);
    const targetRoot = join(root, 'target-repo');
    await mkdir(join(targetRoot, 'src'), { recursive: true });
    const stableFile = join(targetRoot, 'src', 'stable.rs');
    const vanishedFile = join(targetRoot, 'src', 'vanished.tmp');
    await writeFile(stableFile, 'pub fn ok() {}\n', 'utf-8');
    await writeFile(vanishedFile, 'temp', 'utf-8');

    // Create a context listing both an existing file and a disappearing/missing file,
    // plus test directory traversal where a file is deleted concurrently.
    const contextPath = await makeTestWriterContext(root, targetRoot);

    // Delete vanishedFile concurrently during snapshot via a race simulation:
    // Also test a dangling symlink / removed file path directly in targetFiles.
    await rm(vanishedFile);
    const snapshot = await snapshotOutputFiles(contextPath);
    expect([...snapshot.keys()]).toEqual([stableFile]);

    // Direct targetFiles scope containing a missing file should not throw ENOENT
    const missingFileContext = join(root, 'migrator-context.json');
    await writeFile(
      missingFileContext,
      JSON.stringify({
        agent: 'code-migrator',
        config: { target: { outputPath: targetRoot } },
        payload: { targetFiles: ['src/stable.rs', 'src/does-not-exist.rs'] },
      }),
      'utf-8',
    );
    const scopedSnapshot = await snapshotOutputFiles(missingFileContext);
    expect([...scopedSnapshot.keys()]).toEqual([stableFile]);
  });

  it('tolerates ENOENT raised mid-stat during recursive directory scan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-artifact-midstat-'));
    tempDirs.push(root);
    const targetRoot = join(root, 'repo');
    await mkdir(join(targetRoot, 'src'), { recursive: true });
    const stableFile = join(targetRoot, 'src', 'a.rs');
    const fleetingFile = join(targetRoot, 'src', 'b.tmp');
    await writeFile(stableFile, 'fn a() {}', 'utf-8');
    await writeFile(fleetingFile, 'tmp', 'utf-8');

    const contextPath = await makeTestWriterContext(root, targetRoot);

    // Delete fleetingFile in parallel with multiple snapshot scans to ensure ENOENT never throws
    const results = await Promise.all([
      snapshotOutputFiles(contextPath),
      rm(fleetingFile, { force: true }).then(() => snapshotOutputFiles(contextPath)),
    ]);

    for (const snap of results) {
      expect(snap.has(stableFile)).toBe(true);
    }
  });

  it('scopes idiomatic-refactorer snapshots to payload.task.files and attributes only declared inside-root test outputs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-artifact-refactor-'));
    tempDirs.push(root);
    const targetRoot = join(root, 'workspace');
    await mkdir(join(targetRoot, 'src'), { recursive: true });
    await mkdir(join(targetRoot, 'tests'), { recursive: true });

    const targetA = join(targetRoot, 'src', 'a.ts');
    const targetB = join(targetRoot, 'src', 'b.ts');
    const declaredTest = join(targetRoot, 'tests', 'a.test.ts');
    const undeclaredTest = join(targetRoot, 'tests', 'other.test.ts');
    await writeFile(targetA, 'export const a = 1;\n', 'utf-8');
    await writeFile(targetB, 'export const b = 1;\n', 'utf-8');
    await writeFile(declaredTest, 'export const t = 1;\n', 'utf-8');
    await writeFile(undeclaredTest, 'export const o = 1;\n', 'utf-8');

    const refactorCtx = join(root, 'refactor-ctx.json');
    await writeFile(
      refactorCtx,
      JSON.stringify({
        agent: 'idiomatic-refactorer',
        config: { target: { outputPath: targetRoot } },
        payload: { task: { files: ['src/a.ts', '../escape.ts'] } },
      }),
      'utf-8',
    );
    const baseline = await snapshotOutputFiles(refactorCtx, root);
    expect([...baseline.keys()]).toEqual([targetA]);

    await writeFile(targetA, 'export const a = 2;\n', 'utf-8');
    await writeFile(targetB, 'export const b = 2;\n', 'utf-8');
    expect(await detectOutputFiles(refactorCtx, baseline, root)).toEqual([targetA]);

    // attributeDeclaredTestOutputs keeps only declared inside-root changed files for test-writer
    const twCtx = await makeTestWriterContext(root, targetRoot);
    const twStdout = '```aamf-json\n' + JSON.stringify({
      status: 'completed',
      outputFiles: ['tests/a.test.ts', '../outside.test.ts', 'tests/missing.test.ts'],
    }) + '\n```';
    const attributed = await attributeDeclaredTestOutputs(
      twCtx,
      'test-writer',
      twStdout,
      [declaredTest, undeclaredTest],
      root,
    );
    expect(attributed).toEqual([declaredTest]);
    // Non-test-writer agents pass changedFiles through unchanged
    expect(
      await attributeDeclaredTestOutputs(twCtx, 'code-migrator', twStdout, [declaredTest, undeclaredTest], root),
    ).toEqual([declaredTest, undeclaredTest]);
  });

  it('parses Retry-After structured data, compound durations, HTTP dates, transient errors, and token usage aliases', () => {
    const fixedNow = () => Date.UTC(2026, 0, 1, 12, 0, 0);

    // readNumericField
    expect(readNumericField({ a: 'nope', b: 42 }, ['a', 'b'])).toBe(42);
    expect(readNumericField({ a: 'nope' }, ['a'])).toBeUndefined();

    // parseRetryAfterMs across structured fields
    expect(parseRetryAfterMs({ data: { retryAfterMs: 1500.4 } })).toBe(1500);
    expect(parseRetryAfterMs({ data: { retry_after_ms: ' 2500 ' } })).toBe(2500);
    expect(parseRetryAfterMs({ data: { retryAfter: 12 } })).toBe(12_000);
    expect(parseRetryAfterMs({ data: { retry_after: '30' } })).toBe(30_000);
    expect(parseRetryAfterMs({ data: { retry_after: '2 minutes' } })).toBe(120_000);
    expect(
      parseRetryAfterMs({
        data: { retryAfter: new Date(fixedNow() + 45_000).toUTCString() },
        now: fixedNow,
      }),
    ).toBe(45_000);
    expect(
      parseRetryAfterMs({
        text: 'Quota hit — please try again in 1 hour and 30 minutes.',
        now: fixedNow,
      }),
    ).toBe(5_400_000);
    expect(parseRetryAfterMs({ text: 'unrelated error' })).toBeUndefined();
    expect(parseRetryAfterMs({})).toBeUndefined();

    // classifyTransientFailure / isRateLimitErrorText / isTransportErrorText
    expect(isRateLimitErrorText('HTTP 429 rate limit exceeded')).toBe(true);
    expect(isTransportErrorText('HTTP 429 rate limit exceeded')).toBe(false);
    expect(isTransportErrorText('upstream connection_error: deadline exceeded')).toBe(true);
    expect(classifyTransientFailure({ errorType: 'connection_error' })).toBe('transport');
    expect(classifyTransientFailure({ text: 'deadline exceeded while calling API' })).toBe('transport');
    expect(classifyTransientFailure({ statusCode: 429 })).toBe('rate-limit');
    expect(classifyTransientFailure({ text: 'normal compile error' })).toBeUndefined();

    // extractTokenUsageFields / hasMeaningfulTokenUsage / normalizeStructuredTokenUsage
    expect(extractTokenUsageFields(undefined)).toBeUndefined();
    expect(extractTokenUsageFields({ prompt_tokens: 100 })).toBeUndefined();
    expect(
      extractTokenUsageFields({ prompt_tokens: 100, completion_tokens: 40, cache_read_input_tokens: 25 }),
    ).toEqual({ input: 100, output: 40, cachedInput: 25 });
    expect(hasMeaningfulTokenUsage(null)).toBe(false);
    expect(hasMeaningfulTokenUsage({ input: 0, output: 0 })).toBe(false);
    expect(hasMeaningfulTokenUsage({ input: 0, output: 0, cachedInput: 10 })).toBe(true);
    expect(normalizeStructuredTokenUsage(null)).toBeNull();
    expect(normalizeStructuredTokenUsage({ prompt: 50 })).toBeNull();
    expect(normalizeStructuredTokenUsage({ prompt: 50, completion: 20, cachedInput: 5 })).toEqual({
      input: 50,
      output: 20,
      cachedInput: 5,
    });
  });

  it('writeAgentLog writes only .events.jsonl (plus .stderr.log only if stderr is non-empty) when events exist, and .log otherwise', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-agent-log-'));
    tempDirs.push(root);

    // 1. With events and empty stderr -> ONLY .events.jsonl
    await writeAgentLog(root, 'code-migrator', 'task-1', 'raw stdout', '   \n', 'inv-1', [
      { type: 'session.start', data: { reasoningEffort: 'high' } },
    ]);
    const files1 = await readdir(join(root, 'code-migrator', 'task-1'));
    expect(files1).toHaveLength(1);
    expect(files1[0]).toMatch(/^inv-1-.*\.events\.jsonl$/);

    // 2. With events and non-empty stderr -> .events.jsonl + .stderr.log (no .log duplicate)
    await writeAgentLog(root, 'code-migrator', 'task-2', 'raw stdout', 'warning stderr', 'inv-2', [
      { type: 'session.start', data: {} },
    ]);
    const files2 = (await readdir(join(root, 'code-migrator', 'task-2'))).sort();
    expect(files2).toHaveLength(2);
    expect(files2.some(f => f.endsWith('.events.jsonl'))).toBe(true);
    expect(files2.some(f => f.endsWith('.stderr.log'))).toBe(true);
    expect(files2.some(f => f.endsWith('.log') && !f.endsWith('.stderr.log'))).toBe(false);
    const stderrFile = files2.find(f => f.endsWith('.stderr.log'))!;
    expect(await readFile(join(root, 'code-migrator', 'task-2', stderrFile), 'utf-8')).toBe('warning stderr');

    // 3. Without events -> legacy .log
    await writeAgentLog(root, 'code-migrator', 'task-3', 'plain stdout', 'plain stderr', 'inv-3');
    const files3 = await readdir(join(root, 'code-migrator', 'task-3'));
    expect(files3).toHaveLength(1);
    expect(files3[0]).toMatch(/^inv-3-.*\.log$/);
  });

  it('parseCopilotJsonl extracts turnCount, toolCallCount, toolCallsByName, toolOutputBytes, filesModifiedCount, effectiveEffort, and contextTier', () => {
    const lines = [
      JSON.stringify({ type: 'session.start', data: { reasoningEffort: 'xhigh', contextTier: 'long_context' } }),
      JSON.stringify({ type: 'assistant.turn_start', data: { turnId: '1' } }),
      JSON.stringify({ type: 'tool.execution_start', data: { toolName: 'view', toolCallId: 'tc-1' } }),
      JSON.stringify({ type: 'tool.execution_complete', data: { toolName: 'view', toolCallId: 'tc-1', success: true, result: { content: 'hello world' } } }),
      JSON.stringify({ type: 'assistant.turn_start', data: { turnId: '2' } }),
      JSON.stringify({ type: 'tool.execution_start', data: { toolName: 'edit', toolCallId: 'tc-2' } }),
      JSON.stringify({ type: 'tool.execution_complete', data: { toolName: 'edit', toolCallId: 'tc-2', success: true, result: { content: 'ok' } } }),
      JSON.stringify({
        type: 'result',
        exitCode: 0,
        usage: {
          codeChanges: { linesAdded: 10, linesRemoved: 2, filesModified: ['src/a.rs', 'src/b.rs'] },
        },
      }),
    ].join('\n');

    const parsed = parseCopilotJsonl(lines);
    expect(parsed.turnCount).toBe(2);
    expect(parsed.toolCallCount).toBe(2);
    expect(parsed.toolCallsByName).toEqual({ view: 1, edit: 1 });
    expect(parsed.toolOutputBytes).toBe(Buffer.byteLength('hello world', 'utf-8') + Buffer.byteLength('ok', 'utf-8'));
    expect(parsed.filesModifiedCount).toBe(2);
    expect(parsed.effectiveEffort).toBe('xhigh');
    expect(parsed.contextTier).toBe('long_context');

    // Fallback to model.call_start when assistant.turn_start is absent
    const fallbackLines = [
      JSON.stringify({ type: 'model.call_start', data: {} }),
      JSON.stringify({ type: 'model.call_start', data: {} }),
      JSON.stringify({ type: 'model.call_start', data: {} }),
    ].join('\n');
    expect(parseCopilotJsonl(fallbackLines).turnCount).toBe(3);
  });

  it('parseCopilotJsonl resolves toolName via toolCallId, falls back to detailedContent, and tolerates malformed/partial events', () => {
    const lines = [
      JSON.stringify({ type: 'session.start', data: null }),
      JSON.stringify({ type: 'tool.execution_start', data: { toolCallId: 'call-1', toolName: 'bash' } }),
      // Real Copilot CLI omits toolName on tool.execution_complete and may populate detailedContent
      JSON.stringify({
        type: 'tool.execution_complete',
        data: { toolCallId: 'call-1', success: true, result: { content: '', detailedContent: 'detailed-output' } },
      }),
      JSON.stringify({ type: 'tool.execution_complete', data: [] }),
      '{"type":"assistant.message","truncated',
    ].join('\n');

    const parsed = parseCopilotJsonl(lines);
    expect(parsed.toolCallCount).toBe(1);
    expect(parsed.toolCallsByName).toEqual({ bash: 1 });
    expect(parsed.toolOutputBytes).toBe(Buffer.byteLength('detailed-output', 'utf-8'));

    // Empty stdout should cleanly yield zero telemetry
    const empty = parseCopilotJsonl('');
    expect(empty.turnCount).toBe(0);
    expect(empty.toolCallCount).toBe(0);
    expect(empty.toolCallsByName).toEqual({});
    expect(empty.toolOutputBytes).toBe(0);
  });
});
