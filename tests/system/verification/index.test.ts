import { SandboxService, type SandboxExecRequest } from '@cadre-dev/framework/runtime';
import { fixture } from '../../shared/verification.ts';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

function scriptCommands(run: (request: SandboxExecRequest) => Promise<{ stdout?: string; stderr?: string; exitCode?: number }>) {
  return vi.spyOn(SandboxService.prototype, 'exec').mockImplementation(async request => ({
    durationMs: 0, timedOut: false, exitCode: 0, stdout: '', stderr: '', ...await run(request),
  }));
}
import { unit, type Gate, type Verification } from '../../../src/contracts.ts';
import { language } from '../../../src/languages/index.ts';
import { preservesPosixMode } from '../../../src/platform.ts';
import { schema, verificationProfile, type Spec } from '../../../src/spec.ts';
import { assess, createFormat, createVerify, requiredGates } from '../../../src/verification/index.ts';
import { files, snapshot } from '../../../src/verification/tree.ts';
import { gates as scopeGates } from '../../behavior-corpus.ts';

const assurance = {
  scaffold: 'build-only', unit: 'tests-only', workspace: 'differential',
};

const isOxlintCheck = (command: string, args?: readonly string[]) => {
  const full = args?.length ? [command, ...args].join(' ') : command;
  return full.includes('oxlint') && full.includes('--format json');
};

const node = (code: string) => `node -e "${code}"`;

it('runs real Node evidence on disposable candidates without mutating the checkout', async () => {
  const { spec, env, verify } = await fixture();
  spec.target.commands.build = node(
    "const fs=require('fs');if(fs.existsSync('dist'))process.exit(1);fs.mkdirSync('dist');fs.writeFileSync('dist/cache','');",
  );
  const gates = await verify('workspace');
  expect(gates).toMatchObject([
    { name: 'manifest-policy', passed: true },
    { name: 'workspace-build', passed: true },
    { name: 'workspace-test', passed: true, diagnostics: 'node: 1 passed, 0 skipped' },
    { name: 'workspace-lint', passed: true },
  ]);
  expect(await readdir(env.cwd)).not.toContain('dist');
  expect(await readdir(join(spec.pipeline.stateDir, 'verification'))).toEqual([]);
});

it('uses custom packs, manifest package selectors and explicit unit boundaries', async () => {
  const { spec, put, verify } = await fixture();
  const passReport = Buffer.from('{"total":1,"passed":1,"failed":0,"skipped":0}').toString('base64');
  spec.languages.javascript = {
    aliases: ['es'], sourceExtension: 'js', sourceExtensions: ['.mjs'], defaultCommands: {
      unitBuild: node("if('{unit}'!=='@org/mod')process.exit(1);"),
      unitBoundaryCheck: node("if(process.env.AAMF_UNIT_PATH!=='lib')process.exit(1);"),
      unitTestRunner: 'json',
      unitTest: node(`process.stdout.write(Buffer.from('${passReport}','base64'));`),
    },
  };
  spec.target.language = 'ES';
  expect(language(spec, 'es')).toMatchObject({ extensions: ['.js', '.mjs'] });
  await put('lib/package.json', '{"name":"@org/mod"}');
  await put('lib/x.js', 'export const answer = 42');
  const member = unit.parse({ id: 'u', root: 'lib', packageName: 'declared', contract: 'api',
    publicBoundary: true, tasks: [{ id: 't', paths: ['lib/x.js'], sources: ['input'], description: 'port' }] });
  spec.oracle = {
    verifyCommand: node('process.exit(3);'),
  };
  const gates = await verify('unit', { unit: member });
  expect(gates.filter(g => g.passed).map(g => g.name)).toEqual([
    'manifest-policy', 'unit-build', 'unit-boundary', 'unit-test',
  ]);
  delete spec.languages.javascript.defaultCommands.unitBoundaryCheck;
  expect((await verify('unit', { unit: member })).at(-1)).toMatchObject({ name: 'unit-boundary', passed: false });
  await put('lib/package.json', '{}');
  spec.target.commands.unitBuild = node("if('{unit}'!=='declared')process.exit(1);");
  expect((await verify('unit', { unit: { ...member, publicBoundary: false } })).map(g => g.name)).toEqual([
    'manifest-policy', 'unit-build', 'unit-test',
  ]);
});

