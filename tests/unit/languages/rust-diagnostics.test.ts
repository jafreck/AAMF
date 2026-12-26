import { expect, it } from 'vitest';
import { language } from '../../../src/languages/index.ts';
import { filterRustDiagnostics } from '../../../src/languages/packs/rust/diagnostics.ts';

const multipleUnused = [
  '   Compiling dep_a v0.1.0 (/work/dep_a)',
  'warning: unused variable: `x`',
  ' --> member_a/src/lib.rs:2:9',
  '  |',
  '2 |     let x = 1;',
  '  |         ^ help: if this is intentional, prefix it with an underscore: `_x`',
  '  |',
  '  = note: `#[warn(unused_variables)]` (part of `#[warn(unused)]`) on by default',
  '',
  'warning: `member_a` (lib) generated 1 warning',
  'warning: unused dependency `dep_a`',
  ' --> member_a/Cargo.toml:7:1',
  '  |',
  '7 | dep_a = { path = "../dep_a" }',
  '  | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^',
  '  |',
  '  = note: `cargo::unused_dependencies` is set to `warn` by default',
  'help: consider removing the dependency on `dep_a`',
  'warning: unused dependency `dep_b`',
  ' --> member_a/Cargo.toml:8:1',
  '  |',
  '8 | dep_b = { path = "../dep_b" }',
  '  | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^',
  '  |',
  'help: consider removing the dependency on `dep_b`',
  'warning: `member_a` (manifest) generated 2 warnings',
  '    Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.51s',
].join('\n');

it.each(['scaffold', 'unit'] as const)('filters unused dependency warnings in %s scope while preserving other diagnostics', scope => {
  const filtered = filterRustDiagnostics(multipleUnused, scope);
  expect(filtered).not.toContain('unused dependency');
  expect(filtered).not.toContain('cargo::unused_dependencies');
  expect(filtered).not.toContain('(manifest) generated');
  expect(filtered).toContain('Compiling dep_a v0.1.0');
  expect(filtered).toContain('warning: unused variable: `x`');
  expect(filtered).toContain('warning: `member_a` (lib) generated 1 warning');
  expect(filtered).toContain('Finished `dev` profile');
});

it.each(['workspace', 'cold', 'task'] as const)('preserves unused dependency warnings in %s scope', scope => {
  expect(filterRustDiagnostics(multipleUnused, scope)).toBe(multipleUnused);
});

it('handles build, dev, and table-style unused dependency blocks and resets counts per manifest summary', () => {
  const output = [
    'warning: unused build dependency `dep_a`',
    '  --> member_a/Cargo.toml:11:1',
    '   |',
    '11 | dep_a = { path = "../dep_a" }',
    '   | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^',
    '   |',
    '   = note: `cargo::unused_dependencies` is set to `warn` by default',
    'help: consider removing the dependency on `dep_a`',
    'warning: `member_a` (manifest) generated 1 warning',
    'warning: unused dev dependency `dep_b`',
    ' --> member_b/Cargo.toml:6:15',
    '  |',
    '6 | [dev-dependencies.dep_b]',
    '  |                   ^^^^^^',
    '  |',
    'help: consider removing the dependency on `dep_b`',
    'warning: `member_b` (manifest) generated 1 warning',
  ].join('\n');
  expect(filterRustDiagnostics(output, 'unit')).toBe('');
});

it('decrements mixed manifest warning summaries and updates singular/plural wording', () => {
  const output = [
    'warning: unused dependency `dep_a`',
    ' --> member_a/Cargo.toml:7:1',
    '  |',
    '7 | dep_a = { path = "../dep_a" }',
    '  | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^',
    '  |',
    '  = note: `cargo::unused_dependencies` is set to `warn` by default',
    'help: consider removing the dependency on `dep_a`',
    'warning: other manifest lint',
    'warning: `member_a` (manifest) generated 2 warnings',
    'warning: unused dependency `dep_b`',
    ' --> member_b/Cargo.toml:7:1',
    '  |',
    '7 | dep_b = { path = "../dep_b" }',
    '  | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^',
    'warning: other lint 1',
    'warning: other lint 2',
    'warning: `member_b` (manifest) generated 3 warnings',
  ].join('\n');
  expect(filterRustDiagnostics(output, 'scaffold')).toBe([
    'warning: other manifest lint',
    'warning: `member_a` (manifest) generated 1 warning',
    'warning: other lint 1',
    'warning: other lint 2',
    'warning: `member_b` (manifest) generated 2 warnings',
  ].join('\n'));
});

