import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  binding, bindVerificationEnvironment, canonical, compilerProfile, ConfigurationError, digest, explain, load, planProfile,
  pinVerificationTools, schema, sessionSettings, verificationProfile, type Spec,
} from '../src/spec.ts';

const directory = join(import.meta.dirname, `.config-${randomUUID()}`);
const file = join(directory, 'migration.config.json');
const source = { path: './source', language: 'ts' };
const target = { outputPath: './target', language: 'rs' };
const minimal = { projectName: 'example', source, target };

function config(overrides: Record<string, unknown> = {}) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(file, JSON.stringify({ ...minimal, ...overrides }));
  return load(file);
}

afterEach(() => rmSync(directory, { recursive: true, force: true }));

it('normalizes ordered input, canonicalizes roots and resolves frozen pack/host settings', () => {
  mkdirSync(join(directory, 'real'), { recursive: true });
  symlinkSync('real', join(directory, 'alias'), 'dir');
  const spec = config({
    guidance: 'Preserve wire format.',
    source: {
      path: './alias', language: ['TS', 'python'], languages: ['typescript', 'js'],
      exclude: ['build', './lib/generated/', 'build', 'vendor/**'],
      buildProfiles: [
        { name: 'portable' }, { name: 'host', platform: `${process.platform}-${process.arch}` },
        { name: 'other', platform: process.platform === 'linux' ? 'darwin' : 'linux' },
      ],
      assets: [
        { path: 'fixture.bin', kind: 'fixture', targetPath: 'skip.bin' },
        { path: 'icon.png', targetPath: 'assets/icon.png' }, { path: 'reference.pdf' },
      ],
    },
    target: { ...target, outputPath: 'alias/missing/output', commands: { build: 'custom build' } },
    languages: { rust: { defaultCommands: { test: 'custom test' } } },
    agents: { runtime: 'replay', replayDir: 'replay' },
  });
  expect(spec.source).toMatchObject({
    path: join(directory, 'real'), language: 'typescript', languages: ['typescript', 'python', 'javascript'],
    include: ['**/*'], branch: 'main', exclude: ['**/build', '**/build/**', 'lib/generated', 'lib/generated/**', 'vendor/**'],
  });
  expect(spec.guidance).toEqual(['Preserve wire format.']);
  expect(spec.source.assets.map(item => item.role)).toEqual(['fixture', 'deliverable', 'reference']);
  expect(spec.target.outputPath).toBe(join(directory, 'real', 'missing', 'output'));
  expect(spec.pipeline.stateDir).toBe(join(directory, '.aamf'));
  expect(spec.agents.replayDir).toBe(join(directory, 'replay'));
  expect(spec.target.commands).toMatchObject({ build: 'custom build', test: 'custom test', testRunner: 'cargo' });
  expect(() => spec.source.assets.push({ path: 'new', kind: 'reference' })).toThrow();
  expect(() => { spec.pipeline.wideUnit.minEstimatedLines = 1; }).toThrow();
  const report = explain(spec);
  expect(report.profiles).toEqual(['portable', 'host']);
  const provenance = Object.fromEntries(report.settings.map(item => [item.path.join('.'), item.origin]));
  expect(provenance).toMatchObject({
    'target.commands.build': 'explicit', 'target.commands.test': 'pack override', 'target.commands.testRunner': 'pack',
    'pipeline.stateDir': 'default', 'policy.ffi': 'derived',
  });
  expect(JSON.stringify(sessionSettings(spec))).not.toMatch(/custom build|custom test|Preserve wire format/);
});

it('resolves delegation by migration style and rejects conflicts', () => {
  for (const [style, ffi] of Object.entries({
    'native-rewrite': 'forbid', 'framework-upgrade': 'forbid', 'idiomatic-redesign': 'forbid',
    'safe-bindings': 'allow-internal', 'incremental-strangler': 'allow',
  })) {
    expect(schema.parse({ ...minimal, policy: { style } }).policy.ffi).toBe(ffi);
    expect(() => config({ policy: { style, ffi: ffi === 'forbid' ? 'allow' : 'forbid' } })).toThrow(/ffi/);
  }
});

