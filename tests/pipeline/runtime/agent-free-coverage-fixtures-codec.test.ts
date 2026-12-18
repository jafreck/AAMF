import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parseMigrationSpec, type CompilationUnitSpec } from '../../../src/spec/index.js';
import { nativeCoverageFixture, requireCoverageTools } from '../../helpers/coverage-fixtures-native.js';
import { writeFixture } from '../../helpers/migration-fixture.js';

const units: CompilationUnitSpec[] = [
  { id: 'codec-core', name: 'Codec core', targetPath: 'crates/codec-core', sourceFiles: ['codec.c'], dependsOn: [] },
  { id: 'codec-cli', name: 'Codec CLI', targetPath: 'crates/codec-cli', sourceFiles: ['main.c'], dependsOn: ['codec-core'] },
];
const lib = 'crates/codec-core/src/lib.rs';
const main = 'crates/codec-cli/src/main.rs';
const cCodec = `
#include <stddef.h>
int decode(unsigned char *buf, size_t size) {
    if (size == 0) return 2;
    if (buf[0] > 4 || size > (size_t)buf[0] + 1) return 3;
    if (size < (size_t)buf[0] + 1) return 2;
    for (size_t i = 1; i < size; i++) buf[i] ^= 0xa5;
    return 0;
}`;
const cMain = `
#include <stdio.h>
int decode(unsigned char *, size_t);
int main(void) {
    unsigned char buf[64];
    size_t size = fread(buf, 1, sizeof buf, stdin);
    int status = decode(buf, size);
    if (status) { fputs(status == 2 ? "truncated\\n" : "malformed\\n", stderr); return status; }
    fwrite(buf + 1, 1, size - 1, stdout);
    return 0;
}`;
const rustMain = `
use std::io::{self, Read, Write};
fn main() {
    let mut bytes = Vec::new();
    io::stdin().read_to_end(&mut bytes).unwrap();
    match codec_core::decode(&bytes) {
        Ok(decoded) => io::stdout().write_all(&decoded).unwrap(),
        Err(status) => {
            eprintln!("{}", if status == 2 { "truncated" } else { "malformed" });
            std::process::exit(status);
        }
    }
}
`;
const observer = `
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [mode] = process.argv.slice(2);
const scratch = process.env.TMPDIR;
const path = join(process.env.AAMF_ORACLE_DIR, 'codec-cases.json');
const cases = {
  empty: '', 'zero-length frame': '00', truncated: '037f',
  'malformed length': '05', 'trailing byte': '0042', boundary: '0400ff807f',
};
function compile(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    throw new Error((mode === 'capture' ? 'source baseline unavailable: ' : 'target build failed: ')
      + (result.error?.message ?? result.stderr));
  }
}
const exe = mode === 'capture' ? join(scratch, 'source-codec') : join(scratch, 'debug', 'codec-cli');
if (mode === 'capture') compile('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', 'codec.c', 'main.c', '-o', exe]);
else compile('cargo', ['build', '--offline', '--quiet', '--workspace', '--target-dir', scratch]);
const observations = Object.fromEntries(Object.entries(cases).map(([label, hex]) => {
  const r = spawnSync(exe, [], { input: Buffer.from(hex, 'hex') });
  if (r.error) throw r.error;
  assert.equal(r.signal, null, label);
  return [label, { status: r.status, bytes: r.stdout.toString('hex'), error: r.stderr.toString('utf8') }];
}));
if (mode === 'capture') writeFileSync(path, JSON.stringify(observations));
else {
  const golden = JSON.parse(readFileSync(path, 'utf8'));
  for (const [label, value] of Object.entries(observations)) assert.deepEqual(value, golden[label], 'codec mismatch: ' + label);
}
`;

