import { execFile } from 'node:child_process';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeBackendAdapter, CopilotBackendAdapter, ReplayBackendAdapter } from '../../src/agents/backends.js';
import { withCopilotUsageReceipt } from '@cadre-dev/framework/runtime';

describe('Copilot usage receipt confinement', () => {
  let base: string;
  beforeEach(async () => { base = await mkdtemp(join(process.cwd(), '.test-usage-receipt-')); });
  afterEach(async () => { await rm(base, { recursive: true, force: true }); });

  it('isolates overlapping calls, accepts in-place and atomic writes and cleans both roots', async () => {
    const result = await withCopilotUsageReceipt(async (first) => {
      expect(dirname(first.path)).toBe(first.writableRoot);
      expect(dirname(first.writableRoot)).not.toBe(base);
      expect((await lstat(first.writableRoot)).mode & 0o777).toBe(0o700);
      expect((await lstat(first.path)).mode & 0o777).toBe(0o600);
      return withCopilotUsageReceipt(async (second) => {
        expect(dirname(first.writableRoot)).not.toBe(dirname(second.writableRoot));
        await writeFile(first.path, 'first');
        const replacement = join(second.writableRoot, 'replacement');
        await writeFile(replacement, 'second');
        await rename(replacement, second.path);
        return Promise.all([first.read(), second.read(), first.read()]);
      }, base);
    }, base);
    expect(result).toEqual(['first', 'second', 'first']);
    expect(await readdir(base)).toEqual([]);
  });

  it.each(['symlink', 'hardlink', 'directory', 'oversized', 'missing', 'empty'])('rejects a %s receipt', async (kind) => {
    const other = join(base, 'marker');
    await writeFile(other, 'not a receipt');
    const result = await withCopilotUsageReceipt(async (file) => {
      if (kind === 'oversized') await truncate(file.path, 16 * 1024 * 1024);
      else if (kind !== 'empty') {
        await unlink(file.path);
        if (kind === 'symlink') await symlink(other, file.path);
        if (kind === 'hardlink') await link(other, file.path);
        if (kind === 'directory') {
          await mkdir(file.path);
          await symlink(other, join(file.path, 'nested'));
        }
      }
      return file.read();
    }, base);
    expect(result).toBeUndefined();
    expect(await readFile(other, 'utf8')).toBe('not a receipt');
    expect(await readdir(base)).toEqual(['marker']);
  });

  it.skipIf(process.platform === 'win32')('does not open a FIFO for blocking reads', async () => {
    await withCopilotUsageReceipt(async (file) => {
      await unlink(file.path);
      await promisify(execFile)('mkfifo', [file.path]);
      expect(await file.read()).toBeUndefined();
    }, base);
  });

  it.each(['link', 'directory'])('does not trust a replacement root (%s)', async (kind) => {
    const other = join(base, 'other');
    await mkdir(other);
    await writeFile(join(other, 'usage.json'), 'not a receipt');
    await withCopilotUsageReceipt(async (file) => {
      await rename(file.writableRoot, join(dirname(file.writableRoot), 'original'));
      if (kind === 'link') await symlink(other, file.writableRoot);
      else {
        await mkdir(file.writableRoot);
        await writeFile(file.path, 'unexpected parent');
      }
      expect(await file.read()).toBeUndefined();
    }, base);
    expect(await readFile(join(other, 'usage.json'), 'utf8')).toBe('not a receipt');
    expect(await readdir(base)).toEqual(['other']);
  });

  it('removes private files even when the child throws before collection', async () => {
    const marker = join(base, 'marker');
    await writeFile(marker, 'outside', { mode: 0o400 });
    await expect(withCopilotUsageReceipt(async (file) => {
      await writeFile(file.path, 'aborted');
      const nested = join(file.writableRoot, 'inaccessible');
      await mkdir(nested);
      await symlink(marker, join(nested, 'symlink'));
      await link(marker, join(nested, 'hardlink'));
      await chmod(nested, 0);
      await chmod(file.writableRoot, 0);
      throw new Error('child failed');
    }, base)).rejects.toThrow('child failed');
    expect(await readdir(base)).toEqual(['marker']);
    expect((await lstat(marker)).mode & 0o777).toBe(0o400);
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')('surfaces host permission errors rather than treating them as missing receipts', async () => {
    await expect(withCopilotUsageReceipt(async (file) => {
      await writeFile(file.path, 'provider data');
      await chmod(file.path, 0);
      return file.read();
    }, base)).rejects.toMatchObject({ code: 'EACCES' });
    expect(await readdir(base)).toEqual([]);
  });
});