it('fails closed on invalid cross-field settings, ambiguous identities and production confinement bypasses', () => {
  for (const overrides of [
    { source: { ...source, language: [] } },
    { source: { ...source, buildProfiles: [{ name: 'same' }, { name: 'same' }] } },
    { source: { ...source, assets: [{ path: 'missing', role: 'deliverable' }] } },
    { source: { ...source, assets: [{ path: 'a', targetPath: 'x' }, { path: 'b', targetPath: 'x' }] } },
    { target: { ...target, language: 'missing' } }, { languages: { other: { sourceExtension: 'xyz', aliases: ['ts'] } } },
    { policy: { prohibitedDependencies: ['bad'], allowedDependencies: ['bad'] } },
    { agents: { runtime: 'replay' } }, { agents: { runtime: 'claude-code', byRole: { auditor: { effort: 'minimal' } } } },
    { agents: { runtime: 'claude-code', retryEscalation: { onAttempt: 2, context: 'long_context' } } },
    { pipeline: { confinement: { enabled: false } } }, { version: 2 },
  ]) expect(() => config(overrides)).toThrow(ConfigurationError);
  expect(() => config({ target: { ...target, commands: { biuld: 'no' } } })).toThrow(/target.commands.*biuld/);
  writeFileSync(file, '{');
  expect(() => load(file)).toThrow(/Invalid JSON/);
});

it('separates immutable setup, proposal settings, verification, auditing and future work', () => {
  const baseline = config({
    oracle: { captureCommand: 'capture', verifyCommand: 'verify' },
    source: { ...source, assets: [{ path: 'sample', notes: 'original' }] },
  });
  function changes(update: (spec: Spec) => void) {
    const modified = structuredClone(baseline);
    update(modified);
    pinVerificationTools(modified);
    const profiles = { source: binding, proposal: planProfile, compiler: compilerProfile, proof: verificationProfile };
    return Object.entries(profiles).filter(([, profile]) => canonical(profile(modified)) !== canonical(profile(baseline)))
      .map(([name]) => name);
  }
  expect(changes(s => { s.source.branch = 'release'; })).toEqual(['source']);
  expect(changes(s => { s.oracle!.captureCommand = 'recapture'; })).toEqual(['source', 'compiler', 'proof']);
  expect(changes(s => { s.pipeline.wideUnit.minParallelWidth++; })).toEqual(['proposal']);
  expect(changes(s => { s.policy.apiCompatibility = 'strict'; })).toEqual(['proposal', 'compiler', 'proof']);
  expect(changes(s => { s.target.commands.dependencyGraph = 'resolve'; })).toEqual(['compiler', 'proof']);
  expect(changes(s => { s.policy.waivers.push({ id: 'W', scope: 'test', approvedBy: 'owner', reason: 'empty' }); }))
    .toEqual(['compiler', 'proof']);
  expect(changes(s => { s.verification.sampleRate = 1; })).toEqual(['proof']);
  expect(changes(s => {
    s.source.assets[0].notes = 'display only';
    s.verification.maxTaskRetries++;
    s.verification.stage4ParallelWidth++;
    s.agents.tiers.fast = { model: 'new' };
    s.agents.tokenBudget = 100;
    s.guidance = ['new'];
  })).toEqual([]);
});

it('pins external scripts by bytes once per load and separates capture from verification', () => {
  mkdirSync(directory);
  const verifier = join(directory, 'external checker.mjs');
  const capture = join(directory, 'capture.mjs');
  writeFileSync(verifier, 'process.exit(0)');
  writeFileSync(capture, 'process.exit(0)');
  const input = {
    target: { ...target, language: 'js' },
    oracle: { captureCommand: `node "${capture}"`, verifyCommand: `true && node '${verifier}'` },
  };
  const original = config(input);
  const before = verificationProfile(original);
  writeFileSync(verifier, 'process.exit(1)');
  expect(verificationProfile(original)).toBe(before);
  const changed = load(file);
  expect(binding(changed)).toEqual(binding(original));
  expect(compilerProfile(changed)).not.toBe(compilerProfile(original));
  expect(verificationProfile(changed)).not.toBe(before);
  writeFileSync(capture, 'process.exit(1)');
  expect(binding(load(file))).not.toEqual(binding(changed));
  rmSync(verifier);
  expect(() => load(file)).toThrow(/missing or unreadable/);
});

