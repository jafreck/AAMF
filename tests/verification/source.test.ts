import { scriptCommands } from '../helpers/sandbox.ts';
import { fixture } from '../helpers/verification.ts';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.restoreAllMocks());

it('analyzes actual JS syntax and fails closed on unresolved native delegation', async () => {
  const { spec, put, verify } = await fixture();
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
      name: 'source-policy', passed: false, findings: [{ category, paths: ['src/index.js'] }],
    });
  }
  await put('src/index.js', `${text}\nexport function load(name) { return import(name) }`);
  expect((await verify()).at(-1)?.diagnostics).toContain('unavailable');
  spec.policy.waivers.push({ id: 'bridge', scope: 'source-policy-unavailable:ffi', approvedBy: 'lead', reason: 'reviewed' });
  expect((await verify())[1]).toMatchObject({ name: 'source-policy', passed: true, waiver: 'bridge' });
});

it('requires the analyzer to cover every applicable profile, rule and path exactly once', async () => {
  const { spec, verify } = await fixture();
  spec.source.buildProfiles = [{ name: 'debug', defines: ['DEBUG'] }, { name: 'prod', defines: [] }];
  spec.policy.sourcePolicyCommand = 'analyze';
  spec.target.commands = { test: 'test', testRunner: 'json', build: 'build' };
  interface Request {
    version: number; requestId: string; treeOid: string; profileId: string;
    profiles: { id: string }[]; paths: string[]; rules: string[];
  }
  function report({ version, requestId, treeOid, profileId, profiles, paths, rules }: Request) {
    const checks = profiles.flatMap(({ id }) => rules.map(rule => ({
      profile: id, rule, status: 'complete', coveredPaths: paths, findings: [],
    })));
    return { version, requestId, treeOid, profileId, analyzer: 'fixture/v1', checks };
  }
  type Alter = (response: ReturnType<typeof report>) => void;
  let alter: Alter = () => {};
  scriptCommands(async ({ command, stdin }) => {
    if (command === 'build') return {};
    if (command === 'test') return { stdout: '{"total":1,"passed":1,"skipped":0,"failed":0}' };
    expect(command).toBe('analyze');
    const response = report(JSON.parse(stdin!));
    alter(response);
    return { stdout: JSON.stringify(response) };
  });
  expect((await verify()).filter(gate => gate.passed).map(gate => gate.name)).toEqual([
    'manifest-policy', 'source-policy', 'workspace-build:debug', 'workspace-build:prod', 'workspace-test',
  ]);
  const changes: Alter[] = [
    ({ checks }) => checks.pop(), ({ checks }) => { checks[0].coveredPaths = []; },
    ({ checks }) => checks.push(checks[0]), response => { response.treeOid = 'wrong'; },
    response => { response.profileId = 'wrong'; }, response => { response.requestId = 'wrong'; },
    ({ checks }) => Object.assign(checks[0], { status: 'unavailable', reason: 'no analyzer' }),
  ];
  for (alter of changes) {
    expect((await verify()).at(-1)).toMatchObject({ name: 'source-policy', passed: false });
  }
});
