import { access, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parseMigrationSpec, type CompilationUnitSpec } from '../../../src/spec/index.js';
import { nativeCoverageFixture, node, requireCoverageTools } from '../../helpers/coverage-fixtures-native.js';
import { writeFixture } from '../../helpers/migration-fixture.js';

const cli = 'packages/core/src/transform.ts';
const unit: CompilationUnitSpec = {
  id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: ['transform.py'], dependsOn: [],
};
const python = `
import json, pathlib, sys
def transform(output):
    output.write_bytes(b'')
    for raw in sys.stdin:
        try:
            value = json.loads(raw)["name"].upper()
        except (ValueError, KeyError, TypeError, AttributeError):
            sys.stderr.write("invalid record\\n")
            return 7
        print(value)
        with output.open("a", encoding="utf-8") as file:
            file.write(value + "\\n")
    return 0
if __name__ == "__main__":
    sys.exit(transform(pathlib.Path(sys.argv[1])))
`;
const transformer = (badExit: boolean) => `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const output: string = process.argv[2]!;
writeFileSync(output, '');
const lines: string[] = readFileSync(0, 'utf8').split('\\n');
if (lines.at(-1) === '') lines.pop();
for (const line of lines) {
    try {
        const record: { name: string } = JSON.parse(line);
        const value = record.name.toUpperCase() + '\\n';
        process.stdout.write(value);
        appendFileSync(output, value);
    } catch {
        process.stderr.write('invalid record\\n');
        process.exit(${badExit ? 0 : 7});
    }
}
`;
const observer = `
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [mode] = process.argv.slice(2);
const expected = join(process.env.AAMF_ORACLE_DIR, 'cli-cases.json');
const cases = {
  unicode: '{"name":"Café"}\\n{"name":"東京 ☃"}\\n',
  malformed: 'not-json\\n',
  partial: '{"name":"mañana"}\\n{"name":\\n{"name":"do not process"}\\n',
};
const actual = Object.fromEntries(Object.entries(cases).map(([label, input]) => {
  const output = join(process.env.TMPDIR, label + '.txt');
  const [binary, ...args] = mode === 'capture'
    ? ['python3', '-B', 'transform.py'] : [process.execPath, '${cli}'];
  const result = spawnSync(binary, [...args, output], { input, encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.signal, null, label);
  return [label, { stdout: result.stdout, stderr: result.stderr, exit: result.status, file: readFileSync(output, 'utf8') }];
}));
if (mode === 'capture') writeFileSync(expected, JSON.stringify(actual));
else {
  const frozen = JSON.parse(readFileSync(expected, 'utf8'));
  for (const [label, value] of Object.entries(actual)) assert.deepEqual(value, frozen[label], 'CLI mismatch: ' + label);
}
`;

for (const mode of ['matching', 'wrong exit'] as const) {
  it(`02 compares Python and TypeScript CLI streams, status and written files (${mode})`, async context => {
    requireCoverageTools(context, ['python3']);
    const h = await nativeCoverageFixture([{ path: 'transform.py', symbols: [{ name: 'transform', start: 3, end: 14 }] }], 'typescript');
    try {
      await writeFixture(h.sourcePath, 'transform.py', python);
      const build = await h.command('check-ts.mjs', `
        import { existsSync } from 'node:fs';
        import { execFileSync } from 'node:child_process';
        if (existsSync('${cli}')) execFileSync(process.execPath, ['--check', '${cli}'], { stdio: 'inherit' });
      `);
      const command = await h.command('observe-cli.mjs', observer);
      const test = await h.testCommand(`
        import assert from 'node:assert/strict';
        import { test } from 'node:test';
        import { spawnSync } from 'node:child_process';
        import { join } from 'node:path';
        test('valid record transforms successfully', () => {
          const result = spawnSync(process.execPath, ['${cli}', join(process.env.TMPDIR, 'smoke.txt')], {
            input: '{"name":"Café"}\\n', encoding: 'utf8',
          });
          assert.equal(result.status, 0, result.stderr);
          assert.equal(result.stdout, 'CAFÉ\\n');
        });
      `);
      const spec = parseMigrationSpec({
        ...h.spec, target: { ...h.spec.target, commands: { build, unitBuild: build, lint: build, test, unitTest: test, testRunner: 'node' } },
        verification: { ...h.spec.verification, maxConvergenceRounds: 1 },
        oracle: { captureCommand: `${command} capture`, verifyCommand: `${command} verify` },
      });
      h.propose([unit]);
      h.implement([{ path: cli, content: transformer(mode === 'wrong exit') }]);
      h.audits([cli], 3);
      if (mode === 'matching') {
        h.audits([cli], 5);
        h.finalize();
      }
      const run = h.runtime(spec, candidate => candidate === build || candidate === test || candidate.startsWith(`${command} `)).run();
      if (mode === 'matching') await expect(run).resolves.toMatchObject({ status: 'completed', stage5: { assuranceLevel: 'differentially-verified' } });
      else await expect(run).rejects.toThrow(/Stage 4 functional\/oracle verification failed/);
      const captured: unknown = JSON.parse(await readFile(join(h.stateDir, 'oracle-baseline', 'cli-cases.json'), 'utf8'));
      expect(captured).toEqual({
        unicode: { stdout: 'CAFÉ\n東京 ☃\n', stderr: '', exit: 0, file: 'CAFÉ\n東京 ☃\n' },
        malformed: { stdout: '', stderr: 'invalid record\n', exit: 7, file: '' },
        partial: { stdout: 'MAÑANA\n', stderr: 'invalid record\n', exit: 7, file: 'MAÑANA\n' },
      });
      expect(h.read(ledger => Boolean(ledger.getSafePoint('final')))).toBe(mode === 'matching');
      expect(h.observations).toContainEqual(expect.objectContaining({
        command: `${command} verify`, exitCode: mode === 'matching' ? 0 : 1,
        ...(mode === 'matching' ? {} : { stderr: expect.stringContaining('CLI mismatch: malformed') }),
      }));
      h.script.assertComplete();
    } finally { await h.close(); }
  });
}

