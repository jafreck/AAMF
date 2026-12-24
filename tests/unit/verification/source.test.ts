import { scriptCommands } from '../../shared/sandbox.ts';
import { fixture } from '../../shared/verification.ts';
import { afterEach, expect, it, vi } from 'vitest';
import { language, type Pack, type SourceCheckReport, type SourceChecks } from '../../../src/languages/index.ts';
import { disposable } from '../../../src/verification/sandbox.ts';
import { sourceChecks } from '../../../src/verification/source-checks.ts';

afterEach(() => vi.restoreAllMocks());

it('runs live oxlint JSON source checks for JS/TS and reports findings by category', async () => {
  const { put, verify } = await fixture();
  const text = 'export const answer = 42;';
  await put('src/index.js', text);

  let diagnostics: unknown[] = [];
  scriptCommands(async request => {
    const full = request.args?.length ? [request.command, ...request.args].join(' ') : request.command;
    if (full.includes('oxlint') && full.includes('--format json')) {
      return { exitCode: diagnostics.length ? 1 : 0, stdout: JSON.stringify({ diagnostics }) };
    }
    return { exitCode: 1 };
  });

  expect((await verify())[1].passed).toBe(true);

  diagnostics = [{
    code: 'eslint(no-restricted-imports)',
    message: 'Native delegation via node:child_process',
    filename: 'src/index.js',
    labels: [{ span: { line: 1 } }],
  }];
  expect((await verify()).at(-1)).toMatchObject({
    name: 'source-checks', passed: false, findings: [{ category: 'ffi', paths: ['src/index.js'] }],
  });

  diagnostics = [{
    code: 'typescript(ban-ts-comment)',
    message: 'Do not use @ts-ignore',
    filename: 'src/index.js',
    labels: [{ span: { line: 1 } }],
  }];
  expect((await verify()).at(-1)).toMatchObject({
    name: 'source-checks', passed: false, findings: [{ category: 'lint-suppression', paths: ['src/index.js'] }],
  });
});

it('validates pack source-checks results against profiles, rules and covered paths', async () => {
  const { spec, env } = await fixture();
  spec.source.buildProfiles = [{ name: 'debug', defines: [] }, { name: 'prod', defines: [] }];
  const base = language(spec, 'javascript');
  let report: SourceCheckReport = { analyzer: 'fixture/v1', results: [] };
  const custom: Pack = {
    ...base,
    sourceChecks: { rules: base.sourceChecks!.rules, analyze: async () => report },
  };
  const run = async (analyzer: Pack, waive: (id: string) => void = () => {}) => {
    let result = '';
    await disposable(spec, env, async job => {
      result = await sourceChecks(spec, { scope: 'workspace' }, job, analyzer, waive);
    });
    return result;
  };
  const results = (rules: SourceChecks['rules']): SourceCheckReport['results'] =>
    rules.map(rule => ({ rule, findings: [] }));
  report = { analyzer: 'fixture/v1', results: results(base.sourceChecks!.rules) };
  expect(await run(custom)).toBe('fixture/v1: 4 checks covering 2 files');

  report = { analyzer: 'fixture/v1', results: results(['ffi']) };
  await expect(run(custom)).rejects.toThrow(/did not report lint-suppression/);
  report = { analyzer: 'fixture/v1', results: [...results(base.sourceChecks!.rules), { rule: 'ffi', findings: [] }] };
  await expect(run(custom)).rejects.toThrow(/invalid result/);
  report = {
    analyzer: 'fixture/v1',
    results: [{ rule: 'ffi', findings: [{ path: 'src/other.js', line: 1, message: 'Forbidden' }] },
      { rule: 'lint-suppression', findings: [] }],
  };
  await expect(run(custom)).rejects.toThrow(/invalid finding/);
  report = {
    analyzer: 'fixture/v1',
    results: [{ rule: 'ffi', findings: [], unavailable: 'no analyzer' },
      { rule: 'lint-suppression', findings: [] }],
  };
  await expect(run(custom)).rejects.toThrow(/Source-checks unavailable \(debug:ffi\): no analyzer/);
  const waived: string[] = [];
  spec.policy.waivers.push({ id: 'bridge', scope: 'source-checks-unavailable:ffi', approvedBy: 'lead', reason: 'reviewed' });
  expect(await run(custom, id => { waived.push(id); })).toContain('waived by bridge');
  expect(waived).toEqual(['bridge']);

  spec.policy.waivers = spec.policy.waivers.filter(waiver => waiver.id !== 'bridge');
  const partial: Pack = { ...base, sourceChecks: { rules: ['stub'], analyze: async () => ({ analyzer: 'fixture/v1', results: results(['stub']) }) } };
  await expect(run(partial)).rejects.toThrow(/source-checks support for ffi/);
  spec.policy.waivers.push(
    { id: 'ffi', scope: 'source-checks-unavailable:ffi', approvedBy: 'lead', reason: 'reviewed' },
    { id: 'lint', scope: 'source-checks-unavailable:lint-suppression', approvedBy: 'lead', reason: 'reviewed' },
  );
  expect(await run(partial, () => {})).toContain('waived by ffi; waived by lint');
});