it('never filters denied unused dependency errors', () => {
  const output = [
    'error: unused dependency `dep_a`',
    ' --> member_a/Cargo.toml:7:1',
    '  |',
    '7 | dep_a = { path = "../dep_a" }',
    '  | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^',
    'error: could not compile `member_a`',
  ].join('\n');
  expect(filterRustDiagnostics(output, 'unit')).toBe(output);
});

it('preserves CRLF line endings on kept lines', () => {
  const output = [
    'warning: unused dependency `dep_a`',
    ' --> member_a/Cargo.toml:7:1',
    '  |',
    '7 | dep_a = { path = "../dep_a" }',
    '  | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^',
    'warning: `member_a` (manifest) generated 1 warning',
    'Finished `dev` profile',
  ].join('\r\n');
  expect(filterRustDiagnostics(output, 'unit')).toBe('Finished `dev` profile');
  const mixed = [
    'warning: unused dependency `dep_a`',
    'warning: other manifest lint',
    'warning: `member_a` (manifest) generated 2 warnings',
  ].join('\r\n');
  expect(filterRustDiagnostics(mixed, 'unit')).toBe([
    'warning: other manifest lint',
    'warning: `member_a` (manifest) generated 1 warning',
  ].join('\r\n'));
});

it('handles workspace lint notes, secondary spans, suggestion diffs, and separator blank lines', () => {
  const output = [
    'warning: unused dependency `dep_a`',
    ' --> member_a/Cargo.toml:7:1',
    '  |',
    '7 | dep_a = { path = "../dep_a" }',
    '  | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^',
    '  |',
    '  = note: `cargo::unused_dependencies` is set to `warn` in `[lints]`',
    'note: the lint level is defined here',
    ' ::: Cargo.toml:5:1',
    '7 - dep_a = { path = "../dep_a" }',
    '7 +',
    'help: consider removing the dependency on `dep_a`',
    '',
    'warning: unused dependency `dep_b`',
    ' --> member_a/Cargo.toml:8:1',
    '  |',
    '8 | dep_b = { path = "../dep_b" }',
    '  | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^',
    'help: consider removing the dependency on `dep_b`',
    '',
    'warning: `member_a` (manifest) generated 2 warnings',
    '    Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.12s',
  ].join('\n');
  expect(filterRustDiagnostics(output, 'unit')).toBe(
    '    Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.12s',
  );
});

it('resets removed counts on crate boundaries and strips stale summary suffixes when decrementing', () => {
  const output = [
    'warning: unused dependency `dep_a`',
    ' --> member_a/Cargo.toml:7:1',
    '  |',
    '7 | dep_a = "1.0"',
    '  | ^^^^^^^^^^^^^',
    '   Compiling member_b v0.1.0 (/work/member_b)',
    'warning: other manifest lint',
    'warning: `member_b` (manifest) generated 1 warning',
    'warning: unused dependency `dep_c`',
    ' --> member_c/Cargo.toml:7:1',
    '  |',
    '7 | dep_c = "1.0"',
    '  | ^^^^^^^^^^^^^',
    'warning: other lint 1',
    'warning: other lint 2',
    'warning: `member_c` (manifest) generated 3 warnings (1 duplicate)',
  ].join('\n');
  expect(filterRustDiagnostics(output, 'unit')).toBe([
    '   Compiling member_b v0.1.0 (/work/member_b)',
    'warning: other manifest lint',
    'warning: `member_b` (manifest) generated 1 warning',
    'warning: other lint 1',
    'warning: other lint 2',
    'warning: `member_c` (manifest) generated 2 warnings',
  ].join('\n'));
});

it('preserves filterDiagnostics through language overrides', () => {
  const pack = language({ languages: { rust: { aliases: ['rust-custom'], sourceExtensions: [], defaultCommands: {} } } }, 'rust');
  expect(pack.environment.filterDiagnostics).toBe(filterRustDiagnostics);
});