describe('provider usage quality and attribution', () => {
  const copilot = new CopilotBackendAdapter();
  const claude = new ClaudeCodeBackendAdapter();
  const replay = new ReplayBackendAdapter();
  const terminal = JSON.stringify({ type: 'result', exitCode: 0, usage: { inputTokens: 7, outputTokens: 2 } });

  it('does not infer coverage from normalized zeros or incomplete model partitions', () => {
    expect(copilot.parseOutput(terminal, '', 0).counters).toEqual({ input: true, output: true, read: false, write: false });
    expect(copilot.parseOutput(JSON.stringify({ type: 'result', usage: {
      inputTokens: 7, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0,
    } }), '', 0).counters).toMatchObject({ read: true, write: true });
    expect(copilot.parseOutput('', '', 1, JSON.stringify({ modelMetrics: {
      a: { usage: { inputTokens: 7, outputTokens: 2, cacheReadTokens: 3 } },
      b: { usage: { inputTokens: 8, outputTokens: 4 } },
    } })).counters).toMatchObject({ read: false, write: false });
    expect(claude.parseOutput(JSON.stringify({ usage: {
      input_tokens: 7, output_tokens: 2, cache_read_input_tokens: 0,
    } }), '', 0).counters).toMatchObject({ read: true, write: false });
    expect(copilot.parseOutput([
      JSON.stringify({ type: 'session.start', data: { copilotVersion: '1.0.128' } }), terminal,
    ].join('\n'), '', 0).cliVersion).toBe('1.0.128');
  });

  it('prefers one cumulative receipt to overlapping JSONL, including on failed exits', () => {
    const stream = JSON.stringify({ type: 'assistant.message', data: { messageId: 'm', content: 'part', outputTokens: 2 } });
    const receipt = JSON.stringify({
      currentModel: 'b',
      modelMetrics: {
        a: { usage: { inputTokens: 100, cacheReadTokens: 80, cacheWriteTokens: 10, outputTokens: 5 } },
        b: { usage: { inputTokens: 20, outputTokens: 3 } },
      },
    });
    expect(copilot.parseOutput(stream, 'failed', 1, receipt, 'requested')).toMatchObject({
      success: false, model: 'b', usageStatus: 'complete',
      usage: { inputTokens: 120, cachedTokens: 80, cacheWriteTokens: 10, outputTokens: 8 },
      usageByModel: { a: { input: 100, cachedInput: 80, cacheWriteInput: 10, output: 5 }, b: { input: 20, output: 3 } },
    });
  });

  it('falls back to complete terminal usage when the receipt is malformed, absent or partial', () => {
    const partial = JSON.stringify({ modelMetrics: { requested: { usage: { outputTokens: 1 } } } });
    for (const receipt of [undefined, '{', '{}', partial]) {
      expect(copilot.parseOutput(terminal, '', 0, receipt, 'requested')).toMatchObject({
        model: 'requested', usageStatus: 'complete', usage: { inputTokens: 7, outputTokens: 2 },
      });
    }
  });

  it('does not call a contradictory terminal total complete or lose the higher observed output', () => {
    const observed = JSON.stringify({ modelMetrics: { a: { usage: { outputTokens: 17 } } } });
    const result = copilot.parseOutput(terminal, '', 0, observed);
    expect(result.usageStatus).toBe('partial');
    expect(result.usage.inputTokens).toBeGreaterThanOrEqual(7);
    expect(result.usage.outputTokens).toBeGreaterThanOrEqual(17);
  });

  it('enriches a matching unsplit receipt with model counters from the stream without adding usage', () => {
    const stream = [
      JSON.stringify({ type: 'assistant.usage', data: { apiCallId: 'call', model: 'observed', inputTokens: 7, outputTokens: 2 } }),
      terminal,
    ].join('\n');
    const aggregateReceipt = JSON.stringify({ tokenDetails: { input: { tokenCount: 7 }, output: { tokenCount: 2 } } });
    expect(copilot.parseOutput(stream, '', 0, aggregateReceipt, 'requested')).toMatchObject({
      usageStatus: 'complete', usage: { inputTokens: 7, outputTokens: 2 },
      usageByModel: { observed: { input: 7, output: 2 } },
    });
  });

  it('distinguishes partial output evidence, absent usage, and an explicitly reported zero', () => {
    const partial = JSON.stringify({ type: 'assistant.message', data: { messageId: 'm', content: 'part', outputTokens: 9 } });
    expect(copilot.parseOutput(partial, '', 1)).toMatchObject({
      success: false, usageStatus: 'partial', usage: { inputTokens: 0, outputTokens: 9 },
    });
    expect(copilot.parseOutput('plain', '', 0).usageStatus).toBe('unavailable');
    expect(claude.parseOutput(JSON.stringify({ result: 'ok', usage: {} }), '', 0).usageStatus).toBe('unavailable');
    expect(claude.parseOutput(JSON.stringify({ result: 'ok', usage: { input_tokens: 0, output_tokens: 0 } }), '', 0)
      .usageStatus).toBe('complete');
  });

  it('preserves Claude inclusive input and reported model on error envelopes', () => {
    expect(claude.parseOutput(JSON.stringify({
      is_error: true, result: 'failed', model: 'actual',
      usage: { input_tokens: 3, cache_read_input_tokens: 12, cache_creation_input_tokens: 5, output_tokens: 7 },
      modelUsage: {
        actual: { inputTokens: 2, cacheReadInputTokens: 10, cacheCreationInputTokens: 4, outputTokens: 4 },
        other: { inputTokens: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 1, outputTokens: 3 },
      },
    }), '', 1, undefined, 'requested')).toMatchObject({
      success: false, model: 'actual', usageStatus: 'complete',
      usage: { inputTokens: 20, cachedTokens: 12, cacheWriteTokens: 5, outputTokens: 7 },
      usageByModel: {
        actual: { input: 16, cachedInput: 10, cacheWriteInput: 4, output: 4 },
        other: { input: 4, cachedInput: 2, cacheWriteInput: 1, output: 3 },
      },
    });
    expect(claude.parseOutput('{"result":"ok"}', '', 0, undefined, 'requested').model).toBe('requested');
  });

  it('preserves replay quality and discards unreconciled model splits', () => {
    const fixture = {
      textContent: 'replay', model: 'original', usageStatus: 'partial',
      usage: { inputTokens: 100, cachedTokens: 40, cacheWriteTokens: 10, outputTokens: 3 },
      usageByModel: { original: { input: 100, cachedInput: 40, cacheWriteInput: 10, output: 3 } },
    };
    expect(replay.parseOutput(JSON.stringify(fixture), '', 0)).toMatchObject(fixture);
    const inconsistent = { ...fixture, usageByModel: { original: { input: 100, cachedInput: 50, output: 3 } } };
    expect(replay.parseOutput(JSON.stringify(inconsistent), '', 0).usageByModel).toBeUndefined();
    expect(replay.parseOutput('plain replay', '', 0, undefined, 'requested')).toMatchObject({
      model: 'requested', usageStatus: 'unavailable',
    });
    // Schema-invalid JSON replay fixture falls through cleanly to raw text replay
    const badFixture = JSON.stringify({ textContent: 123, usage: { inputTokens: 'bad' } });
    expect(replay.parseOutput(badFixture, '', 0, undefined, 'requested')).toMatchObject({
      success: true, textContent: badFixture, usageStatus: 'unavailable', model: 'requested',
    });
  });
});