it('rechecks public and external boundaries and scoped lint on workspace heads', async () => {
  const { spec, env, put, verify } = await fixture();
  const member = (id: string, root: string) => unit.parse({
    id, root, contract: 'same answer', tasks: [
      { id: `port-${id}`, description: 'port', sources: ['input'], paths: [`${root}/index.js`] },
    ],
  });
  const units = [
    { ...member('core', 'src'), publicBoundary: true, packageName: 'overridden' },
    { ...member('api', 'facade'), contract: 'returns 42', publicBoundary: true, packageName: 'external' },
    member('internal', 'private'),
  ];
  await put('src/package.json', '{"type":"module","name":"@org/core"}');
  await put('facade/index.js', 'export const value = 42;');
  await put('private/index.js', 'export const version = 1;');
  spec.target.commands.unitBoundaryCheck = node(
    "const fs=require('fs'),p=require('path');if(process.env.AAMF_UNIT_ID==='internal'||'{unit}'!==process.env.AAMF_UNIT_PACKAGE||!fs.readFileSync(p.join(process.env.AAMF_UNIT_PATH,'index.js'),'utf8').includes('42'))process.exit(1);",
  );
  spec.target.commands.lint = node(
    "const key=process.env.AAMF_UNIT_ID+':'+process.env.AAMF_UNIT_PATH+':{unit}';if('{unit}'!==process.env.AAMF_UNIT_PACKAGE||!['core:src:@org/core','api:facade:external','internal:private:internal'].includes(key))process.exit(1);",
  );
  const head = async () => (await snapshot(env.cwd, await files(env.cwd), 'sha1')).tree;
  const tree = await head();
  const profile = verificationProfile(spec);
  const subject = { scope: 'workspace' as const, units, profile, tree };
  const gates = await verify('workspace', subject);
  expect(assess(spec, subject, gates)).toBe('tests-only');
  expect(gates.map(gate => gate.name)).toEqual([
    'manifest-policy', 'workspace-build', 'workspace-boundary:core', 'workspace-boundary:api',
    'workspace-test', 'workspace-lint:core', 'workspace-lint:api', 'workspace-lint:internal',
  ]);
  expect(assess(spec, subject, gates.filter(g => g.name !== 'workspace-boundary:api'))).toBe('blocked');
  expect(assess(spec, subject, gates.map(g => g.name === 'workspace-boundary:api'
    ? { ...gates[2], name: g.name } : g))).toBe('blocked');
  expect(assess(spec, { ...subject, units: units.map(u => ({ ...u, contract: 'new' })) }, gates)).toBe('blocked');
  await put('facade/index.js', 'export const value = -1;');
  const changed = await head();
  expect((await verify('workspace', { units, tree: changed, profile })).at(-1))
    .toMatchObject({ name: 'workspace-boundary:api', passed: false });
  expect((await verify('workspace')).at(-1)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('Scoped lint') });
});

it('binds exact proof to the tree, profile, stage, unit and complete suite', async () => {
  const { spec, verify, env } = await fixture();
  spec.oracle = {
    verifyCommand: node("if(!require('fs').readFileSync('src/index.js','utf8').includes('42'))process.exit(1);"),
  };
  const tree = (await snapshot(env.cwd, await files(env.cwd), 'sha1')).tree;
  const subject = { ...env, scope: 'workspace' as const, tree, stage: 5, profile: verificationProfile(spec) };
  const gates = await verify('workspace', subject);
  expect(assess(spec, subject, gates)).toBe('differential');
  expect(assess(spec, { ...subject, stage: 4 }, gates)).toBe('blocked');
  expect(assess(spec, subject, [...gates, gates[0]])).toBe('blocked');
  expect(assess(spec, subject, gates.slice(0, -1))).toBe('blocked');
  for (const mismatch of [{ tree: '0'.repeat(40) }, { profile: 'other' }]) {
    expect(assess(spec, { ...subject, ...mismatch }, gates)).toBe('blocked');
    expect(await verify('workspace', mismatch)).toMatchObject([{ name: 'verification', passed: false }]);
  }
  const member = unit.parse({ id: 'u', root: '.', contract: 'api',
    tasks: [{ id: 't', paths: ['src/index.js'], sources: ['input'], description: 'port' }] });
  const scoped = { ...subject, scope: 'unit' as const, unit: member, stage: 3 };
  const checks = await verify('unit', scoped);
  expect(assess(spec, scoped, checks)).toBe('tests-only');
  expect(assess(spec, { ...scoped, unit: { ...member, id: 'other' } }, checks)).toBe('blocked');
});

