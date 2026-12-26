import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { proposal, result, type Dispatch, type Verify } from '../../../src/contracts.ts';
import { schema } from '../../../src/spec.ts';
import { migrate, type Action } from '../../../src/run.ts';
import type { Stop } from '../../../src/migration/stages.ts';
import { createKeyedFakeWorkspace } from '../../shared/fake-git-workspace.ts';

const [, , root, action, until, fault] = process.argv;
const spec = schema.parse({
  projectName: 'test', source: { language: 'typescript', path: join(root, 'source') },
  target: { language: 'typescript', outputPath: join(root, 'target') },
  pipeline: { stateDir: join(root, 'run'), coalesceSmallTasks: false },
  agents: { concurrency: 3 },
});
const plan = proposal.parse({
  architecture: 'separate modules',
  finalization: { tests: ['tests/example.test.ts'], documentation: ['README.md'] },
  obligations: [{ id: 'behavior', description: 'same public behavior' }],
  units: [
    { id: 'lib', root: 'lib', contract: 'library', wiring: { 'lib/index': 'TEMP' },
      tasks: [
        { id: 'left', description: 'left', sources: ['left'], paths: ['lib/left'], obligations: ['behavior'] },
        { id: 'right', description: 'right', sources: ['right'], paths: ['lib/right'] },
      ] },
    { id: 'app', root: 'app', contract: 'application', dependsOn: ['lib'], tasks: [
      { id: 'first', description: 'first', sources: ['first'], paths: ['app/a'] },
      { id: 'second', description: 'second', sources: ['second'], paths: ['app/b'], dependsOn: ['first'] },
    ] },
  ],
});
function crash(point: string) {
  if (fault === point) process.kill(process.pid, 'SIGKILL');
}

const exec = Reflect.get(DatabaseSync.prototype, 'exec') as (this: DatabaseSync, sql: string) => void;
let previous: number | undefined;
DatabaseSync.prototype.exec = function(sql) {
  if (fault === 'every-decision' && sql === 'BEGIN IMMEDIATE' &&
      this.prepare("SELECT 1 FROM sqlite_schema WHERE name='acceptances'").get()) {
    previous = Number(this.prepare('SELECT count(*) n FROM acceptances').get()?.n);
  }
  if (fault === 'orphan-pin' && sql === 'BEGIN IMMEDIATE' &&
      this.prepare("SELECT 1 FROM sqlite_schema WHERE name='repair_packages'").get() &&
      this.prepare(`SELECT 1 FROM repair_packages p JOIN assignments a ON a.id=p.assignment
        WHERE a.result IS NOT NULL AND p.authored IS NULL`).get()) crash('orphan-pin');
  const writing = sql === 'COMMIT' && this.prepare("SELECT 1 FROM sqlite_schema WHERE name='current'").get();
  const reached = writing && this.prepare(`SELECT 1 FROM current WHERE name='oracle'`).get();
  if (reached) crash('before-commit');
  exec.call(this, sql);
  if (fault === 'every-decision' && writing && previous !== undefined &&
      previous !== this.prepare('SELECT count(*) n FROM acceptances').get()?.n) crash('every-decision');
  if (reached) crash('after-commit');
  if (writing && this.prepare(`SELECT 1 FROM current WHERE name='final:doc-writer'`).get()) crash('private');
  if (writing && this.prepare(`SELECT 1 FROM current WHERE name='task:left'`).get()) crash('leaf');
  if (writing && this.prepare(`SELECT 1 FROM current WHERE name='task:first'`).get()) crash('serial');
  if (writing && this.prepare(`SELECT 1 FROM candidates c JOIN attempts a ON a.id=c.attempt JOIN work w ON w.id=a.work
    WHERE w.stage=4 AND w.policy='progress' AND a.outcome IS NULL`).get()) crash('pinned');
};

