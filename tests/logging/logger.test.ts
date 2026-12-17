import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Logger } from '../../src/logging/logger.js';

describe('Logger', () => {
  let tempDir: string;
  let logDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-logger-test-'));
    logDir = join(tempDir, 'logs');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('should create migration.log on first log and flush', async () => {
    const logger = new Logger({ logDir, level: 'info', console: false });
    logger.info('hello');
    await logger.flush();

    const logPath = join(logDir, 'migration.log');
    const content = await readFile(logPath, 'utf-8');
    const entry = JSON.parse(content.trim());
    expect(entry.level).toBe('info');
    expect(entry.message).toBe('hello');
  });

  it('should filter messages below configured level', async () => {
    const logger = new Logger({ logDir, level: 'warn', console: false });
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
    const logger = new Logger({ logDir, level: 'info', console: false });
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
    const logger = new Logger({ logDir, level: 'info', console: false });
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
    const logger = new Logger({ logDir, level: 'info', console: false });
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
    const logger = new Logger({ logDir, level: 'info', console: false });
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
    const logger = new Logger({ logDir, level: 'info', console: false });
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
});
