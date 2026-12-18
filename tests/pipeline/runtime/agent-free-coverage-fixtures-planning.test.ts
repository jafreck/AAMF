import { expect, it } from 'vitest';
import { parseMigrationSpec, type CompilationUnitSpec } from '../../../src/spec/index.js';
import { nativeCoverageFixture, node, requireCoverageTools } from '../../helpers/coverage-fixtures-native.js';
import { writeFixture } from '../../helpers/migration-fixture.js';

const unit: CompilationUnitSpec = { id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: [], dependsOn: [] };
const pathA = 'packages/core/src/left.js';
const pathB = 'packages/core/src/right.js';
const built = `${node} --check packages/core/src/index.js`;

for (const scenario of [
  { number: '08', name: 'includes indexed zero-symbol build input and preserves behavior', split: false },
  { number: '09', name: 'migrates disjoint ranges of one source file without overwriting either behavior', split: true },
] as const) {
  it(`${scenario.number} ${scenario.name}`, async context => {
    requireCoverageTools(context, ['python3']);
    const files = scenario.split
      ? [{ path: 'both.py', symbols: [{ name: 'left', start: 1, end: 2 }, { name: 'right', start: 3, end: 4 }] }]
      : [{ path: 'left.py', symbols: [{ name: 'left', start: 3, end: 3 }] }, { path: 'right.py', symbols: [] }];
    const h = await nativeCoverageFixture(files);
    try {
      if (scenario.split) {
        await writeFixture(h.sourcePath, 'both.py', 'def left(n):\n    return n + 4\ndef right(n):\n    return n * 3\n');
        h.propose([{ ...unit, sourceFiles: ['both.py'] }], { submoduleSplits: {
          'both.py': [
            { targetPath: pathA, startLine: 1, endLine: 2, symbols: ['left'] },
            { targetPath: pathB, startLine: 3, endLine: 4, symbols: ['right'] },
          ],
        } });
      } else {
        await writeFixture(h.sourcePath, 'left.py', 'from right import SCALE\n\ndef left(n): return n * SCALE\n');
        await writeFixture(h.sourcePath, 'right.py', 'SCALE = 7\n');
        h.propose([{ ...unit, sourceFiles: ['left.py', 'right.py'] }]);
      }
      const sourceExpression = scenario.split ? 'from both import left, right; print(left(5), right(5))'
        : 'from left import left; print(left(5), left(-2))';
      const targetExpression = scenario.split
        ? `import { left } from './${pathA}'; import { right } from './${pathB}'; console.log(left(5), right(5))`
        : `import { left } from './${pathA}'; console.log(left(5), left(-2))`;
      const workspaceBuild = await h.command('link-modules.mjs', `
        import { existsSync } from 'node:fs';
        import { execFileSync } from 'node:child_process';
        execFileSync(process.execPath, ['--check', 'packages/core/src/index.js']);
        // The scaffold has neither implementation yet. On an authored tree load both modules,
        // including the zero-symbol constants required by the entry module.
        if (existsSync('${pathA}') || existsSync('${pathB}')) {
          execFileSync(process.execPath, ['--input-type=module', '--eval', ${JSON.stringify(targetExpression)}], { stdio: 'inherit' });
        }
      `);
      const command = await h.command('verify-ranges.mjs', `
        import assert from 'node:assert/strict';
        import { execFileSync } from 'node:child_process';
        import { readFileSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        const path = join(process.env.AAMF_ORACLE_DIR, 'observed.txt');
        if (process.argv[2] === 'capture') {
          writeFileSync(path, execFileSync('python3', ['-B', '-c', ${JSON.stringify(sourceExpression)}]));
        } else {
          const actual = execFileSync(process.execPath, ['--input-type=module', '--eval', ${JSON.stringify(targetExpression)}], { encoding: 'utf8' });
          assert.equal(actual, readFileSync(path, 'utf8'));
        }
      `);
      const test = await h.testCommand(`
        import { test } from 'node:test';
        import { existsSync } from 'node:fs';
        import { execFileSync } from 'node:child_process';
        test('syntax of present owned modules', () => {
          for (const path of ['${pathA}', '${pathB}']) if (existsSync(path)) execFileSync(process.execPath, ['--check', path]);
        });
      `);
      const spec = parseMigrationSpec({
        ...h.spec, target: { ...h.spec.target, commands: {
          build: workspaceBuild, unitBuild: built, lint: built, test, unitTest: test, testRunner: 'node',
        } },
        oracle: { captureCommand: `${command} capture`, verifyCommand: `${command} verify` },
      });
      const runtime = h.runtime(spec, candidate => [built, workspaceBuild, test].includes(candidate) || candidate.startsWith(`${command} `));
      await expect(runtime.run({ until: 'skeleton' })).resolves.toMatchObject({ status: 'stopped' });
      const plan = h.read(ledger => ledger.getActivePlan());
      if (!plan) throw new Error('Missing frozen plan');
      const targets = new Map([
        [pathA, scenario.split ? 'export const left = n => n + 4;\n' : 'import { SCALE } from "./right.js";\nexport const left = n => n * SCALE;\n'],
        [pathB, scenario.split ? 'export const right = n => n * 3;\n' : 'export const SCALE = 7;\n'],
      ]);
      expect(plan.tasks).toHaveLength(2);
      for (const [i, path] of [pathA, pathB].entries()) {
        const task = plan.tasks.find(candidate => candidate.ownedPaths.includes(path));
        if (!task) throw new Error(`No owner for ${path}`);
        expect(task.ownedPaths).toEqual([path]);
        expect(task.sourceFiles).toEqual([scenario.split ? 'both.py' : i === 0 ? 'left.py' : 'right.py']);
        if (scenario.split) expect(task.sourceRanges).toEqual([{ filePath: 'both.py', startLine: i * 2 + 1, endLine: i * 2 + 2 }]);
        const content = targets.get(path);
        if (!content) throw new Error(`Missing port for ${path}`);
        h.implement([{ path, content }], { taskId: task.id });
      }
      if (!scenario.split) {
        expect(h.script.agentCalls.find(call => call.role === 'architect')?.prompt.combinedPrompt)
          .toMatch(/`right\.py` .*0 symbols/);
        expect(h.read(ledger => ledger.listObligations()))
          .toContainEqual(expect.objectContaining({ id: 'source-file:right.py' }));
      }
      h.audits([pathA, pathB], 3);
      h.audits([pathA, pathB], 5);
      h.finalize();
      const result = await runtime.resume();
      expect(result).toMatchObject({ status: 'completed', stage5: { assuranceLevel: 'differentially-verified' } });
      expect(h.read(ledger => ledger.listTasks().map(task => task.status))).toEqual(['integrated', 'integrated']);
      const final = h.read(ledger => ledger.getSafePoint('final'));
      if (!final) throw new Error('No final published tree');
      const exported = await h.exportFinal(runtime, result.runId, final.treeOid);
      await expect(h.execute(process.execPath, ['--input-type=module', '--eval', targetExpression], exported))
        .resolves.toBe(scenario.split ? '9 15\n' : '35 -14\n');
      h.script.assertComplete();
    } finally { await h.close(); }
  });
}
