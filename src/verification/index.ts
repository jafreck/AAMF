import { dirname } from 'node:path/posix';
import type { Gate, Unit, Verification, Verify } from '../contracts.ts';
import { language, manifests, policy, resolveReporter, runTestsWithReporter } from '../languages/index.ts';
import { applicableProfiles, digest, verificationProfile, type Spec } from '../spec.ts';
import { GateFailure } from './findings.ts';
import { oracleCommands, oracleGates, type RecordGate } from './oracle.ts';
import { disposable, formatInSandbox, reconcileInSandbox, type Job } from './sandbox.ts';

export { captureBaseline, validateBaseline } from './oracle.ts';

type Subject = Pick<Verification, 'scope' | 'stage' | 'unit' | 'units' | 'baseline' | 'tree' | 'profile' | 'requiredTests'>;
type Selector = { AAMF_UNIT_ID: string; AAMF_UNIT_PATH: string; AAMF_UNIT_PACKAGE: string };

function selector(unit: Unit, manifestName?: string): Selector {
  const name = manifestName ?? unit.packageName ?? unit.id;
  if (!/^@?[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(name)) throw new Error(`Invalid unit package: ${name}`);
  return { AAMF_UNIT_ID: unit.id, AAMF_UNIT_PATH: unit.root, AAMF_UNIT_PACKAGE: name };
}

function suite(spec: Spec, subject: Subject) {
  const { scope, unit } = subject;
  const scoped = scope === 'unit';
  const workspace = scope === 'workspace' || scope === 'cold';
  const pack = language(spec, spec.target.language);
  const commands = { ...pack.commands, ...spec.target.commands };
  const units = workspace || scope === 'scaffold' ? subject.units ?? [] : [];
  const boundaries = workspace ? units.filter(member => member.publicBoundary || member.externalContract) : [];
  const scopedLint = commands.lint?.includes('{unit}');
  const scaffoldUnitBuilds = scope === 'scaffold' && Boolean(commands.unitBuild) && units.length > 0;
  const selectedUnits = scopedLint || scaffoldUnitBuilds ? units : boundaries;
  const selectors = new Map<string, Selector>();
  const vars: Record<string, string> = { AAMF_SCOPE: scope };
  type Run = (job: Job, waive: (id: string) => void) => Promise<string>;
  const steps: { name: string; run: Run }[] = [];
  function step(name: string, run: Run) {
    steps.push({ name, run });
  }
  step('manifest-policy', async (job, waive) => {
    if (!job.paths.length) throw new Error('Cannot verify an empty candidate');
    if (scoped !== !!unit) throw new Error(`Invalid ${scope} unit scope`);
    if (workspace && scopedLint && !units.length) throw new Error('Scoped lint requires the workspace units');
    if (new Set(units.map(member => member.id)).size !== units.length) throw new Error('Duplicate workspace unit');
    const result = await policy(spec, pack, job, unit?.root);
    if (result.waiver) waive(result.waiver);
    if (unit) {
      const selected = selector(unit, result.packageName);
      selectors.set(unit.id, selected);
      Object.assign(vars, pack.environment.unitEnv?.(spec), selected);
    } else if (selectedUnits.length) {
      const roots = new Set(selectedUnits.map(member => member.root));
      const names = new Map<string, string>();
      for (const [path, manifest] of await manifests(pack, job.cwd, job.paths)) {
        const root = dirname(path);
        if (!manifest.name || !roots.has(root)) continue;
        if (names.has(root)) throw new Error(`Ambiguous package selector in ${root}`);
        names.set(root, manifest.name);
      }
      for (const member of selectedUnits) {
        selectors.set(member.id, selector(member, names.get(member.root)));
      }
    }
    return result.diagnostics;
  });
  function expand(job: Job, value: string, selected?: Selector) {
    if (!selected && value.includes('{unit}')) throw new Error(`Unit selector in ${scope} command`);
    if (pack.environment.lockCommand) value = pack.environment.lockCommand(value, job.paths);
    return value.replaceAll('{unit}', selected?.AAMF_UNIT_PACKAGE ?? '');
  }
  function command(name: string, value?: string, options: { member?: Unit; extra?: Record<string, string> } = {}) {
    const run = async (job: Job) => {
      if (!value) throw new Error(`Missing ${name} command`);
      const member = options.member ?? unit;
      const selected = member && selectors.get(member.id);
      if (member && !selected) throw new Error(`Missing package selector for ${member.id}`);
      const result = await job.run(expand(job, value, selected), {
        ...vars, ...(options.member && pack.environment.unitEnv?.(spec)), ...selected, ...options.extra,
      });
      return [result.stdout, result.stderr].join('\n').trim() || 'Exit 0';
    };
    step(name, run);
    return run;
  }
  const build = scoped ? commands.unitBuild ?? commands.build : commands.build;
  const profiles = applicableProfiles(spec);
  const builds = profiles.map(item => command(`${scope}-build:${item.name}`, build, {
    extra: { AAMF_BUILD_PROFILE: item.name, AAMF_BUILD_PROFILE_DEFINES: item.defines.join('\n') },
  }));
  if (!builds.length) builds.push(command(`${scope}-build`, build));
  if (scope === 'scaffold') {
    if (scaffoldUnitBuilds) {
      for (const member of units) command(`scaffold-unit-build:${member.id}`, commands.unitBuild, { member });
    }
  } else {
    if (scope === 'unit' && (commands.unitBoundaryCheck || unit?.publicBoundary || unit?.externalContract)) {
      command('unit-boundary', commands.unitBoundaryCheck);
    }
    for (const member of boundaries) {
      command(`${scope}-boundary:${member.id}`, commands.unitBoundaryCheck, { member });
    }
    const test = scoped ? commands.unitTest ?? commands.test : commands.test;
    const runner = scoped ? commands.unitTestRunner ?? commands.testRunner : commands.testRunner;
    const stage = subject.stage ?? (scope === 'cold' ? 5 : 4);
    step(`${scope}-test`, async (job, waive) => {
      if (!test) throw new Error(`Missing ${scope}-test command`);
      const adapter = resolveReporter(runner);
      if (!adapter) throw new Error('A structured testRunner is required');
      return runTestsWithReporter(
        { ...job, requiredTests: subject.requiredTests },
        spec,
        expand(job, test, unit && selectors.get(unit.id)),
        adapter,
        vars,
        workspace ? `stage${stage}` : `${scope}-test`,
        waive,
      );
    });
    if (workspace && scopedLint) {
      for (const member of units) command(`${scope}-lint:${member.id}`, commands.lint, { member });
    } else if (commands.lint && (workspace || scopedLint)) command(`${scope}-lint`, commands.lint);
    if (workspace && commands.format) command(`${scope}-format`, commands.format);
  }
  return { steps, vars };
}

export function requiredGates(spec: Spec, subject: Subject): string[] {
  return [
    ...suite(spec, subject).steps.map(step => step.name),
    ...oracleCommands(spec, subject).map(([name]) => `oracle-${name}`),
  ];
}

function binding(subject: Subject) {
  const { scope, stage, unit, baseline, tree, profile, requiredTests } = subject;
  const units = scope === 'workspace' || scope === 'cold' || scope === 'scaffold' ? subject.units : undefined;
  const key = digest('verification-subject', { scope, stage, unit, units, baseline, tree, profile, requiredTests });
  return (name: string) => digest('verification-gate', { key, name });
}

export function assess(spec: Spec, subject: Subject, gates: readonly Gate[]) {
  if (!subject.tree || subject.profile !== verificationProfile(spec)
    || (subject.scope === 'unit') !== !!subject.unit) return 'blocked';
  const expected = requiredGates(spec, subject);
  const key = binding(subject);
  if (gates.length !== expected.length || gates.some((gate, i) => !gate.passed || gate.name !== expected[i]
    || gate.findings?.length || !('binding' in gate) || gate.binding !== key(gate.name))) return 'blocked';
  if (expected.includes('oracle-verify')) {
    return 'differential';
  }
  if (subject.scope === 'scaffold') return 'build-only';
  return 'tests-only';
}

export function createFormat(spec: Spec) {
  const pack = language(spec, spec.target.language);
  const format = pack.environment.format;
  if (!format || (spec.target.commands.format !== undefined && spec.target.commands.format !== pack.commands.format)) {
    return undefined;
  }
  return async (cwd: string, paths: readonly string[], signal: AbortSignal) => {
    await formatInSandbox(spec, cwd, paths, signal, (job, allowed) => format(job, allowed));
  };
}

export function createReconcile(spec: Spec) {
  const pack = language(spec, spec.target.language);
  const reconcile = pack.environment.reconcile;
  if (!reconcile) return undefined;
  return (cwd: string, changedPaths: readonly string[], signal: AbortSignal) =>
    reconcileInSandbox(spec, cwd, changedPaths, signal, (job, changed, options) => reconcile(job, changed, options));
}

export function createVerify(spec: Spec): Verify {
  return async request => {
    const gates: Gate[] = [];
    const started = performance.now();
    try {
      const profile = verificationProfile(spec);
      if (request.profile !== undefined && request.profile !== profile) throw new Error('Verification profile mismatch');
      await disposable(spec, request, async job => {
        const subject = { ...request, profile, tree: job.tree };
        const key = binding(subject);
        const record: RecordGate = async (name, run) => {
          const start = performance.now();
          const gate: Gate & { binding: string } = { name, passed: false, diagnostics: '', durationMs: 0, binding: key(name) };
          try {
            const waivers = new Set<string>();
            const diagnostics = await run(id => waivers.add(id));
            subject.signal.throwIfAborted();
            if (waivers.size) gate.waiver = [...waivers].join(',');
            gate.diagnostics = diagnostics;
            gate.passed = true;
          } catch (error) {
            subject.signal.throwIfAborted();
            gate.diagnostics = String(error);
            if (error instanceof GateFailure) {
              if (error.findings.length) gate.findings = error.findings;
              if (error.attribution) gate.attribution = error.attribution;
              gate.exitCode = error.exitCode;
            }
          }
          gate.durationMs = Math.round(performance.now() - start);
          gates.push(gate);
          return gate.passed;
        };
        const { steps, vars } = suite(spec, subject);
        for (const step of steps) if (!await record(step.name, waive => step.run(job, waive))) return;
        await oracleGates(spec, subject, job, vars, record);
        if (gates.every(gate => gate.passed) && assess(spec, subject, gates) === 'blocked') {
          throw new Error('Verification coverage or identity mismatch');
        }
      });
    } catch (error) {
      request.signal.throwIfAborted();
      gates.push({ name: 'verification', passed: false, diagnostics: String(error), durationMs: Math.round(performance.now() - started) });
    }
    return gates;
  };
}