it('rejects empty, skipped-only, and malformed test suite evidence', async () => {
  const { spec, verify } = await fixture();
  spec.target.commands = { build: 'build', test: 'tests', testRunner: 'json' };
  let stdout = '{"total":0,"passed":0,"failed":0,"skipped":0}';
  const commands = scriptCommands(async ({ command, args }) => ({
    stdout: isOxlintCheck(command, args) ? '{"diagnostics":[]}' : command === 'tests' ? stdout : '',
  }));
  try {
    expect((await verify()).find(gate => gate.name === 'workspace-test')).toMatchObject({ passed: false, diagnostics: expect.stringContaining('No tests passed') });
    for (stdout of ['{"total":1,"passed":0,"failed":0,"skipped":1}', '1 passed']) {
      expect((await verify()).find(gate => gate.name === 'workspace-test')).toMatchObject({ name: 'workspace-test', passed: false });
    }
  } finally {
    commands.mockRestore();
  }
});

for (const scope of Object.keys(scopeGates) as Verification['scope'][]) describe(scope, () => {
  let spec: Spec;
  let subject: Verification;
  let evidence: Gate[];

  beforeAll(async () => {
    const root = await mkdtemp(resolve('.gate-corpus-'));
    const commands = scriptCommands(async ({ command, args, cwd, env }) => {
      if (isOxlintCheck(command, args)) return { stdout: '{"diagnostics":[]}' };
      const expected = join(env!.AAMF_SOURCE_PATH!, 'expected');
      switch (command) {
        case 'compare':
        case 'differential':
          return { exitCode: await readFile(join(cwd, 'value.js'), 'utf8') === await readFile(expected, 'utf8') ? 0 : 1 };
        case 'mutate': await writeFile(join(cwd, 'value.js'), '41'); break;
        case 'boundary': expect(env?.AAMF_UNIT_ID).toBe('lib'); break;
        case 'tests': return { stdout: JSON.stringify({ total: 1, passed: 1, skipped: 0, failed: 0 }) };
        case 'build':
        case 'lint lib':
        case 'lint':
        case 'format':
        case 'policy': break;
        default: throw new Error(`Unexpected command: ${command}`);
      }
      return {};
    });
    try {
      const sourceRoot = join(root, 'source');
      const cwd = join(root, 'target');
      await mkdir(sourceRoot);
      await mkdir(cwd);
      await writeFile(join(sourceRoot, 'expected'), '42');
      await writeFile(join(cwd, 'value.js'), '42');
      const scoped = scope === 'unit';
      spec = schema.parse({
        projectName: 'value', source: { language: 'typescript', path: sourceRoot },
        target: { language: 'javascript', outputPath: cwd, commands: {
          build: 'build', unitBoundaryCheck: 'boundary', test: 'tests', testRunner: 'json',
          lint: scoped ? 'lint {unit}' : 'lint', format: 'format',
        } },
        pipeline: { stateDir: join(root, 'state') },
        oracle: {
          verifyCommand: 'compare',
          differentialCommand: 'differential',
        },
      });
      const env = { cwd, sourceRoot, signal: new AbortController().signal };
      subject = {
        ...env, scope, tree: (await snapshot(cwd, await files(cwd), 'sha1')).tree, profile: verificationProfile(spec),
        unit: scoped ? unit.parse({
          id: 'lib', root: '.', contract: 'value', publicBoundary: true,
          tasks: [{ id: 'answer', paths: ['value.js'], sources: ['expected'], description: 'Export answer' }],
        }) : undefined,
      };
      evidence = await createVerify(spec)(subject);
    } finally {
      commands.mockRestore();
      await rm(root, { force: true, recursive: true });
    }
  });

  it('runs the exact applicable suite and awards scoped assurance', () => {
    expect(evidence, JSON.stringify(evidence)).toMatchObject(scopeGates[scope].map(name => ({ name, passed: true })));
    expect(assess(spec, subject, evidence)).toBe(assurance[scope]);
  });

  it.each(scopeGates[scope])('blocks missing or failed %s', name => {
    expect(assess(spec, subject, evidence.filter(gate => gate.name !== name))).toBe('blocked');
    const rejected = evidence.map(gate => gate.name === name ? { ...gate, passed: false } : gate);
    expect(assess(spec, subject, rejected)).toBe('blocked');
  });
});