it('05 ships only the runtime asset and executes from the exported tree after the source disappears', async () => {
  const h = await nativeCoverageFixture([{ path: 'transform.py', symbols: [{ name: 'transform', start: 2, end: 3 }] }]);
  try {
    const entry = 'packages/core/src/transform.js';
    const path = 'packages/core/assets/banner.txt';
    const banner = 'Welcome, café ☕\n';
    await writeFixture(h.sourcePath, 'transform.py', 'from pathlib import Path\ndef transform():\n    return (Path(__file__).parent / "data/banner.txt").read_text(encoding="utf-8")\n');
    await writeFixture(h.sourcePath, 'data/banner.txt', banner);
    await writeFixture(h.sourcePath, 'data/cases.txt', 'fixture only\n');
    await writeFixture(h.sourcePath, 'data/design.txt', 'reference only\n');
    const build = `${node} --check packages/core/src/index.js`;
    const test = await h.testCommand(`
      import assert from 'node:assert/strict';
      import { test } from 'node:test';
      import { spawnSync } from 'node:child_process';
      test('runtime reads the packaged banner', () => {
        const result = spawnSync(process.execPath, ['${entry}'], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, ${JSON.stringify(banner)});
      });
    `);
    const spec = parseMigrationSpec({
      ...h.spec, source: { ...h.spec.source, assets: [
        { path: 'data/banner.txt', role: 'deliverable', targetPath: path },
        { path: 'data/cases.txt', role: 'fixture', targetPath: 'shipped-cases.txt' },
        { path: 'data/design.txt', role: 'reference', targetPath: 'shipped-design.txt' },
      ] },
      target: { ...h.spec.target, commands: { build, unitBuild: build, lint: build, test, unitTest: test, testRunner: 'node' } },
      oracle: {},
    });
    h.propose([unit]);
    h.implement([{ path: entry, content: `
import { readFileSync } from 'node:fs';
process.stdout.write(readFileSync(new URL('../assets/banner.txt', import.meta.url)));
` }]);
    h.audits([entry, path], 3);
    h.audits([entry, path], 5, 1, { scope: 'verified:discovery:p1:r1:workspace:0' });
    h.script.agent('auditor', { stage: 5, scope: 'verified:obligation-verdict:p1:r1:workspace:0' }, () => ({
      output: {
        status: 'completed', summary: 'Runtime asset and source-only inputs checked', outputFiles: [],
        coverage: { checkedFiles: [entry, path], checkedSymbols: [] }, findings: [],
        verdicts: [
          { findingId: 'non-code-asset:data/banner.txt', status: 'confirmed-fixed', evidence: `Runtime entry reads ${path}` },
          { findingId: 'non-code-asset:data/cases.txt', status: 'confirmed-fixed', evidence: `Fixture not required by ${entry}` },
          { findingId: 'non-code-asset:data/design.txt', status: 'confirmed-fixed', evidence: `Reference not required by ${entry}` },
        ],
      },
    }));
    h.finalize();
    const runtime = h.runtime(spec, command => command === build || command === test);
    const result = await runtime.run();
    expect(result.status).toBe('completed');
    const final = h.read(ledger => ledger.getSafePoint('final'));
    if (!final) throw new Error('Missing final tree');
    const exported = await h.exportFinal(runtime, result.runId, final.treeOid);
    await rename(h.sourcePath, join(h.root, 'withdrawn-source'));
    await expect(access(h.sourcePath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(h.execute(process.execPath, [entry], exported)).resolves.toBe(banner);
    await expect(readFile(join(exported, path), 'utf8')).resolves.toBe(banner);
    for (const unshipped of ['data/banner.txt', 'data/cases.txt', 'data/design.txt', 'shipped-cases.txt', 'shipped-design.txt']) {
      await expect(access(join(exported, unshipped))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    h.script.assertComplete();
  } finally { await h.close(); }
});
