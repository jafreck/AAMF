import { describe, expect, it } from 'vitest';
import { parseJsonResponse } from '../../../src/agents/index.ts';
import { buildPrompt } from '../../../src/agents/prompt.ts';
import { progressTrackerFor } from '../../../src/agents/provider.ts';
import { resolveModelRoute, ROLES } from '../../../src/agents/roles.ts';
import { ResponseCorrection } from '../../../src/contracts.ts';
import { makeSpec } from '../../shared/fixtures.ts';

describe('3-role agents and prompt builder', () => {
  const spec = makeSpec('/tmp/prompt-test', {
    agents: {
      models: {
        default: { model: 'sonnet' },
        planner: { model: 'opus', effort: 'high' },
        escalate: { model: 'opus', onAttempt: 2 },
      },
    },
  });

  it('grants write+shell only to worker and read-only to planner and reviewer', () => {
    expect(ROLES.planner.grants).toEqual({ read: true, write: false, shell: false });
    expect(ROLES.reviewer.grants).toEqual({ read: true, write: false, shell: false });
    expect(ROLES.worker.grants).toEqual({ read: true, write: true, shell: true });
  });

  it('routes models by role and escalates on retry attempt threshold', () => {
    expect(resolveModelRoute(spec.agents, { role: 'planner', attempt: 1 }).model).toBe('opus');
    expect(resolveModelRoute(spec.agents, { role: 'worker', attempt: 1 }).model).toBe('sonnet');
    expect(resolveModelRoute(spec.agents, { role: 'worker', attempt: 2 }).model).toBe('opus');
  });

  it('includes scoped guidance and spills oversized diagnostics to attachments', () => {
    const bigDiagnostics = 'E'.repeat(70 * 1024);
    const built = buildPrompt(spec, {
      role: 'worker',
      job: 'repair',
      workId: 'unit:alpha:repair:1',
      attempt: 1,
      architecture: 'Modular design',
      scope: ['src/alpha'],
      guidance: ['Avoid recursion', 'Zero external dependencies'],
      diagnostics: bigDiagnostics,
    });

    expect(built.prompt).toContain('Avoid recursion');
    expect(built.prompt).toContain('$AAMF_INPUT_PATH/diagnostics-');
    expect(built.attachments).toHaveLength(1);
    expect(built.attachments[0].content).toBe(bigDiagnostics);
  });

  it('parses bare JSON, fenced JSON, and prose-wrapped JSON while rejecting invalid text', () => {
    expect(parseJsonResponse('{"status":"pass","summary":"ok"}')).toEqual({ status: 'pass', summary: 'ok' });
    expect(parseJsonResponse('```json\n{"status":"pass","summary":"fenced"}\n```')).toEqual({
      status: 'pass',
      summary: 'fenced',
    });
    expect(parseJsonResponse(
      'I updated the implementation and ran tests.\n```json\n{"status":"pass","summary":"wrapped"}\n```\nAll green.',
    )).toEqual({ status: 'pass', summary: 'wrapped' });
    expect(parseJsonResponse(
      'Earlier snippet:\n```json\n{"status":"failed"}\n```\nFinal:\n```json\n{"status":"pass","summary":"last"}\n```',
    )).toEqual({ status: 'pass', summary: 'last' });
    expect(parseJsonResponse(
      'Finished checks. {"status":"pass","summary":"braces } inside string"}',
    )).toEqual({ status: 'pass', summary: 'braces } inside string' });

    expect(() => parseJsonResponse('')).toThrow(ResponseCorrection);
    expect(() => parseJsonResponse('no json object here')).toThrow(ResponseCorrection);
    expect(() => parseJsonResponse('```json\n{ broken\n```')).toThrow(ResponseCorrection);
  });

  it('wires JSONL progress trackers generically for antigravity and copilot descriptors', () => {
    expect(progressTrackerFor('antigravity', undefined)).toBeUndefined();
    const agyTracker = progressTrackerFor('antigravity', 30_000);
    expect(agyTracker).toBeDefined();
    expect(agyTracker!('{"event":"init"}\n', 'stdout')).toBe(false);
    expect(agyTracker!('{"event":"step_update","step_update":{"step_type":"tool"}}\n', 'stdout')).toBe(true);
    expect(agyTracker!('{"event":"step_update","step_update":{"step_type":"agent_response"}}\n', 'stderr')).toBe(false);

    const copilotTracker = progressTrackerFor('copilot', 30_000);
    expect(copilotTracker).toBeDefined();
    expect(copilotTracker!('{"type":"assistant.message"}\n', 'stdout')).toBe(true);
  });
});
