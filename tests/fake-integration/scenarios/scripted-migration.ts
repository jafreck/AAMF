import '../../shared/migration.ts';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { expect, onTestFinished } from 'vitest';
import { proposal, result, type Dispatch, type Issue, type Stop, type Verify } from '../../../src/contracts.ts';
import { database, migrate } from '../../../src/run.ts';
import { schema } from '../../../src/spec.ts';
import { open } from '../../../src/state/schema.ts';

export function finding(path: string, repairGroup?: string): Issue {
  return { id: path, message: `Missing ${path}`, paths: [path], obligations: [], ...(repairGroup ? { repairGroup } : {}) };
}

export async function fixture(rounds = 3, width = 3) {
  const root = await mkdtemp(resolve('.convergence-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const spec = schema.parse({
    projectName: 'convergence', source: { language: 'javascript', path: join(root, 'source') },
    target: { language: 'javascript', outputPath: join(root, 'target') },
    verification: {
      maxWorkspaceVerifyRounds: rounds,
      maxFinalRetries: 1,
      maxParallelRepairs: width,
    },
    pipeline: { stateDir: join(root, 'run') },
  });
  await mkdir(spec.source.path);
  const plan = proposal.parse({
    architecture: 'single library; Preserve fractions', finalization: { tests: ['app.test.js'], documentation: ['README.md'] },
    obligations: [{ id: 'behavior', description: 'same result' }],
    units: [{ id: 'lib', root: 'src', contract: 'same output', tasks: [
      { id: 'library', description: 'port library', sources: ['old.js'], paths: ['src/index.js'], obligations: ['behavior'] },
    ] }],
  });
  const logs: string[] = [];
  const options = { workspace: false, regress: false, opaque: false, reproduce: false, noEdit: false };
  const hooks: { resolver?: Dispatch; writer?: Dispatch; workspace?: Verify; parity?: Dispatch } = {};
  const dispatch: Dispatch = async (a, env, ledger) => {
    const answer = { status: 'pass', summary: 'done' };
    logs.push(`${a.role}:${a.job ?? 'default'}:${a.scope.join(',')}`);
    if (a.role === 'planner') return result.parse({ ...answer, plan });
    if (a.role === 'resolver' && hooks.resolver) return hooks.resolver(a, env, ledger);
    if (a.role === 'auditor') {
      if (a.job === 'parity' && hooks.parity) return hooks.parity(a, env, ledger);
      return result.parse({
        ...answer,
        witnessed: a.obligations,
        citations: a.obligations.map(id => ({ id, path: a.scope[0] ?? 'src/index.js', reason: 'Inspected' })),
      });
    }
    if (hooks.writer && a.job !== 'scaffold') return hooks.writer(a, env, ledger);
    if (a.job === 'scaffold') {
      await mkdir(join(env.cwd, 'src'), { recursive: true });
      await writeFile(join(env.cwd, 'package.json'), '{"name":"convergence","private":true,"type":"module"}\n');
      await writeFile(join(env.cwd, 'src/index.js'), 'export {};\n');
      return result.parse({ ...answer, outputFiles: ['package.json', 'src/index.js'] });
    }
    if (options.noEdit && a.role === 'finalizer') {
      return result.parse({ ...answer, outputFiles: [] });
    }
    const file = a.scope[0] ?? 'src/index.js';
    await mkdir(dirname(join(env.cwd, file)), { recursive: true });
    await writeFile(join(env.cwd, file), `${a.role}:${file}`);
    if (options.reproduce && a.role === 'finalizer' && a.job === 'test') {
      return result.parse({
        ...answer, status: 'failed', outputFiles: [file],
        findings: [{
          ...finding('fractions'), test: { path: file, name: 'fractional' },
          paths: ['src/index.js'], obligations: ['behavior'],
        }],
      });
    }
    return result.parse({ ...answer, outputFiles: [file] });
  };
  const verify: Verify = async subject => {
    const has = (path: string) => existsSync(join(subject.cwd, path));
    const gate = { name: 'checks', durationMs: 1, diagnostics: 'diagnostic only', passed: true };
    if (subject.stage === 4 && hooks.workspace) return hooks.workspace(subject);
    if (subject.stage === 4 && options.workspace) {
      const missing = ['a', 'b'].filter(file => !has(file));
      if (has('b') && options.regress) return [{ ...gate, passed: false, findings: [finding('regression')] }];
      if (missing.length) return [{ ...gate, passed: false, findings: options.opaque ? [] : missing.map(f => finding(f)) }];
    }
    if (options.reproduce && has('app.test.js')) {
      if (!readFileSync(join(subject.cwd, 'src/index.js'), 'utf8').startsWith('resolver:')) {
        return [{
          ...gate, name: 'assertions', exitCode: 101, passed: false,
          attribution: { kind: 'attributed', tests: [{ path: 'app.test.js', name: 'fractional' }] },
        }];
      }
      expect(subject.requiredTests).toEqual([{ path: 'app.test.js', name: 'fractional' }]);
    }
    return [gate];
  };
  const sourceFiles = ['old.js'];
  const adapters = {
    verify, dispatch, index: async () => ({
      fingerprint: 'source', root: spec.source.path, overview: 'library',
      files: sourceFiles, context: async () => 'export const answer = 42;',
    }),
  };
  function run(stop: Stop, action: 'run' | 'resume' = 'run') {
    return migrate(spec, action, stop, new AbortController().signal, adapters);
  }
  function rewind(stop: Stop) {
    return migrate(spec, { rewind: 'init' }, stop, new AbortController().signal, adapters);
  }
  return { run, rewind, logs, options, hooks, plan, spec, sourceFiles, db: () => open(database(spec), true) };
}
