import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentInvocation, AgentResult } from '../../src/agents/types.js';
import type { RuntimeAgentLauncher } from '../../src/core/runtime.js';
import {
  RecordingAgentLauncher,
  ReplayingAgentLauncher,
  type RecordedInvocationEntry,
} from '../../src/core/replay-backend.js';
import { fileExists } from '../../src/util/fs.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeInvocation(overrides: Partial<AgentInvocation> = {}): AgentInvocation {
  return {
    agent: 'code-migrator',
    contextPath: '/virtual/context.json',
    outputPath: '/virtual/output',
    phase: 4,
    workItemId: 'task-001',
    invocationId: 'inv-1',
    ...overrides,
  };
}

function makeResult(invocation: AgentInvocation, overrides: Partial<AgentResult> = {}): AgentResult {
  return {
    agent: invocation.agent,
    workItemId: invocation.workItemId,
    invocationId: invocation.invocationId,
    exitCode: 0,
    success: true,
    timedOut: false,
    duration: 12,
    stdout: '```aamf-json\n{"status":"completed"}\n```',
    stderr: '',
    tokenUsage: { input: 20, output: 10 },
    outputPath: invocation.outputPath,
    outputExists: true,
    extensions: {
      outputFiles: [],
      outputParsed: true,
      structuredOutput: { status: 'completed' },
    },
    ...overrides,
  };
}

