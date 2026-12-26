import { describe, expect, it } from 'vitest';
import { buildPrompt } from '../../../src/agents/prompt.ts';
import { resolveModelRoute, ROLES } from '../../../src/agents/roles.ts';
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
});
