import { scriptCommands } from '../../shared/sandbox.ts';
import { fixture } from '../../shared/verification.ts';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.restoreAllMocks());

it('accepts repair scopes only from validated command envelopes, never file locations or text', async () => {
  const { verify } = await fixture();
  const finding = { id: 'wrong', severity: 'major', category: 'behavior', message: 'wrong sign', filePath: 'src/other.js', line: 7 };
  const commands = scriptCommands(async () => { throw new Error('Unexpected command'); });
  const run = async (findings: unknown[]) => {
    commands.mockResolvedValueOnce({
      stdout: `AAMF_GATE_FINDINGS_V1 ${JSON.stringify({ findings })}`, exitCode: 7,
      stderr: '', durationMs: 0, timedOut: false,
    });
    return (await verify('scaffold')).at(-1);
  };
  const scoped = { ...finding, repairPaths: ['src/index.js'], sourceRef: 'old.js::evaluate' };
  expect(await run([scoped])).toMatchObject({
    passed: false, exitCode: 7, findings: [{
      id: 'wrong', paths: ['src/index.js'], category: 'behavior', sourceRef: 'old.js::evaluate', filePath: 'src/other.js', line: 7,
    }],
    diagnostics: expect.stringContaining('wrong sign (src/other.js:7)'),
  });
  for (const cases of [[finding], [scoped, scoped], [{ ...scoped, repairPaths: ['../escape'] }], [{ ...scoped, severity: '' }]]) {
    expect((await run(cases))?.findings).toBeUndefined();
  }
});