it('invalidates verification after replacing an installed module without changing its interpreter', async () => {
  const env = join(directory, 'env');
  execFileSync('python3', ['-m', 'venv', '--without-pip', env]);
  const python = join(env, 'bin', 'python3');
  const packages = execFileSync(python, ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'],
    { encoding: 'utf8' }).trim();
  const checker = join(packages, 'example_verifier.py');
  const spec = config({ target: { ...target, language: 'js', commands: { test: `"${python}" -m example_verifier` } } });
  await expect(bindVerificationEnvironment(spec)).rejects.toThrow(/Cannot fingerprint/);
  writeFileSync(checker, 'raise RuntimeError("the probe must not import me")\n');
  await bindVerificationEnvironment(spec);
  const profile = verificationProfile(spec);
  const inputs = binding(spec);
  writeFileSync(checker, 'raise RuntimeError("updated")\n');
  const changed = load(file);
  await bindVerificationEnvironment(changed);
  expect(binding(changed)).toEqual(inputs);
  expect(verificationProfile(changed)).not.toBe(profile);
}, 30000);

it('pins PATH executables but does not inspect relative target files or credential arguments', () => {
  mkdirSync(join(directory, 'target'), { recursive: true });
  const tool = join(directory, 'sample-compiler');
  const local = join(directory, 'target', 'check.js');
  const credential = join(directory, 'private.js');
  writeFileSync(tool, '#!/bin/sh\nexit 0', { mode: 0o755 });
  writeFileSync(local, 'original');
  writeFileSync(credential, 'first');
  vi.stubEnv('PATH', `${directory}${delimiter}${process.env.PATH}`);
  try {
    const spec = config({
      target: { ...target, language: 'js', commands: { build: `sample-compiler --token '${credential}' && node ./check.js` } },
    });
    writeFileSync(local, 'changed in operator checkout');
    writeFileSync(credential, 'second');
    expect(verificationProfile(load(file))).toBe(verificationProfile(spec));
    writeFileSync(tool, '#!/bin/sh\nexit 1');
    expect(verificationProfile(load(file))).not.toBe(verificationProfile(spec));
  } finally {
    vi.unstubAllEnvs();
  }
});

it('refuses unverifiable command substitutions, unbound script variables and path escapes', () => {
  for (const sourcePolicyCommand of ['"$TOOL" --check', 'node "$CHECKER"', 'node "$(which checker)"', 'node ../checker.js']) {
    expect(() => config({ policy: { sourcePolicyCommand } })).toThrow(/Cannot pin/);
  }
});

it('binds effective pack settings and overrides without invalidating for unused declarations', () => {
  const baseline = config();
  const defaults = config({ target: { ...target, commands: baseline.target.commands } });
  const unused = config({ languages: { python: { promptHints: ['hint'], defaultCommands: { build: 'other' } } } });
  const structure = config({ languages: { rust: { unitRootBarrels: ['api.rs'] } } });
  const compiler = config({ languages: { rust: { defaultCommands: { build: 'different' } } } });
  const selection = config({ languages: { typescript: { sourceExtensions: ['.custom'] } } });
  for (const profile of [binding, planProfile, compilerProfile, verificationProfile]) {
    expect(profile(defaults)).toEqual(profile(baseline));
    expect(profile(unused)).toEqual(profile(baseline));
  }
  expect(binding(selection)).not.toEqual(binding(baseline));
  expect(planProfile(structure)).not.toEqual(planProfile(baseline));
  expect(planProfile(compiler)).toEqual(planProfile(baseline));
  expect(verificationProfile(compiler)).not.toEqual(verificationProfile(baseline));
});

it('produces versioned, domain-separated stable identities across independent Node processes', () => {
  const input = { z: ['é', 'e\u0301'], a: new Set(['2', '1']), absent: undefined };
  const hash = digest('example', input);
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { digest } from './src/spec.ts';
    process.stdout.write(digest('example', { a: new Set(['1', '2']), z: ['é', 'e\\u0301'] }));
  `], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' });
  expect(output).toBe(hash);
  expect(digest('other', input)).not.toBe(hash);
  expect(digest('example', { ...input, absent: null })).not.toBe(hash);
  expect(digest('example', { ...input, z: input.z.toReversed() })).not.toBe(hash);
  expect(canonical({ '10': true, '2': false })).toBe('{"10":true,"2":false}');
  for (const value of [Number.NaN, Infinity, new Date(), [undefined], new Map()]) expect(() => canonical(value)).toThrow();
});
