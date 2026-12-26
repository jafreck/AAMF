import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { proposal, result, type Dispatch, type Verify } from '../../../src/contracts.ts';
import { schema } from '../../../src/spec.ts';
import { migrate, type Action } from '../../../src/run.ts';
import type { Stop } from '../../../src/migration/stages.ts';
import { createKeyedFakeWorkspace } from '../../shared/fake-git-workspace.ts';

const [, , root, action, until, fault] = process.argv;
const spec = schema.parse({
  projectName: 'test',
  source: { language: 'typescript', path: join(root, 'source') },
  target: { language: 'typescript', outputPath: join(root, 'target') },
  pipeline: { stateDir: join(root, 'run'), coalesceSmallTasks: false },
  agents: { concurrency: 3 },
});
const plan = proposal.parse({
  architecture: 'separate modules',
  finalization: { tests: ['tests/example.test.ts'], documentation: ['README.md'] },
  obligations: [{ id: 'behavior', description: 'same public behavior' }],
  units: [
    {
      id: 'lib',
      root: 'lib',
      contract: 'library',
      tasks: [
        { id: 'left', description: 'left', sources: ['left'], paths: ['lib/left'], obligations: ['behavior'] },
        { id: 'right', description: 'right', sources: ['right'], paths: ['lib/right'] },
      ],
    },
    {
      id: 'app',
      root: 'app',
      contract: 'application',
      dependsOn: ['lib'],
      tasks: [
        { id: 'first', description: 'first', sources: ['first'], paths: ['app/a'] },
        { id: 'second', description: 'second', sources: ['second'], paths: ['app/b'], dependsOn: ['first'] },
      ],
    },
  ],
});

function crash(point: string) {
  if (fault === point) process.kill(process.pid, 'SIGKILL');
}

const exec = Reflect.get(DatabaseSync.prototype, 'exec') as (this: DatabaseSync, sql: string) => void;
let previousCheckpoints: number | undefined;
DatabaseSync.prototype.exec = function(sql) {
  const hasCheckpoints = this.prepare("SELECT 1 FROM sqlite_schema WHERE name='checkpoints'").get();
  if (fault === 'every-decision' && sql === 'BEGIN IMMEDIATE' && hasCheckpoints) {
    previousCheckpoints = Number(this.prepare('SELECT count(*) n FROM checkpoints').get()?.n);
  }
  const writing = sql === 'COMMIT' && hasCheckpoints;
  const reachedOracle = writing && this.prepare("SELECT 1 FROM checkpoints WHERE name='oracle'").get();
  if (reachedOracle) crash('before-commit');
  exec.call(this, sql);
  if (
    fault === 'every-decision' &&
    writing &&
    previousCheckpoints !== undefined &&
    previousCheckpoints !== Number(this.prepare('SELECT count(*) n FROM checkpoints').get()?.n)
  ) {
    crash('every-decision');
  }
  if (reachedOracle) crash('after-commit');
  if (writing && this.prepare("SELECT 1 FROM steps WHERE kind='finalize-docs' AND outcome='completed'").get()) {
    crash('private');
  }
  if (writing && this.prepare("SELECT 1 FROM task_states WHERE task_id='left' AND status='done'").get()) {
    crash('leaf');
  }
  if (writing && this.prepare("SELECT 1 FROM task_states WHERE task_id='first' AND status='done'").get()) {
    crash('serial');
  }
};

const overlap = Promise.withResolvers<void>();
const leaves = new Set<string>();
const dispatch: Dispatch = async (a, env, ledger) => {
  const key = ledger.start('prefix', 'test', a.workId);
  try {
    if (a.role === 'planner') return result.parse({ status: 'pass', summary: '', plan });
    if (a.role === 'auditor') {
      if (a.job === 'parity' && a.stage === 5 && existsSync(join(env.cwd, 'fixed')) && !existsSync(join(env.cwd, 'fix-left'))) {
        return result.parse({
          status: 'failed',
          summary: 'two independent gaps',
          findings: [
            { id: 'left', severity: 'critical', category: 'parity', repairGroup: 'g-left', message: 'missing left', paths: ['fix-left'] },
            { id: 'right', severity: 'major', category: 'parity', repairGroup: 'g-right', message: 'missing right', paths: ['fix-right'] },
          ],
        });
      }
      return result.parse({ status: 'pass', summary: 'witness', witnessed: a.obligations });
    }
    if (fault === 'overlap' && a.role === 'implementer' && a.job === 'task' && a.scope[0]?.startsWith('lib/')) {
      leaves.add(a.scope[0]);
      if (leaves.size === 2) overlap.resolve();
      const timeout = AbortSignal.timeout(5000);
      const onTimeout = () => overlap.reject(new Error('Wide tasks were serialized'));
      timeout.addEventListener('abort', onTimeout, { once: true });
      try { await overlap.promise; } finally { timeout.removeEventListener('abort', onTimeout); }
    }
    if (a.role === 'implementer' && a.job === 'scaffold') {
      await writeFile(join(env.cwd, 'package.json'), '{"name":"test","private":true}\n');
      return result.parse({ status: 'pass', summary: 'scaffolded', outputFiles: ['package.json'] });
    }
    const file = a.role === 'resolver'
      ? (a.scope[0] === '.' || !a.scope[0] ? 'fixed' : a.scope[0])
      : a.role === 'finalizer' && a.job === 'test'
        ? 'tests/example.test.ts'
        : a.role === 'finalizer' && a.job === 'docs'
          ? 'README.md'
          : a.scope[0];
    const dest = join(env.cwd, file);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, file);
    if (a.role === 'resolver' && a.job === 'verify') crash('edit');
    return result.parse({ status: 'pass', summary: 'edited', outputFiles: [file] });
  } finally {
    ledger.finish(key, { input: 7, output: 3, cost: 0.01 });
  }
};

const verify: Verify = async subject => {
  const has = (file: string) => existsSync(join(subject.cwd, file));
  if (subject.scope === 'cold' && fault === 'cold') throw new Error('Cold verification interrupted');
  const missing = subject.stage === 4 && !has('fixed');
  return [{
    name: subject.scope,
    passed: !missing,
    severity: 'hard',
    diagnostics: missing ? 'missing repair' : 'passed',
    durationMs: 1,
    findings: missing
      ? [{ id: 'missing', message: 'missing repair', paths: ['fixed'], obligations: [], severity: 'major', category: 'behavior' }]
      : [],
  }];
};

const workspace = createKeyedFakeWorkspace(spec, join(spec.pipeline.stateDir, 'workspace-store.json'));
await migrate(spec, JSON.parse(action) as Action, until as Stop, AbortSignal.timeout(45000), {
  dispatch,
  verify,
  git: workspace.git,
  index: async () => ({
    root: spec.source.path,
    fingerprint: fault === 'drift' ? 'changed' : 'source',
    overview: 'overview',
    files: ['left', 'right', 'first', 'second'],
    context: async paths => paths.join(', '),
  }),
});
