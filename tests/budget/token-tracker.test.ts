import { describe, it, expect } from 'vitest';
import { TokenTracker } from '../../src/budget/token-tracker.js';

describe('TokenTracker', () => {
  it('should track total token usage', () => {
    const tracker = new TokenTracker();
    tracker.record('agent-a', 1, 1000);
    tracker.record('agent-b', 1, 2000);
    expect(tracker.getTotal()).toBe(3000);
  });

  it('should track usage by agent', () => {
    const tracker = new TokenTracker();
    tracker.record('agent-a', 1, 1000);
    tracker.record('agent-a', 2, 500);
    tracker.record('agent-b', 1, 2000);
    
    const byAgent = tracker.getByAgent();
    expect(byAgent['agent-a']).toBe(1500);
    expect(byAgent['agent-b']).toBe(2000);
  });

  it('should track usage by phase', () => {
    const tracker = new TokenTracker();
    tracker.record('agent-a', 1, 1000);
    tracker.record('agent-b', 1, 2000);
    tracker.record('agent-a', 2, 500);
    
    const byPhase = tracker.getByPhase();
    expect(byPhase[1]).toBe(3000);
    expect(byPhase[2]).toBe(500);
  });

  it('should check budget threshold', () => {
    const tracker = new TokenTracker();
    tracker.record('agent', 1, 7000);
    
    expect(tracker.checkThreshold(10000)).toBe('ok');
    expect(tracker.checkThreshold(8000)).toBe('warning'); // 87.5%
    expect(tracker.checkThreshold(5000)).toBe('exceeded');
  });

  it('should serialize for checkpoint', () => {
    const tracker = new TokenTracker();
    tracker.record('agent-a', 1, 1000);
    tracker.record('agent-b', 2, 2000);
    
    const data = tracker.toCheckpointData();
    expect(data.total).toBe(3000);
    expect(data.byAgent['agent-a']).toBe(1000);
    expect(data.byPhase[2]).toBe(2000);
  });

  it('should restore from checkpoint', () => {
    const tracker = new TokenTracker();
    tracker.loadFromCheckpoint({
      total: 5000,
      byPhase: { 1: 2000, 2: 3000 },
      byAgent: { 'agent-a': 5000 },
    });
    
    expect(tracker.getTotal()).toBe(5000);
    expect(tracker.getByAgent()['agent-a']).toBe(5000);
  });

  it('should estimate tokens from text', () => {
    const tokens = TokenTracker.estimateTokens('hello world'); // 11 chars → ceil(11/4) = 3
    expect(tokens).toBe(3);
  });

  it('should track cached input tokens', () => {
    const tracker = new TokenTracker();
    tracker.record('agent-a', 1, 1000, 500);
    tracker.record('agent-b', 1, 2000, 300);
    expect(tracker.getCachedInput()).toBe(800);
  });

  it('should return zero cached input when none recorded', () => {
    const tracker = new TokenTracker();
    tracker.record('agent-a', 1, 1000);
    expect(tracker.getCachedInput()).toBe(0);
  });

  it('should not affect total tokens when cachedInput is provided', () => {
    const tracker = new TokenTracker();
    tracker.record('agent-a', 1, 1000, 500);
    expect(tracker.getTotal()).toBe(1000);
  });

  it('should accumulate on top of restored checkpoint data', () => {
    const tracker = new TokenTracker();
    tracker.loadFromCheckpoint({
      total: 5000,
      byPhase: { 1: 2000, 2: 3000 },
      byAgent: { 'agent-a': 3000, 'agent-b': 2000 },
    });

    // Record additional tokens
    tracker.record('agent-a', 2, 1000);
    tracker.record('agent-c', 3, 500);

    expect(tracker.getTotal()).toBe(6500);
    expect(tracker.getByAgent()['agent-a']).toBe(4000);
    expect(tracker.getByAgent()['agent-b']).toBe(2000);
    expect(tracker.getByAgent()['agent-c']).toBe(500);
    expect(tracker.getByPhase()[1]).toBe(2000);
    expect(tracker.getByPhase()[2]).toBe(4000);
    expect(tracker.getByPhase()[3]).toBe(500);
  });

  it('should preserve byTask and cachedInput across checkpoint serialization and restore', () => {
    const tracker = new TokenTracker();
    tracker.record('code-migrator', 4, 1500, 600, 'task-001');
    tracker.record('parity-verifier', 4, 500, 100, 'task-001');
    tracker.record('code-migrator', 4, 900, 200, 'task-002');

    const snapshot = tracker.toCheckpointData();
    expect(snapshot.cachedInput).toBe(900);
    expect(snapshot.byTask).toEqual({ 'task-001': 2000, 'task-002': 900 });

    const restored = new TokenTracker();
    restored.loadFromCheckpoint(snapshot);
    expect(restored.getTotal()).toBe(2900);
    expect(restored.getCachedInput()).toBe(900);
    expect(restored.getByTask()).toEqual({ 'task-001': 2000, 'task-002': 900 });
  });

  it('should treat zero or non-positive budgets safely without dividing by zero', () => {
    const tracker = new TokenTracker();
    tracker.record('agent-a', 1, 1000);

    expect(tracker.checkThreshold(0)).toBe('ok');
    expect(tracker.checkThreshold(-100)).toBe('ok');
    expect(tracker.isWithinBudget(0)).toBe(true);
  });

  it('should reject negative or non-finite token counts', () => {
    const tracker = new TokenTracker();
    expect(() => tracker.record('agent-a', 1, -1)).toThrow(RangeError);
    expect(() => tracker.record('agent-a', 1, Number.NaN)).toThrow(RangeError);
    expect(() => tracker.record('agent-a', 1, 100, -5)).toThrow(RangeError);
  });
});
