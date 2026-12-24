import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { binary, initialize } from './fixture.ts';
import { install } from './install.ts';

using product = install();
const { root, executable, env } = product;
const cwd = join(root, 'native');
for (const name of ['fixture.ts', 'native.ts']) copyFileSync(join(import.meta.dirname, name), join(root, name));
const cliCommand = join(root, 'native.ts');
chmodSync(cliCommand, 0o755);
const config = initialize(cwd, { runtime: 'claude-code', cliCommand });
const waivers = ['stub', 'ffi', 'lint-suppression'].map(rule => ({
  id: `fixture-${rule}`, scope: `source-checks-unavailable:${rule}`, approvedBy: 'qualification',
  reason: 'Synthetic C fixture only; no external source analyzer is configured.',
}));
const compare = `#include <stdio.h>
double twice(double);
int main(void) { printf("%.0f\\n", twice(-11)); }
`;
writeFileSync(join(cwd, 'migration.config.json'), JSON.stringify({
  ...config, target: { ...config.target, language: 'c' }, policy: { waivers },
  guidance: 'Provide the signed double twice(double) API in src/library.c.',
  oracle: {
    captureCommand: config.oracle.captureCommand,
    mutationCommand: "printf '%s\\n' 'double twice(double n) { return n * 3; }' > src/library.c",
    verifyCommand: `mkdir -p build && printf '%s' '${compare}' | cc -x c - src/library.c -o build/check || exit 2
build/check > build/result || exit 2
cmp -s build/result "$AAMF_ORACLE_DIR/answer"`,
  },
}));
const cli = (...args: string[]) => execFileSync(executable, args, { cwd, env, encoding: 'utf8', timeout: 360_000 });
cli('run');
cli('export', 'refs/heads/qualified', '--from', 'safe:final');
const checkout = join(cwd, 'checkout');
execFileSync('git', ['clone', '--quiet', '--no-local', '--branch', 'qualified', join(cwd, 'target'), checkout]);
assert.deepEqual(readFileSync(join(checkout, 'data/fixture.bin')), binary);
assert(!existsSync(join(checkout, 'build')));
function check() {
  execFileSync('cc', ['-x', 'c', '-', 'src/library.c', '-o', 'external'], {
    cwd: checkout, input: `double twice(double);
int main(void) { return twice(-7) != -14 || twice(0.5) != 1 || twice(65537) != 131074; }\n`,
  });
  return spawnSync(join(checkout, 'external'), [], { cwd: checkout, timeout: 5000 }).status;
}
assert.equal(check(), 0);
writeFileSync(join(checkout, 'src/library.c'), 'double twice(double n) { return n < -1 ? 0 : n + n; }\n');
assert.equal(check(), 1);
using db = new DatabaseSync(join(cwd, 'state/run.db'), { readOnly: true });
const proof = db.prepare('SELECT gates_json FROM verifications').all()
  .flatMap(r => {
    const gates: { name: string; passed: boolean; waiver?: string }[] = JSON.parse(String(r.gates_json));
    return gates.map(g => ({ name: g.name, passed: g.passed ? 1 : 0, waiver: g.waiver }));
  });
assert(proof.some(g => g.name === 'cold-test' && g.passed === 1));
assert(proof.some(g => g.name === 'oracle-verify' && g.passed === 1));
assert(proof.some(g => g.name === 'source-checks' && g.waiver));
console.log(JSON.stringify({ port: 'TypeScript to C', integrity: product.integrity, waivers: waivers.map(w => w.id) }));
