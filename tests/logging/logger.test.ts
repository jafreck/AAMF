import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, rm, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Logger, type LoggerOptions } from '../../src/logging/logger.js';
import { DIAGNOSTIC_CLOSED_SEGMENTS, readDiagnosticTail } from '../../src/logging/diagnostic-file.js';

describe('Logger', () => {
  let tempDir: string;
  let logDir: string;
  const owned = (options: LoggerOptions) => {
    const logger = new Logger(options);
    logger.ownRunDiagnostics(logDir, () => ({ runId: 'run', sessionId: 'owner' }));
    return logger;
  };

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-logger-test-'));
    logDir = join(tempDir, 'logs');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('should create migration.log on first log and flush', async () => {
    const logger = owned({ logDir, level: 'info', console: false });
    logger.info('hello');
    await logger.flush();

    const logPath = join(logDir, 'migration.log');
    const content = await readFile(logPath, 'utf-8');
    const entry = JSON.parse(content.trim());
    expect(entry.level).toBe('info');
    expect(entry.message).toBe('hello');
  });

  it('should filter messages below configured level', async () => {
    const logger = owned({ logDir, level: 'info', fileLevel: 'warn', console: false });
    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');
    await logger.flush();

    const logPath = join(logDir, 'migration.log');
    const content = await readFile(logPath, 'utf-8');
    const lines = content.trim().split('\n');
    expect(lines).toHaveLength(2);

    const levels = lines.map(l => JSON.parse(l).level);
    expect(levels).toEqual(['warn', 'error']);
  });

  it('should produce log entries with correct structure', async () => {
    const logger = owned({ logDir, level: 'info', console: false });
    logger.info('structured');
    await logger.flush();

    const logPath = join(logDir, 'migration.log');
    const content = await readFile(logPath, 'utf-8');
    const entry = JSON.parse(content.trim());

    expect(entry).toHaveProperty('timestamp');
    expect(entry).toHaveProperty('level');
    expect(entry).toHaveProperty('source');
    expect(entry).toHaveProperty('message');
    // timestamp should be ISO format
    expect(() => new Date(entry.timestamp)).not.toThrow();
    expect(entry.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('should preserve structured operational data and omit absent data', async () => {
    const logger = owned({ logDir, level: 'info', console: false });
    logger.info('with context', { phase: 4, taskId: 'task-001', runId: 'run-1', invocationId: 'inv-2', agent: 'implementer', attempt: 3 });
    logger.info('no context');
    await logger.flush();

    const logPath = join(logDir, 'migration.log');
    const content = await readFile(logPath, 'utf-8');
    const entries = content.trim().split('\n').map((line) => JSON.parse(line));
    expect(entries[0].data).toEqual({ phase: 4, taskId: 'task-001', runId: 'run-1', invocationId: 'inv-2', agent: 'implementer', attempt: 3 });
    expect(entries[1]).not.toHaveProperty('data');
  });

  it('should create a child logger that inherits config', async () => {
    const logger = owned({ logDir, level: 'info', console: false });
    const child = logger.child('agent-x');
    child.info('child message');
    await child.flush();

    const logPath = join(logDir, 'migration.log');
    const content = await readFile(logPath, 'utf-8');
    const entry = JSON.parse(content.trim());

    expect(entry.source).toBe('agent-x');
  });

  it('should create separate agent log file via writeAgentLog', async () => {
    const logger = new Logger({ logDir, level: 'info', console: false });
    await logger.writeAgentLog('code-migrator', 'task-001', 'agent output content');

    const files = await readdir(logDir);
    const agentLog = files.find(f => f.startsWith('code-migrator-task-001-') && f.endsWith('.log'));
    expect(agentLog).toBeDefined();

    const content = await readFile(join(logDir, agentLog!), 'utf-8');
    expect(content).toBe('agent output content');
  });

  it('should flush all pending writes', async () => {
    const logger = owned({ logDir, level: 'info', console: false });
    for (let i = 0; i < 5; i++) {
      logger.info(`message-${i}`);
    }
    await logger.flush();

    const logPath = join(logDir, 'migration.log');
    const content = await readFile(logPath, 'utf-8');
    const lines = content.trim().split('\n');
    expect(lines).toHaveLength(5);
    for (let i = 0; i < 5; i++) {
      expect(JSON.parse(lines[i]!).message).toBe(`message-${i}`);
    }
  });

  it('should not call console.log when console is disabled', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const logger = new Logger({ logDir, level: 'info', console: false });
      logger.info('silent');
      await logger.flush();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('should serialize parent and child writes and flush them together', async () => {
    const logger = owned({ logDir, level: 'info', console: false });
    const child = logger.child('child-source');
    logger.info('parent');
    child.info('child');
    logger.info('after child');
    await child.flush();

    const content = await readFile(join(logDir, 'migration.log'), 'utf-8');
    expect(content.trim().split('\n').map((line) => JSON.parse(line))).toMatchObject([
      { source: 'runtime', message: 'parent' },
      { source: 'child-source', message: 'child' },
      { source: 'runtime', message: 'after child' },
    ]);
  });

  it('should include the operational source and message in console output', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const logger = new Logger({ logDir, level: 'info', console: true });
      logger.child('stage-0').info('operational message');
      await logger.flush();

      expect(spy).toHaveBeenCalledTimes(1);
      const output = spy.mock.calls[0]![0] as string;
      expect(output).toContain('stage-0');
      expect(output).toContain('operational message');
    } finally {
      spy.mockRestore();
    }
  });

  // ─── writeAgentLog with invocationId ───────────────────────────────────────

  it('should include invocationId in agent log filename when provided', async () => {
    const logger = new Logger({ logDir, level: 'info', console: false });
    await logger.writeAgentLog('code-migrator', 'task-001', 'log content', 'inv-abc');

    const files = await readdir(logDir);
    const agentLog = files.find(f => f.includes('inv-abc') && f.endsWith('.log'));
    expect(agentLog).toBeDefined();
    expect(agentLog).toMatch(/^code-migrator-task-001-inv-abc-/);

    const content = await readFile(join(logDir, agentLog!), 'utf-8');
    expect(content).toBe('log content');
  });

  it('should not include invocationId in agent log filename when not provided', async () => {
    const logger = new Logger({ logDir, level: 'info', console: false });
    await logger.writeAgentLog('parity-verifier', 'task-002', 'some output');

    const files = await readdir(logDir);
    const agentLog = files.find(f => f.startsWith('parity-verifier-task-002-') && f.endsWith('.log'));
    expect(agentLog).toBeDefined();
    // Should not contain an invocationId segment — just agent-taskId-timestamp.log
    expect(agentLog).not.toMatch(/inv-/);
  });

  it('reads exact IDs across rotation and exposes bounded search coverage', async () => {
    const logger = new Logger({ logDir, level: 'error', console: false });
    let taskId = 'task-10';
    const detach = logger.ownRunDiagnostics(logDir, () => ({ runId: 'run', sessionId: 'owner', taskId }));
    expect(() => logger.child('child').ownRunDiagnostics(logDir, () => ({}))).toThrow(/already has/);
    const padding = 'a'.repeat(60 * 1024);
    for (let i = 0; i < 204; i++) {
      logger.debug(padding);
      if (i % 6 === 0) await logger.flush();
    }
    taskId = 'task-1';
    logger.debug('retained exact task');
    taskId = 'task-10';
    logger.debug(padding);
    logger.debug('mention task-1 without being that task');
    await detach();
    logger.debug('cannot write without ownership');
    expect((await readdir(logDir)).length).toBe(DIAGNOSTIC_CLOSED_SEGMENTS + 1);
    const tail = await readDiagnosticTail(logDir, { taskId: 'task-1' });
    expect(tail).toMatchObject({ state: 'available', completeWithinRetention: false });
    expect(tail.bytesRead).toBeLessThanOrEqual(tail.byteLimit);
    expect(tail.records.map(record => record.message)).toEqual(['retained exact task']);
  });

  it('reports diagnostic I/O and queue failures directly to stderr', async () => {
    await writeFile(logDir, 'not a directory');
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const logger = owned({ logDir, level: 'error', console: false });
      for (let i = 0; i < 12; i++) logger.debug('a'.repeat(60 * 1024));
      await logger.flush();
      expect(stderr.mock.calls.map(call => call[0])).toEqual(expect.arrayContaining([
        expect.stringContaining('queue byte limit'),
        expect.stringContaining('writer disabled'),
      ]));
      expect(stderr.mock.calls.filter(call => String(call[0]).includes('writer disabled'))).toHaveLength(1);
    } finally {
      stderr.mockRestore();
    }
  });
});
