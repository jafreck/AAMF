import type { Gate, Verification, Verify } from '../contracts.ts';
import { language } from '../languages/index.ts';
import type { Spec } from '../spec.ts';
import { tests } from '../languages/reporters.ts';
import { oracleGates, type RecordGate } from './oracle.ts';
import { policy } from '../languages/dependencies.ts';
import { disposable, type Job } from './sandbox.ts';

export { captureBaseline } from './oracle.ts';

async function verify(spec: Spec, subject: Verification, job: Job, gate: RecordGate) {
  const { scope, unit } = subject;
  const scoped = scope === 'unit' || scope === 'task';
  const workspace = scope === 'workspace' || scope === 'cold';
  const pack = language(spec, spec.target.language);
  const commands = { ...pack.commands, ...spec.target.commands };
  const vars: Record<string, string> = { AAMF_SCOPE: scope };
  if (!await gate('manifest-policy', async () => {
    if (!job.paths.length) throw new Error('Cannot verify an empty candidate');
    const result = await policy(spec, pack, job, unit?.root);
    if (scoped) {
      if (!unit) throw new Error(`Missing ${scope} unit`);
      const name = result.packageName ?? unit.id;
      if (!/^@?[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(name)) throw new Error(`Invalid unit package: ${name}`);
      vars.AAMF_UNIT_ID = unit.id;
      vars.AAMF_UNIT_PATH = unit.root;
      vars.AAMF_UNIT_PACKAGE = name;
      Object.assign(vars, pack.unitEnv?.(spec));
    }
    return result.diagnostics;
  })) return;

  const expand = (value: string) => {
    if (!scoped && value.includes('{unit}')) throw new Error(`Unit selector in ${scope} command`);
    if (pack.lockedCommand) value = pack.lockedCommand(value, job.paths);
    return value.replaceAll('{unit}', vars.AAMF_UNIT_PACKAGE ?? '');
  };
  const command = (name: string, value?: string, extra?: Record<string, string>) => gate(name, async () => {
    if (!value) throw new Error(`Missing ${name} command`);
    const result = await job.run(expand(value), { ...vars, ...extra });
    return [result.stdout, result.stderr].join('\n').trim() || 'Exit 0';
  });
  const build = scoped ? commands.unitBuild ?? commands.build : commands.build;
  const profiles = workspace ? spec.source.buildProfiles.filter(p => !p.platform || p.platform === process.platform) : [];
  if (profiles.length) {
    for (const profile of profiles) {
      if (!await command(`${scope}-build:${profile.name}`, build, {
        AAMF_BUILD_PROFILE: profile.name, AAMF_BUILD_PROFILE_DEFINES: profile.defines.join('\n'),
      })) return;
    }
  } else if (!await command(`${scope}-build`, build)) return;
  if (scope === 'scaffold') return;
  if (scope === 'unit' && commands.unitBoundaryCheck && !await command('unit-boundary', commands.unitBoundaryCheck)) return;
  const test = scoped ? commands.unitTest ?? commands.test : commands.test;
  const runner = scoped ? commands.unitTestRunner ?? commands.testRunner : commands.testRunner;
  const waiverScope = workspace ? (scope === 'cold' || subject.stage === 5 ? 'stage5' : 'stage4') : `${scope}-test`;
  if (!await gate(`${scope}-test`, async () => {
    if (!test) throw new Error(`Missing ${scope}-test command`);
    return tests(job, spec, expand(test), runner, vars, waiverScope);
  })) return;
  if (commands.lint && (workspace || commands.lint.includes('{unit}')) && !await command(`${scope}-lint`, commands.lint)) return;
  if (workspace && commands.format && !await command(`${scope}-format`, commands.format)) return;
  await oracleGates(spec, subject, job, vars, gate);
}

export function createVerify(spec: Spec): Verify {
  return async subject => {
    const gates: Gate[] = [];
    const started = performance.now();
    try {
      await disposable(spec, subject, async job => {
        const record: RecordGate = async (name, run) => {
          const start = performance.now();
          let diagnostics: string;
          let passed = false;
          try {
            diagnostics = await run();
            const changes = await job.changed();
            if (changes.length) throw new Error(`Command modified candidate files: ${changes.join(', ')}`);
            passed = true;
          } catch (error) {
            subject.signal.throwIfAborted();
            diagnostics = String(error);
          }
          gates.push({ name, passed, diagnostics: diagnostics.slice(-8192), durationMs: Math.round(performance.now() - start) });
          return passed;
        };
        await verify(spec, subject, job, record);
      });
    } catch (error) {
      subject.signal.throwIfAborted();
      gates.push({ name: 'verification', passed: false, diagnostics: String(error), durationMs: Math.round(performance.now() - started) });
    }
    return gates;
  };
}
