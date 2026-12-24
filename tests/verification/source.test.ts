import { scriptCommands } from '../helpers/sandbox.ts';
import { fixture } from '../helpers/verification.ts';
import { afterEach, expect, it, vi } from 'vitest';
import { language } from '../../src/languages/index.ts';
import type { Pack, SourceCheckReport, SourceChecks } from '../../src/languages/model.ts';
import { disposable } from '../../src/verification/sandbox.ts';
import { sourceChecks } from '../../src/verification/source-checks.ts';

afterEach(() => vi.restoreAllMocks());

it('analyzes actual JS syntax and fails closed on unresolved native delegation', async () => {
  const { spec, put, verify } = await fixture();
  spec.verification.assurance = 'certified';
  scriptCommands(async () => ({ exitCode: 1 }));
  const text = 'export const answer = 42;';
  await put('src/index.js', `${text}\nconst documentation = "// @ts-ignore";`);
  expect((await verify())[1].passed).toBe(true);
  for (const [category, snippet] of [
    ['stub', 'throw new Error("not implemented");'],
    ['ffi', 'import { exec } from "node:child_process";'],
    ['lint-suppression', '// @ts-ignore'],
  ]) {
    await put('src/index.js', `${snippet}\n${text}`);
    expect((await verify()).at(-1)).toMatchObject({
      name: 'source-checks', passed: false, findings: [{ category, paths: ['src/index.js'] }],
    });
  }
  await put('src/index.js', `${text}\nexport function load(name) { return import(name) }`);
  expect((await verify()).at(-1)?.diagnostics).toContain('unavailable');
  spec.policy.waivers.push({ id: 'bridge', scope: 'source-checks-unavailable:ffi', approvedBy: 'lead', reason: 'reviewed' });
  expect((await verify())[1]).toMatchObject({ name: 'source-checks', passed: true, waiver: 'bridge' });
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
  expect(await run(custom)).toBe('fixture/v1: 6 checks covering 2 files');

  report = { analyzer: 'fixture/v1', results: results(['stub', 'ffi']) };
  await expect(run(custom)).rejects.toThrow(/did not report lint-suppression/);
  report = { analyzer: 'fixture/v1', results: [...results(base.sourceChecks!.rules), { rule: 'stub', findings: [] }] };
  await expect(run(custom)).rejects.toThrow(/invalid result/);
  report = {
    analyzer: 'fixture/v1',
    results: [{ rule: 'stub', findings: [{ path: 'src/other.js', line: 1, message: 'Placeholder' }] },
      { rule: 'ffi', findings: [] }, { rule: 'lint-suppression', findings: [] }],
  };
  await expect(run(custom)).rejects.toThrow(/invalid finding/);
  report = {
    analyzer: 'fixture/v1',
    results: [{ rule: 'stub', findings: [] }, { rule: 'ffi', findings: [], unavailable: 'no analyzer' },
      { rule: 'lint-suppression', findings: [] }],
  };
  await expect(run(custom)).rejects.toThrow(/Source-checks unavailable \(debug:ffi\): no analyzer/);
  const waived: string[] = [];
  report = {
    analyzer: 'fixture/v1',
    results: [{ rule: 'stub', findings: [] }, { rule: 'ffi', findings: [], unavailable: 'no analyzer' },
      { rule: 'lint-suppression', findings: [] }],
  };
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