for (const mode of ['correct', 'wrong compiling', 'baseline unavailable'] as const) {
  it(`01 compares native C and multi-crate Rust codec bytes and errors (${mode})`, async context => {
    requireCoverageTools(context, ['cc', 'cargo', 'rustc']);
    const h = await nativeCoverageFixture([
      { path: 'codec.c', symbols: [{ name: 'decode', start: 3, end: 9 }] },
      { path: 'main.c', symbols: [{ name: 'main', start: 4, end: 11, calls: ['decode'] }] },
    ]);
    try {
      await writeFixture(h.sourcePath, 'codec.c', mode === 'baseline unavailable' ? `${cCodec}\n#error source unavailable\n` : cCodec);
      await writeFixture(h.sourcePath, 'main.c', cMain);
      const command = await h.command('codec-observer.mjs', observer);
      const build = 'cargo build --offline --workspace --quiet';
      const test = await h.testCommand(`
        import { test } from 'node:test';
        import { accessSync } from 'node:fs';
        test('both Cargo crates are present', () => {
          accessSync('crates/codec-core/Cargo.toml');
          accessSync('crates/codec-cli/Cargo.toml');
        });
      `);
      const spec = parseMigrationSpec({
        ...h.spec, source: { ...h.spec.source, language: 'c' },
        target: { ...h.spec.target, language: 'rust', commands: {
          build, unitBuild: 'cargo build --offline --quiet -p {unit}', lint: 'cargo check --offline --workspace --quiet',
          test, unitTest: test, testRunner: 'node',
        } },
        verification: { ...h.spec.verification, maxConvergenceRounds: 1 },
        oracle: { captureCommand: `${command} capture`, verifyCommand: `${command} verify` },
      });
      if (mode !== 'baseline unavailable') {
        h.propose(units);
        h.implement([{ path: lib, content: `
pub fn decode(bytes: &[u8]) -> Result<Vec<u8>, i32> {
    let (&length, payload) = bytes.split_first().ok_or(2)?;
    if length > 4 || payload.len() > usize::from(length) { return Err(3); }
    if payload.len() < usize::from(length) { return Err(2); }
    Ok(payload.iter().map(|b| b ^ ${mode === 'correct' ? '0xa5' : 'if length == 4 { 0x5a } else { 0xa5 }'}).collect())
}
` }], { unitId: 'codec-core' });
        h.implement([{ path: main, content: rustMain }], { unitId: 'codec-cli' });
        h.audits([lib], 3, 1, { scope: 'unit-audit:codec-core' });
        h.audits([main], 3, 1, { scope: 'unit-audit:codec-cli' });
        if (mode === 'correct') {
          h.audits([lib, main], 5);
          h.finalize();
        }
      }
      const run = h.runtime(spec, (candidate, args) => candidate === test || candidate.startsWith(`${command} `)
        || (candidate.startsWith('cargo ') && candidate.includes('--offline'))
        || (candidate === 'cargo' && (args?.[0] === 'metadata' || args?.[0] === 'update') && args.includes('--offline'))).run();
      if (mode === 'baseline unavailable') {
        await expect(run).rejects.toThrow(/golden baseline capture failed.*source baseline unavailable/s);
        expect(h.observations).toHaveLength(1);
        expect(h.script.agentCalls).toEqual([]);
      } else {
        if (mode === 'correct') {
          await expect(run).resolves.toMatchObject({ status: 'completed', stage5: { assuranceLevel: 'differentially-verified' } });
        } else {
          await expect(run).rejects.toThrow(/Stage 4 functional\/oracle verification failed/);
        }
        const golden: unknown = JSON.parse(await readFile(join(h.stateDir, 'oracle-baseline', 'codec-cases.json'), 'utf8'));
        expect(golden).toEqual({
          empty: { status: 2, bytes: '', error: 'truncated\n' },
          'zero-length frame': { status: 0, bytes: '', error: '' },
          truncated: { status: 2, bytes: '', error: 'truncated\n' },
          'malformed length': { status: 3, bytes: '', error: 'malformed\n' },
          'trailing byte': { status: 3, bytes: '', error: 'malformed\n' },
          boundary: { status: 0, bytes: 'a55a25da', error: '' },
        });
        expect(h.observations).toContainEqual(expect.objectContaining({ command: build, exitCode: 0 }));
        expect(h.observations).toContainEqual(expect.objectContaining({
          command: `${command} verify`, exitCode: mode === 'correct' ? 0 : 1,
          ...(mode === 'correct' ? {} : { stderr: expect.stringContaining('codec mismatch: boundary') }),
        }));
        const gates = h.read(ledger => ledger.listGateResults());
        const parity = gates.find(gate => gate.gateName === 'oracle-verify' && gate.passed === (mode === 'correct'));
        if (!parity) throw new Error('Missing native codec parity gate');
        expect(gates.some(gate => gate.treeOid === parity.treeOid && gate.passed && gate.evidence?.gateKind === 'build')).toBe(true);
      }
      expect(h.read(ledger => Boolean(ledger.getSafePoint('final')))).toBe(mode === 'correct');
      h.script.assertComplete();
    } finally { await h.close(); }
  });
}
