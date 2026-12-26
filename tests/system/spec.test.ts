import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  binding, canonical, ConfigurationError, digest, explain, load, planProfile,
  sessionSettings, verificationProfile, type Spec,
} from '../../src/spec.ts';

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
  expect(() => { spec.pipeline.maxLinesPerTask = 1; }).toThrow();
  const report = explain(spec);
  const provenance = Object.fromEntries(report.settings.map(item => [item.path.join('.'), item.origin]));
  expect(provenance).toMatchObject({
    'target.commands.build': 'explicit', 'target.commands.test': 'pack override', 'target.commands.testRunner': 'pack',
    'pipeline.stateDir': 'default', 'policy.apiCompatibility': 'default',
  });
  expect(JSON.stringify(sessionSettings(spec))).not.toMatch(/custom build|custom test|Preserve wire format/);
});

it('fails closed on invalid cross-field settings, ambiguous identities and production confinement bypasses', () => {
  for (const overrides of [
    { source: { ...source, language: [] } },
    { source: { ...source, assets: [{ path: 'missing', role: 'deliverable' }] } },
    { source: { ...source, assets: [{ path: 'a', targetPath: 'x' }, { path: 'b', targetPath: 'x' }] } },
    { target: { ...target, language: 'missing' } }, { languages: { other: { sourceExtension: 'xyz', aliases: ['ts'] } } },
    { policy: { prohibitedDependencies: ['bad'], allowedDependencies: ['bad'] } },
    { agents: { runtime: 'replay' } }, { agents: { runtime: 'claude-code', byRole: { auditor: { effort: 'minimal' } } } },
    { agents: { runtime: 'claude-code', retryEscalation: { onAttempt: 2, context: 'long_context' } } },
    { pipeline: { confinement: { enabled: false } } }, { version: 3 },
  ]) expect(() => config(overrides)).toThrow(ConfigurationError);
  expect(() => config({ target: { ...target, commands: { biuld: 'no' } } })).toThrow(/target.commands.*biuld/);
  writeFileSync(file, '{');
  expect(() => load(file)).toThrow(/Invalid JSON/);
});

it('separates immutable setup, proposal settings, verification, auditing and future work', () => {
  const baseline = config({
    oracle: { verifyCommand: 'verify' },
    source: { ...source, assets: [{ path: 'sample', notes: 'original' }] },
  });
  function changes(update: (spec: Spec) => void) {
    const modified = structuredClone(baseline);
    update(modified);
    const profiles = { source: binding, proposal: planProfile, proof: verificationProfile };
    return Object.entries(profiles).filter(([, profile]) => canonical(profile(modified)) !== canonical(profile(baseline)))
      .map(([name]) => name);
  }
  expect(changes(s => { s.source.branch = 'release'; })).toEqual(['source']);
  expect(changes(s => { s.oracle!.verifyCommand = 'reverify'; })).toEqual(['proof']);
  expect(changes(s => { s.pipeline.maxLinesPerTask++; })).toEqual(['proposal']);
  expect(changes(s => { s.policy.apiCompatibility = 'strict'; })).toEqual(['proposal', 'proof']);
  expect(changes(s => {
    s.source.assets[0].notes = 'display only';
    s.verification.maxTaskAuditFailures++;
    s.verification.maxParallelRepairs++;
    s.agents.tiers.fast = { model: 'new' };
    s.agents.tokenBudget = 100;
    s.guidance = ['new'];
  })).toEqual([]);
});

it('binds effective pack settings and overrides without invalidating for unused declarations', () => {
  const baseline = config();
  const defaults = config({ target: { ...target, commands: baseline.target.commands } });
  const unused = config({ languages: { python: { defaultCommands: { build: 'other' } } } });
  const structure = config({ languages: { rust: { unitRootBarrels: ['api.rs'] } } });
  const compiler = config({ languages: { rust: { defaultCommands: { build: 'different' } } } });
  const selection = config({ languages: { typescript: { sourceExtensions: ['.custom'] } } });
  for (const profile of [binding, planProfile, verificationProfile]) {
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
  `], { cwd: join(import.meta.dirname, '../..'), encoding: 'utf8' });
  expect(output).toBe(hash);
  expect(digest('other', input)).not.toBe(hash);
  expect(digest('example', { ...input, absent: null })).not.toBe(hash);
  expect(digest('example', { ...input, z: input.z.toReversed() })).not.toBe(hash);
  expect(canonical({ '10': true, '2': false })).toBe('{"10":true,"2":false}');
  for (const value of [Number.NaN, Infinity, new Date(), [undefined], new Map()]) expect(() => canonical(value)).toThrow();
});
