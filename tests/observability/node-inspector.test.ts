import { describe, expect, it } from 'vitest';
import { formatAgentOutputStream, formatCostUsd } from '../../src/observability/node-inspector.js';

describe('observability/node-inspector', () => {
  it('truncates USD cost cleanly to 2 decimal places without rounding up', () => {
    expect(formatCostUsd(5.4299)).toBe('$5.42');
    expect(formatCostUsd(1.15)).toBe('$1.15');
    expect(formatCostUsd(0.019)).toBe('$0.01');
    expect(formatCostUsd(0.009)).toBe('$0.00');
    expect(formatCostUsd(0)).toBe('$0.00');
    expect(formatCostUsd(-3.5)).toBe('$0.00');
    expect(formatCostUsd(Number.NaN)).toBe('$0.00');
  });

  it('formats Copilot JSONL, Claude JSON envelopes, stderr, and plain text agent output', () => {
    expect(formatAgentOutputStream('   ')).toBe('');

    const raw = [
      JSON.stringify({ type: 'tool.execution_start', data: { toolName: 'view', arguments: { path: 'src/lib.rs' } } }),
      JSON.stringify({ type: 'tool.execution_complete', data: { toolName: 'view', success: true } }),
      JSON.stringify({ type: 'tool.execution_complete', data: { toolName: 'bash', success: false, error: 'exit 1' } }),
      JSON.stringify({ type: 'assistant.message', data: { content: 'Porting decoder logic.' } }),
      JSON.stringify({ type: 'assistant.message_delta', data: { deltaContent: 'Adding tests.' } }),
      JSON.stringify({ type: 'session.error', data: { message: 'temporary timeout' } }),
      JSON.stringify({ type: 'result', result: 'Done with Claude envelope' }),
      '{"broken json line',
      '[stderr] warning: unused variable',
    ].join('\n');

    const formatted = formatAgentOutputStream(raw);
    expect(formatted).toContain('[tool → view] src/lib.rs');
    expect(formatted).toContain('[tool ✓ view]');
    expect(formatted).toContain('[tool ✕ bash]: exit 1');
    expect(formatted).toContain('Porting decoder logic.');
    expect(formatted).toContain('Adding tests.');
    expect(formatted).toContain('[error] temporary timeout');
    expect(formatted).toContain('Done with Claude envelope');
    expect(formatted).toContain('{"broken json line');
    expect(formatted).toContain('[stderr] warning: unused variable');
  });
});
