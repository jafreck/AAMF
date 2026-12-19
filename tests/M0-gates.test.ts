import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { unit, type Gate, type Verification } from '../src/contracts.ts';
import { schema, verificationProfile, type Spec } from '../src/spec.ts';
import { assess, captureBaseline, createVerify } from '../src/verification/index.ts';
import { files, snapshot } from '../src/verification/tree.ts';
import { gates } from './behavior-corpus.ts';

const assurance = {
  scaffold: 'build-only', task: 'tests-only', unit: 'unit', workspace: 'differential', cold: 'differential',
};

for (const scope of Object.keys(gates) as Verification['scope'][]) describe(scope, () => {
  let spec: Spec;
  let subject: Verification;
  let evidence: Gate[];

  beforeAll(async () => {
    const root = await mkdtemp(resolve('.gate-corpus-'));
    try {
      const sourceRoot = join(root, 'source');
      const cwd = join(root, 'target');
      await mkdir(sourceRoot);
      await mkdir(cwd);
      await writeFile(join(sourceRoot, 'expected'), '42');
      await writeFile(join(cwd, 'value.cjs'), 'module.exports = 6 * 7;\n');
      await writeFile(join(cwd, 'value.test.cjs'), `
        require('node:test')('answer', () => require('node:assert/strict').equal(require('./value.cjs'), 42));`);
      const scoped = scope === 'task' || scope === 'unit';
      const compare = `node -e 'const expected = require("node:fs").readFileSync(process.env.AAMF_ORACLE_DIR + "/expected", "utf8");
        if (Number(expected) !== require("./value.cjs")) process.exit(1)'`;
      spec = schema.parse({
        projectName: 'value', source: { language: 'typescript', path: sourceRoot },
        target: { language: 'javascript', outputPath: cwd, commands: {
          build: 'node --check value.cjs', unitBoundaryCheck: 'test "$AAMF_UNIT_ID" = lib',
          lint: scoped ? 'test {unit} = lib && node --check value.cjs' : 'node --check value.cjs',
          format: 'grep -q "^module.exports = .*;$" value.cjs',
        } },
        pipeline: { stateDir: join(root, 'state'), confinement: { enabled: process.platform === 'darwin' } },
        oracle: {
          captureCommand: 'cp expected "$AAMF_ORACLE_DIR/expected"', verifyCommand: compare, unitCommand: compare,
          sliceCommands: { lib: 'test -r "$AAMF_ORACLE_DIR/expected"' }, policyCommand: 'test -s value.cjs',
          differentialCommand: 'test "$(node -p "require(\'./value.cjs\')")" = 42',
          mutationCommand: 'echo "module.exports = 41;" > value.cjs',
        },
      });
      const env = { cwd, sourceRoot, signal: new AbortController().signal };
      subject = {
        ...env, scope, tree: (await snapshot(cwd, await files(cwd), 'sha1')).tree, profile: verificationProfile(spec),
        baseline: await captureBaseline(spec, env),
        unit: scoped ? unit.parse({
          id: 'lib', root: '.', contract: 'value', mode: 'serial', publicBoundary: true,
          tasks: [{ id: 'answer', paths: ['value.cjs'], sources: ['expected'], description: 'Export answer' }],
        }) : undefined,
      };
      evidence = await createVerify(spec)(subject);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);

  it('runs the exact applicable suite and awards scoped assurance', () => {
    expect(evidence, JSON.stringify(evidence)).toMatchObject(gates[scope].map(name => ({ name, passed: true })));
    expect(assess(spec, subject, evidence)).toBe(assurance[scope]);
  });

  it.each(gates[scope])('blocks missing or failed %s', name => {
    expect(assess(spec, subject, evidence)).toBe(assurance[scope]);
    expect(assess(spec, subject, evidence.filter(gate => gate.name !== name))).toBe('blocked');
    const rejected = evidence.map(gate => gate.name === name ? { ...gate, passed: false } : gate);
    expect(assess(spec, subject, rejected)).toBe('blocked');
  });
});
