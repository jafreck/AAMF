import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { rustSourceChecks } from '../../src/languages/rust.ts';
import type { SourceRule, ToolJob } from '../../src/languages/model.ts';

const rules: SourceRule[] = ['stub', 'ffi', 'lint-suppression'];

async function analyze(
  source: string,
  path = 'src/lib.rs',
  prohibitedDependencies = ['nix'],
  ffi: 'forbid' | 'allow-internal' | 'allow' = 'forbid',
) {
  const cwd = await mkdtemp(resolve('.source-checks-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(dirname(join(cwd, path)), { recursive: true });
  await writeFile(join(cwd, path), source);
  const job: ToolJob = { cwd, root: cwd, paths: [path], run: async () => ({ stdout: '', exitCode: 0 }) };
  const report = await rustSourceChecks.analyze(job, {
    paths: [path], rules, profiles: [{ id: 'default', defines: [] }], ffi, prohibitedDependencies,
  });
  return new Map(report.results.map(result => [result.rule, result]));
}

it('accepts clean Rust and ignores raw strings, ordinary strings, and comments', async () => {
  const results = await analyze(`#![forbid(unsafe_code)]
const RAW: &str = r#"unsafe extern crate nix; #[allow(dead_code)]"#;
// unsafe extern "C" { fn nix(); }
pub fn value() -> u32 { 7 }
`);
  for (const rule of rules) expect(results.get(rule)?.findings, rule).toEqual([]);
  for (const rule of rules) expect(results.get(rule)?.unavailable, rule).toBeUndefined();
});

it('reports placeholders, unsafe/native linkage, lint suppression, and prohibited crate references', async () => {
  const results = await analyze(`#![forbid(unsafe_code)]
pub fn value() { todo!() }
unsafe fn bad() {}
#[allow(dead_code)]
fn suppressed() {}
extern crate nix;
fn native() { let _ = nix :: unistd::getpid(); }
#[link(name = "native")]
extern "C-unwind" { fn call(); }
`);
  const stub = results.get('stub')!;
  expect(stub.findings).toHaveLength(1);
  expect(stub.findings[0]).toMatchObject({ path: 'src/lib.rs', message: 'Placeholder implementation' });
  const ffi = results.get('ffi')!;
  expect(ffi.findings.map(finding => finding.message)).toEqual(expect.arrayContaining([
    'Forbidden Rust unsafe or native linkage',
    'Prohibited native crate referenced: nix',
  ]));
  expect(ffi.findings.filter(finding => finding.message === 'Forbidden Rust unsafe or native linkage').length).toBeGreaterThanOrEqual(3);
  expect(results.get('lint-suppression')!.findings).toHaveLength(1);
});

it('requires a real crate-level forbid attribute and detects bypasses', async () => {
  const commented = await analyze('// #![forbid(unsafe_code)]\npub fn value() {}\n');
  expect(commented.get('ffi')!.findings.map(finding => finding.message)).toContain('Crate root must contain #![forbid(unsafe_code)]');
  const inner = await analyze('mod nested { #![forbid(unsafe_code)] }\npub fn value() {}\n');
  expect(inner.get('ffi')!.findings.map(finding => finding.message)).toContain('Crate root must contain #![forbid(unsafe_code)]');
  const raw = await analyze('#![forbid(unsafe_code)]\nconst S: &str = r#"foo " bar"#; #[allow(dead_code)] fn x() {}\n');
  expect(raw.get('lint-suppression')!.findings).toHaveLength(1);
  const rootless = await analyze('pub fn value() {}\n', 'src/main.rs');
  expect(rootless.get('ffi')!.findings.map(finding => finding.message)).toContain('Crate root must contain #![forbid(unsafe_code)]');
});

it('accepts multi-lint and cfg_attr crate-level unsafe_code forbids', async () => {
  for (const source of [
    '#![forbid(unsafe_code, unused)]\npub fn value() {}\n',
    '#![forbid(unused, unsafe_code)]\npub fn value() {}\n',
    '#![cfg_attr(not(test), forbid(unsafe_code))]\npub fn value() {}\n',
    '#![cfg_attr(all(unix, not(test)), forbid(unused, unsafe_code), deny(warnings))]\npub fn value() {}\n',
  ]) {
    const ffi = (await analyze(source)).get('ffi')!;
    expect(ffi.findings, source).toEqual([]);
  }
});

it('rejects unsafe_code attributes that are not crate-level forbids', async () => {
  const rejection = 'Crate root must contain #![forbid(unsafe_code)]';
  for (const source of [
    '/* #![forbid(unsafe_code)] */\npub fn value() {}\n',
    'const S: &str = "#![forbid(unsafe_code)]";\npub fn value() {}\n',
    'mod nested { #![forbid(unsafe_code)] }\npub fn value() {}\n',
    '#![deny(unsafe_code)]\npub fn value() {}\n',
    '#![forbid(unused)]\npub fn value() {}\n',
    '#[forbid(unsafe_code)]\nfn value() {}\n',
    '#![cfg_attr(test, allow(unsafe_code))]\npub fn value() {}\n',
  ]) {
    const ffi = (await analyze(source)).get('ffi')!;
    expect(ffi.findings.map(finding => finding.message), source).toContain(rejection);
  }
});

it('permits internal unsafe and FFI under allow-internal while still enforcing prohibited dependencies', async () => {
  const allowed = await analyze(`unsafe fn syscall_wrapper() {}
#[link(name = "c")]
extern "C" { fn chflags(path: *const i8, flags: u32) -> i32; }
pub fn set_flags() { unsafe { let _ = chflags(core::ptr::null(), 0); } }
`, 'crates/pal/src/lib.rs', ['nix'], 'allow-internal');
  expect(allowed.get('ffi')!.findings).toEqual([]);
  expect(allowed.get('stub')!.findings).toEqual([]);
  expect(allowed.get('lint-suppression')!.findings).toEqual([]);

  const prohibited = await analyze(`extern crate nix;
pub fn bad() { let _ = nix::unistd::getpid(); }
`, 'crates/pal/src/lib.rs', ['nix'], 'allow-internal');
  expect(prohibited.get('ffi')!.findings.map(finding => finding.message)).toContain('Prohibited native crate referenced: nix');
});
