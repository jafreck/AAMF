import { fixture } from '../helpers/verification.ts';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { captureBaseline, validateBaseline } from '../../src/verification/index.ts';

it('round-trips binary baselines, checks both mutation controls, and rejects accidental oracle success', async () => {
  const { spec, verify, env } = await fixture();
  spec.oracle = {
    captureCommand: 'mkdir "$AAMF_ORACLE_DIR/nested" && cp input "$AAMF_ORACLE_DIR/nested/data"',
    verifyCommand: 'cmp "$AAMF_SOURCE_PATH/input" "$AAMF_ORACLE_DIR/nested/data" && grep -q 42 src/index.js',
    differentialCommand: 'test "$AAMF_TARGET_PATH" = "$PWD"', policyCommand: 'test -f src/index.js',
    mutationCommand: 'echo broken > src/index.js',
  };
  const baseline = await captureBaseline(spec, env);
  expect((await verify('workspace', { baseline })).at(-1)).toMatchObject({ name: 'oracle-mutation', passed: true });
  expect(await readFile(join(env.cwd, 'src/index.js'), 'utf8')).toContain('42');
  spec.oracle.mutationCommand = 'echo 42 > src/index.js';
  expect((await verify('cold', { baseline })).at(-1)).toMatchObject({ name: 'oracle-mutation', passed: false });
  spec.oracle.mutationCommand = 'echo "const =" > src/index.js';
  expect((await verify('cold', { baseline })).at(-1)).toMatchObject({ name: 'oracle-mutation', passed: false });
  expect((await verify()).at(-1)).toMatchObject({ name: 'oracle-verify', passed: false });
  spec.oracle.captureCommand = 'true';
  await expect(captureBaseline(spec, env)).rejects.toThrow();
}, 20_000);

it('distinguishes behavioral mismatch from oracle setup failure and verifier edits', async () => {
  const { spec, env, verify } = await fixture();
  spec.oracle = {
    captureCommand: 'cp input "$AAMF_ORACLE_DIR/data"', verifyCommand: 'grep -q 42 src/index.js || exit 2',
    mutationCommand: 'echo broken > src/index.js',
  };
  const baseline = await captureBaseline(spec, env);
  expect(() => validateBaseline('[["sample","YQ=="],["sample","YQ=="]]')).toThrow('Duplicate');
  expect((await verify('workspace', { baseline })).at(-1)).toMatchObject({ name: 'oracle-mutation', passed: false, exitCode: 2 });
  spec.oracle.verifyCommand = 'grep -q 42 src/index.js || { echo edited > src/index.js; exit 1; }';
  expect((await verify('workspace', { baseline })).at(-1)).toMatchObject({
    name: 'oracle-mutation', passed: false, diagnostics: expect.stringContaining('modified'),
  });

  spec.oracle.verifyCommand = `echo 'AAMF_ORACLE_FINDINGS_V1 {"findings":[{"id":"wrong","severity":"major","category":"mismatch","message":"wrong","repairPaths":["src/index.js"]}]}'; exit 1`;
  expect((await verify('workspace', { baseline })).at(-1)).toMatchObject({
    name: 'oracle-verify', passed: false, exitCode: 1, findings: [{ id: 'wrong', paths: ['src/index.js'] }],
  });
});