it('requires per-unit build gates at scaffold scope when unitBuild and units are configured', () => {
  const spec = schema.parse({
    projectName: 'rust-ws',
    source: { path: 'source', language: 'typescript' },
    target: { outputPath: 'target', language: 'rust' },
  });
  expect(requiredGates(spec, {
    scope: 'scaffold',
    units: [
      { id: 'core', root: 'crates/core', contract: 'core', dependsOn: [], tasks: [{ id: 't1', description: 'd', sources: ['a.ts'], paths: ['crates/core/src/lib.rs'], dependsOn: [], obligations: [] }] },
      { id: 'app', root: 'crates/app', contract: 'app', dependsOn: ['core'], tasks: [{ id: 't2', description: 'd', sources: ['b.ts'], paths: ['crates/app/src/lib.rs'], dependsOn: [], obligations: [] }] },
    ],
  })).toEqual(['manifest-policy', 'scaffold-build', 'scaffold-unit-build:core', 'scaffold-unit-build:app']);
});

it('runs pack formatting inside a sandbox copy and copies back only allowed files', async () => {
  const root = await mkdtemp(resolve('.format-'));
  try {
    const cwd = join(root, 'target');
    await mkdir(join(cwd, 'crates/a/src'), { recursive: true });
    await mkdir(join(cwd, 'crates/b/src'), { recursive: true });
    await writeFile(join(cwd, 'Cargo.toml'), '[workspace]\nmembers = ["crates/a", "crates/b"]\n');
    await writeFile(join(cwd, 'crates/a/Cargo.toml'), '[package]\nname = "a"\nversion = "0.1.0"\n');
    await writeFile(join(cwd, 'crates/b/Cargo.toml'), '[package]\nname = "b"\nversion = "0.1.0"\n');
    await writeFile(join(cwd, 'crates/a/src/lib.rs'), 'pub fn a( ) {}\n');
    await writeFile(join(cwd, 'crates/b/src/lib.rs'), 'pub fn b( ) {}\n');
    const makeSpec = (lang: string, commands: Record<string, string> = {}) => schema.parse({
      projectName: 'fmt', source: { path: join(root, 'source'), language: 'typescript' },
      target: { outputPath: cwd, language: lang, commands },
      pipeline: { stateDir: join(root, 'state') },
    });
    expect(createFormat(makeSpec('javascript'))).toBeUndefined();
    expect(createFormat(makeSpec('rust', { format: 'custom-fmt --check' }))).toBeUndefined();
    const format = createFormat(makeSpec('rust'))!;
    const seen: string[] = [];
    const commands = scriptCommands(async request => {
      seen.push(request.args?.length ? [request.command, ...request.args].join(' ') : request.command);
      await writeFile(join(request.cwd, 'crates/a/src/lib.rs'), 'pub fn a() {}\n');
      await writeFile(join(request.cwd, 'crates/b/src/lib.rs'), 'should not copy back\n');
      return {};
    });
    try {
      await format(cwd, ['crates/a/src/lib.rs'], new AbortController().signal);
    } finally {
      commands.mockRestore();
    }
    expect(seen).toEqual([`cargo fmt --manifest-path ${preservesPosixMode() ? "'crates/a/Cargo.toml'" : 'crates/a/Cargo.toml'}`]);
    expect(await readFile(join(cwd, 'crates/a/src/lib.rs'), 'utf8')).toBe('pub fn a() {}\n');
    expect(await readFile(join(cwd, 'crates/b/src/lib.rs'), 'utf8')).toBe('pub fn b( ) {}\n');

    const timedOut = vi.spyOn(SandboxService.prototype, 'exec').mockImplementation(async request => {
      await writeFile(join(request.cwd, 'crates/a/src/lib.rs'), 'partial write\n');
      return { durationMs: 10, timedOut: true, cancelled: false, exitCode: -1, signal: 'SIGTERM', stdout: '', stderr: '' };
    });
    try {
      await expect(format(cwd, ['crates/a/src/lib.rs'], new AbortController().signal)).resolves.toBeUndefined();
      expect(await readFile(join(cwd, 'crates/a/src/lib.rs'), 'utf8')).toBe('pub fn a() {}\n');
    } finally {
      timedOut.mockRestore();
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