describe('RecordingAgentLauncher & ReplayingAgentLauncher', () => {
  it('records and replays file creation, modification, deletion, and exclusions', async () => {
    const root = await makeTempDir('aamf-replay-');
    const transcriptPath = join(root, 'transcripts', 'run.jsonl');
    const recordTarget = join(root, 'record-target');
    const recordArtifacts = join(root, 'record-artifacts');
    const replayTarget = join(root, 'replay-target');
    const replayArtifacts = join(root, 'replay-artifacts');

    // Seed pre-existing files in both record and replay roots to test modify + delete diffs.
    for (const target of [recordTarget, replayTarget]) {
      await mkdir(join(target, 'src'), { recursive: true });
      await writeFile(join(target, 'src', 'keep.ts'), 'export const v = 1;\n', 'utf-8');
      await writeFile(join(target, 'src', 'obsolete.ts'), 'export const old = true;\n', 'utf-8');
    }

    let initCalled = false;
    const inner: RuntimeAgentLauncher = {
      init: async () => {
        initCalled = true;
      },
      getResolvedPath: () => '/usr/bin:/bin',
      launchAgent: async (invocation) => {
        if (invocation.agent === 'migration-planner') {
          await mkdir(join(recordArtifacts, 'planning'), { recursive: true });
          await mkdir(join(recordArtifacts, 'contexts'), { recursive: true });
          await mkdir(join(recordArtifacts, 'logs'), { recursive: true });
          await writeFile(join(recordArtifacts, 'planning', 'strategy.md'), '# Strategy\n', 'utf-8');
          await writeFile(join(recordArtifacts, 'contexts', 'ignored.json'), '{}', 'utf-8');
          await writeFile(join(recordArtifacts, 'logs', 'ignored.log'), 'log', 'utf-8');
          await writeFile(join(recordArtifacts, 'kb.db'), 'sqlite', 'utf-8');
          return makeResult(invocation, {
            extensions: {
              outputFiles: [join(recordArtifacts, 'planning', 'strategy.md')],
              outputParsed: true,
              structuredOutput: { status: 'completed' },
            },
          });
        }

        // Modify, create, delete in targetRoot + write excluded dirs that must be ignored.
        await mkdir(join(recordTarget, 'dist'), { recursive: true });
        await mkdir(join(recordTarget, 'node_modules', 'pkg'), { recursive: true });
        await writeFile(join(recordTarget, 'dist', 'compiled.js'), 'compiled', 'utf-8');
        await writeFile(join(recordTarget, 'node_modules', 'pkg', 'index.js'), 'dep', 'utf-8');
        await writeFile(join(recordTarget, 'src', 'keep.ts'), 'export const v = 2;\n', 'utf-8');
        await writeFile(join(recordTarget, 'src', 'added.ts'), 'export const added = true;\n', 'utf-8');
        await rm(join(recordTarget, 'src', 'obsolete.ts'));

        return makeResult(invocation, {
          extensions: {
            outputFiles: [join(recordTarget, 'src', 'keep.ts'), join(recordTarget, 'src', 'added.ts')],
            outputParsed: true,
            structuredOutput: { status: 'completed' },
          },
        });
      },
    };

    const recorder = new RecordingAgentLauncher(inner, {
      transcriptPath,
      targetRoot: recordTarget,
      artifactsRoot: recordArtifacts,
    });
    await recorder.init();
    expect(initCalled).toBe(true);
    expect(recorder.getResolvedPath()).toBe('/usr/bin:/bin');

    const inv1 = makeInvocation({ agent: 'migration-planner', phase: 3, workItemId: '', invocationId: 'rec-1' });
    const inv2 = makeInvocation({ agent: 'code-migrator', phase: 4, workItemId: 'task-001', invocationId: 'rec-2' });
    await recorder.launchAgent(inv1);
    await recorder.launchAgent(inv2);

    const lines = (await readFile(transcriptPath, 'utf-8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    const [entry1, entry2] = lines.map(line => JSON.parse(line) as RecordedInvocationEntry);
    expect(entry1!.index).toBe(0);
    expect(entry1!.artifactChanges).toEqual([
      { path: 'planning/strategy.md', action: 'write', content: '# Strategy\n' },
    ]);
    expect(entry1!.targetChanges).toEqual([]);

    expect(entry2!.index).toBe(1);
    expect(entry2!.targetChanges).toEqual([
      { path: 'src/added.ts', action: 'write', content: 'export const added = true;\n' },
      { path: 'src/keep.ts', action: 'write', content: 'export const v = 2;\n' },
      { path: 'src/obsolete.ts', action: 'delete' },
    ]);

    const replayer = new ReplayingAgentLauncher({
      transcriptPath,
      targetRoot: replayTarget,
      artifactsRoot: replayArtifacts,
    });
    await replayer.init();
    expect(replayer.getResolvedPath()).toBeUndefined();
    expect(replayer.replayedCount).toBe(0);

    const replayed1 = await replayer.launchAgent(
      makeInvocation({
        agent: 'migration-planner',
        phase: 3,
        workItemId: '',
        invocationId: 'rep-1',
        outputPath: join(replayArtifacts, 'planning'),
      }),
    );
    expect(replayed1.invocationId).toBe('rep-1');
    expect(replayed1.outputPath).toBe(join(replayArtifacts, 'planning'));
    expect(replayed1.extensions.outputFiles).toEqual([join(replayArtifacts, 'planning', 'strategy.md')]);
    expect(await readFile(join(replayArtifacts, 'planning', 'strategy.md'), 'utf-8')).toBe('# Strategy\n');
    expect(await fileExists(join(replayArtifacts, 'contexts', 'ignored.json'))).toBe(false);
    expect(await fileExists(join(replayArtifacts, 'logs', 'ignored.log'))).toBe(false);
    expect(await fileExists(join(replayArtifacts, 'kb.db'))).toBe(false);

    const replayed2 = await replayer.launchAgent(
      makeInvocation({
        agent: 'code-migrator',
        phase: 4,
        workItemId: 'task-001',
        invocationId: 'rep-2',
        outputPath: replayTarget,
      }),
    );
    expect(replayed2.invocationId).toBe('rep-2');
    expect(replayed2.outputPath).toBe(replayTarget);
    expect(replayed2.extensions.outputFiles).toEqual([
      join(replayTarget, 'src', 'added.ts'),
      join(replayTarget, 'src', 'keep.ts'),
    ]);
    expect(await readFile(join(replayTarget, 'src', 'keep.ts'), 'utf-8')).toBe('export const v = 2;\n');
    expect(await readFile(join(replayTarget, 'src', 'added.ts'), 'utf-8')).toBe('export const added = true;\n');
    expect(await fileExists(join(replayTarget, 'src', 'obsolete.ts'))).toBe(false);
    expect(await fileExists(join(replayTarget, 'dist', 'compiled.js'))).toBe(false);
    expect(replayer.replayedCount).toBe(2);
    expect(() => replayer.assertAllConsumed()).not.toThrow();
  });

  it('replays recorded failures and matches out-of-order parallel work items by key', async () => {
    const root = await makeTempDir('aamf-replay-fail-');
    const transcriptPath = join(root, 'run.jsonl');
    const recordTarget = join(root, 'rec-target');
    const recordArtifacts = join(root, 'rec-artifacts');
    const replayTarget = join(root, 'rep-target');
    const replayArtifacts = join(root, 'rep-artifacts');

    const inner: RuntimeAgentLauncher = {
      init: async () => {},
      getResolvedPath: () => undefined,
      launchAgent: async (invocation) => {
        if (invocation.workItemId === 'task-fail') {
          return makeResult(invocation, {
            success: false,
            exitCode: 1,
            error: 'recorded agent failure',
            outputExists: false,
            extensions: { outputFiles: [], outputParsed: false },
          });
        }
        await mkdir(recordTarget, { recursive: true });
        await writeFile(join(recordTarget, `${invocation.workItemId}.ts`), `export const id = '${invocation.workItemId}';\n`, 'utf-8');
        return makeResult(invocation);
      },
    };

    const recorder = new RecordingAgentLauncher(inner, {
      transcriptPath,
      targetRoot: recordTarget,
      artifactsRoot: recordArtifacts,
    });
    await recorder.init();

    // Launch concurrently to verify serializer prevents diff cross-contamination.
    await Promise.all([
      recorder.launchAgent(makeInvocation({ workItemId: 'task-a' })),
      recorder.launchAgent(makeInvocation({ workItemId: 'task-fail' })),
      recorder.launchAgent(makeInvocation({ workItemId: 'task-b' })),
    ]);

    const replayer = new ReplayingAgentLauncher({
      transcriptPath,
      targetRoot: replayTarget,
      artifactsRoot: replayArtifacts,
    });
    await replayer.init();

    // Replay in reversed order — key matching must resolve each entry cleanly.
    const resB = await replayer.launchAgent(makeInvocation({ workItemId: 'task-b' }));
    const resFail = await replayer.launchAgent(makeInvocation({ workItemId: 'task-fail' }));
    const resA = await replayer.launchAgent(makeInvocation({ workItemId: 'task-a' }));

    expect(resB.success).toBe(true);
    expect(resA.success).toBe(true);
    expect(resFail.success).toBe(false);
    expect(resFail.exitCode).toBe(1);
    expect(resFail.error).toBe('recorded agent failure');
    expect(await readFile(join(replayTarget, 'task-a.ts'), 'utf-8')).toContain('task-a');
    expect(await readFile(join(replayTarget, 'task-b.ts'), 'utf-8')).toContain('task-b');
    expect(replayer.replayedCount).toBe(3);
    expect(() => replayer.assertAllConsumed()).not.toThrow();
  });

  it('throws clear errors on mismatch, transcript exhaustion, unconsumed entries, and malformed JSONL', async () => {
    const root = await makeTempDir('aamf-replay-err-');
    const transcriptPath = join(root, 'run.jsonl');
    const targetRoot = join(root, 'target');
    const artifactsRoot = join(root, 'artifacts');

    const inner: RuntimeAgentLauncher = {
      init: async () => {},
      getResolvedPath: () => undefined,
      launchAgent: async (invocation) => makeResult(invocation),
    };

    const recorder = new RecordingAgentLauncher(inner, { transcriptPath, targetRoot, artifactsRoot });
    await recorder.init();
    await recorder.launchAgent(makeInvocation({ agent: 'knowledge-builder', phase: 2, workItemId: '' }));
    await recorder.launchAgent(makeInvocation({ agent: 'migration-planner', phase: 3, workItemId: '' }));

    const replayer = new ReplayingAgentLauncher({ transcriptPath, targetRoot, artifactsRoot });
    await replayer.init();

    // Mismatch error against next expected entry
    await expect(
      replayer.launchAgent(makeInvocation({ agent: 'code-migrator', phase: 4, workItemId: 'task-999' })),
    ).rejects.toThrow(/Replay transcript mismatch at index 0.*knowledge-builder.*code-migrator/);

    // Consume first entry only → assertAllConsumed should report 1 unconsumed entry
    await replayer.launchAgent(makeInvocation({ agent: 'knowledge-builder', phase: 2, workItemId: '' }));
    expect(() => replayer.assertAllConsumed()).toThrow(/1 unconsumed entry.*migration-planner/);

    // Consume second entry → subsequent call reports transcript exhausted
    await replayer.launchAgent(makeInvocation({ agent: 'migration-planner', phase: 3, workItemId: '' }));
    expect(() => replayer.assertAllConsumed()).not.toThrow();
    await expect(
      replayer.launchAgent(makeInvocation({ agent: 'code-migrator', phase: 4, workItemId: 'task-001' })),
    ).rejects.toThrow(/Replay transcript exhausted.*code-migrator/);

    // Malformed JSONL
    const badPath = join(root, 'bad.jsonl');
    await writeFile(badPath, '{not-valid-json}\n', 'utf-8');
    const badReplayer = new ReplayingAgentLauncher({ transcriptPath: badPath, targetRoot, artifactsRoot });
    await expect(badReplayer.init()).rejects.toThrow(/Invalid JSONL transcript at line 1/);
  });
});
