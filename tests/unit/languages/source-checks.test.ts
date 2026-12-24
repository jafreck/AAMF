import { expect, it } from 'vitest';
import { rustSourceChecks } from '../../../src/languages/packs/rust/checks.ts';
import { javascriptSourceChecks } from '../../../src/languages/packs/node/checks.ts';
import type { SourceRule, ToolJob } from '../../../src/languages/index.ts';

const rustRules: SourceRule[] = ['stub', 'ffi', 'lint-suppression'];
const jsRules: SourceRule[] = ['ffi', 'lint-suppression'];

function clippyLine(code: string, message: string, file: string, line: number) {
  return JSON.stringify({
    reason: 'compiler-message',
    message: {
      level: 'error',
      message,
      code: { code },
      spans: [{ file_name: file, line_start: line, is_primary: true }],
    },
  });
}

it('maps live clippy and cargo metadata JSON into Rust source-check findings', async () => {
  const path = 'src/lib.rs';
  const commands: string[] = [];
  const job: ToolJob = {
    cwd: '/work',
    root: '/scratch',
    paths: [path],
    async run(command) {
      commands.push(command);
      if (command.startsWith('cargo clippy')) {
        return {
          exitCode: 101,
          stdout: [
            clippyLine('clippy::todo', 'not yet implemented', path, 2),
            clippyLine('unsafe_code', 'usage of unsafe block', path, 3),
            clippyLine('clippy::allow_attributes', 'usage of an allow attribute', path, 4),
            clippyLine('dead_code', 'unrelated lint', path, 5),
          ].join('\n'),
        };
      }
      if (command.startsWith('cargo metadata')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            packages: [{ name: 'nix', source: 'registry+https://crates.io', targets: [] }],
          }),
        };
      }
      throw new Error(`Unexpected command: ${command}`);
    },
  };
  const report = await rustSourceChecks.analyze(job, {
    paths: [path],
    rules: rustRules,
    profiles: [{ id: 'default', defines: [] }],
    ffi: 'forbid',
    prohibitedDependencies: ['nix'],
  });
  expect(report.analyzer).toBe('rust-clippy/1');
  expect(commands[0]).toContain('-F unsafe_code');
  expect(commands[0]).toContain('-D clippy::todo');
  expect(commands[0]).toContain('-D clippy::unimplemented');
  expect(commands[0]).toContain('-D clippy::allow_attributes');
  const byRule = new Map(report.results.map(result => [result.rule, result.findings]));
  expect(byRule.get('stub')).toEqual([{ path, line: 2, message: 'not yet implemented' }]);
  expect(byRule.get('lint-suppression')).toEqual([{ path, line: 4, message: 'usage of an allow attribute' }]);
  expect(byRule.get('ffi')).toEqual([
    { path, line: 3, message: 'usage of unsafe block' },
    { path, message: 'Prohibited crate present in dependency graph: nix' },
  ]);
});

it('maps live oxlint JSON into JS/TS source-check findings', async () => {
  const path = 'src/index.js';
  const commands: string[] = [];
  const job: ToolJob = {
    cwd: '/work',
    root: process.cwd(),
    paths: [path],
    async run(command) {
      commands.push(command);
      return {
        exitCode: 1,
        stdout: JSON.stringify({
          diagnostics: [
            {
              code: 'typescript(ban-ts-comment)',
              message: 'Do not use @ts-ignore',
              filename: path,
              labels: [{ span: { line: 1 } }],
            },
            {
              code: 'eslint(no-restricted-imports)',
              message: 'Native delegation via node:child_process',
              filename: path,
              labels: [{ span: { line: 2 } }],
            },
          ],
        }),
      };
    },
  };
  const report = await javascriptSourceChecks.analyze(job, {
    paths: [path],
    rules: jsRules,
    profiles: [{ id: 'default', defines: [] }],
    ffi: 'forbid',
    prohibitedDependencies: [],
  });
  expect(report.analyzer).toBe('oxlint/1');
  expect(commands[0]).toContain('--format json');
  const byRule = new Map(report.results.map(result => [result.rule, result.findings]));
  expect(byRule.get('lint-suppression')).toEqual([{ path, line: 1, message: 'Do not use @ts-ignore' }]);
  expect(byRule.get('ffi')).toEqual([{ path, line: 2, message: 'Native delegation via node:child_process' }]);
});