const overlap = Promise.withResolvers<void>();
const leaves = new Set<string>();
const dispatch: Dispatch = async (a, env, ledger) => {
  const key = ledger.start('prefix', 'test', a.workId);
  try {
    if (a.role === 'planner') return result.parse({ status: 'pass', summary: '', plan });
    if (a.role === 'auditor') {
      if (a.findings.length && existsSync(join(env.cwd, 'fix-left'))) crash('awaiting-confirmation');
      const checkedFiles = a.scope.filter(file => existsSync(join(env.cwd, file)));
      for (const file of checkedFiles) readFileSync(join(env.cwd, file));
      if (a.job === 'discovery' && checkedFiles.includes('fixed') && !existsSync(join(env.cwd, 'fix-left'))) {
        return result.parse({ status: 'failed', summary: 'two independent gaps', checkedFiles, findings: [
          { id: 'left', severity: 'critical', category: 'parity', message: 'missing left', paths: ['fix-left'] },
          { id: 'right', severity: 'major', category: 'parity', message: 'missing right', paths: ['fix-right'] },
        ] });
      }
      const parity = a.job === 'discovery' || a.job === 'verdict' ? JSON.parse(a.instructions).sourceParity : {};
      const citations = a.obligations.map(id => ({
        id, path: parity[id] ?? (checkedFiles.includes('lib/left') ? 'lib/left' : checkedFiles[0]),
        reason: 'Checked implementation against source',
      }));
      for (const finding of a.findings) citations.push({
        id: finding.id, path: finding.paths[0] === '.' ? 'fixed' : finding.paths[0], reason: 'Inspected resolved change',
      });
      return result.parse({ status: 'pass', summary: 'witness', checkedFiles, citations,
        witnessed: a.obligations, confirmed: a.findings.map(f => f.id) });
    }
    if (fault === 'overlap' && a.role === 'implementer' && a.job === 'task' && a.scope[0].startsWith('lib/')) {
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
    if (a.role === 'implementer' && a.job === 'task' && a.scope[0] === 'app/a' && !existsSync(join(env.cwd, 'lib/api'))) {
      return result.parse({
        status: 'failed', summary: 'need lib api', apiChangeRequest: { unit: 'lib', reason: 'Add lib/api for app' },
      });
    }
    if (a.role === 'implementer' && a.job === 'integrate' && a.workId.includes('publish')) {
      return result.parse({ status: 'pass', summary: 'ready to publish', outputFiles: [] });
    }
    const file = a.role === 'resolver' ? (a.scope[0] === '.' ? 'fixed' : a.scope[0]) :
      a.role === 'finalizer' && a.job === 'test' ? 'tests/example.test.ts' : a.role === 'finalizer' && a.job === 'docs' ? 'README.md' :
      a.role === 'implementer' && a.job === 'integrate' ? (a.scope[0] === 'lib' ? 'lib/api' : 'lib/index') : a.scope[0];
    const dest = join(env.cwd, file);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, a.job === 'integrate' && a.scope[0] === 'lib/index' ? 'integrated' : file);
    if (a.role === 'resolver') crash('edit');
    return result.parse({ status: 'pass', summary: 'edited', outputFiles: [file] });
  } finally {
    ledger.finish(key, { input: 7, output: 3, cost: 0.01 });
  }
};
const verify: Verify = async subject => {
  const has = (file: string) => existsSync(join(subject.cwd, file));
  const wired = has('lib/index') && readFileSync(join(subject.cwd, 'lib/index'), 'utf8') === 'TEMP';
  if (wired && subject.scope !== 'task') throw new Error('Published temporary wiring');
  if (subject.scope === 'cold' && fault === 'cold') throw new Error('Cold verification interrupted');
  const missing = subject.stage === 4 && !has('fixed');
  return [{ name: subject.scope, passed: !missing, diagnostics: missing ? 'missing repair' : 'passed', durationMs: 1,
    findings: missing ? [{ id: 'missing', message: 'missing repair', paths: ['fixed'], obligations: [],
      severity: 'major', category: 'behavior' }] : [] }];
};
const workspace = createKeyedFakeWorkspace(spec, join(spec.pipeline.stateDir, 'workspace-store.json'));
await migrate(spec, JSON.parse(action) as Action, until as Stop, AbortSignal.timeout(45000), {
  dispatch, verify, git: workspace.git, index: async () => ({
    root: spec.source.path, fingerprint: fault === 'drift' ? 'changed' : 'source', overview: 'overview',
    files: ['left', 'right', 'first', 'second'], context: async paths => paths.join(', '),
  }),
});
