import { PriorityWorkerPool } from '@cadre-dev/framework/flow';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { issue, proposal, result, type Assignment, type Dispatch, type Verify } from '../src/contracts.ts';
import { decide, invoke, packages, type Change, type Services } from '../src/migration/operations.ts';
import { assertRepairs } from '../src/migration/repair-state.ts';
import { schema, verificationProfile } from '../src/spec.ts';
import { accept } from '../src/state/accept.ts';
import { begin, fail, frozen, proposed, recordCandidate, required } from '../src/state/facts.ts';
import { claim, open } from '../src/state/schema.ts';
import { createVerify } from '../src/verification/index.ts';
import { openGit } from '../src/workspace/index.ts';

function gap(id: string, ...paths: string[]) {
  return issue.parse({ id, message: `missing ${id}`, paths, severity: 'major' });
}

function verdict(a: Assignment) {
  const { causes } = JSON.parse(a.evidence!);
  return result.parse({
    status: 'pass', summary: 'inspected', checkedFiles: a.scope, confirmed: a.findings.map(f => f.id),
    citations: a.findings.map(f => ({ id: f.id, path: causes[f.id][0], reason: 'fixed at source' })),
  });
}

const dispatch: Dispatch = async (a, env) => {
  if (a.role === 'auditor') return verdict(a);
  const file = a.scope[0];
  await writeFile(join(env.cwd, file), 'fixed');
  return result.parse({ status: 'pass', summary: 'done', outputFiles: [file] });
};

async function fixture() {
  const root = await mkdtemp(resolve('.repairs-'));
  const spec = schema.parse({
    projectName: 'repair', source: { path: join(root, 'source'), language: 'ts' },
    target: { outputPath: join(root, 'target'), language: 'js', commands: {
      build: 'node --check api.js',
      unitBoundaryCheck: `node --input-type=module -e 'import { answer } from "./api.js"'`,
    } },
    pipeline: { stateDir: join(root, 'state'), confinement: { enabled: process.platform === 'darwin' } },
  });
  const db = open(':memory:');
  onTestFinished(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const writer = claim(db, spec);
  const git = await openGit(spec, writer.runId);
  onTestFinished(() => git[Symbol.asyncDispose]());
  const initial = await git.initial();
  await git.pin(initial);
  const job = begin(writer, { stage: 0, policy: 'init', name: 'init', stream: 'head', dependencies: [], scope: [] });
  recordCandidate(writer, job, initial, initial);
  const base = accept(writer, job, { disposition: 'administrative', boundary: 'init', source: { fingerprint: 'source', baseline: null } });
  const verify: Verify = async subject => {
    expect(subject.tree).toMatch(/^[a-f0-9]{40,64}$/);
    expect(subject.profile).toBe(verificationProfile(spec));
    return [{ name: 'behavior', diagnostics: '', passed: true, durationMs: 1 }];
  };
  const s: Services = {
    spec, writer, git, pool: new PriorityWorkerPool(3), dispatch, verify,
    source: { root: spec.source.path, files: [], fingerprint: 'source', context: async () => '', overview: '' },
  };
  const change: Change = {
    stage: 5, name: 'parity:1', convergence: true, policy: 'parity', base, stream: 'head', scope: ['.'],
    dependencies: [], obligations: [], sources: [], architecture: 'test', instructions: 'repair',
    findings: [gap('a', 'a')], effects: { disposition: 'publish' },
  };
  return { s, change, db, signal: AbortSignal.timeout(40000) };
}

async function planned() {
  const f = await fixture();
  const { s, change, signal, db } = f;
  await mkdir(s.source.root);
  const plan = proposal.parse({
    architecture: 'public API', obligations: [{ id: 'behavior', description: 'same' }],
    finalization: { tests: ['api.test.js'], documentation: ['README.md'] },
    units: [{ id: 'api', root: '.', mode: 'serial', publicBoundary: true, contract: 'stable',
      tasks: [{ id: 'api', description: 'port', sources: ['old.ts'], paths: ['api.js'] }] }],
  });
  const job = begin(s.writer, { ...change, stage: 1, name: 'plan', policy: 'plan', scope: [] });
  await invoke({ ...s, dispatch: async () => result.parse({ status: 'pass', summary: '', plan }) }, job, change,
    'architect', change.base, s.source.root, signal, []);
  recordCandidate(s.writer, job, change.base, change.base);
  const base = accept(s.writer, job, { disposition: 'administrative', boundary: 'plan', proposal: plan });
  change.base = await decide(s, {
    ...change, stage: 2, base, name: 'skeleton', policy: 'scaffold', plan: proposed(db).id, findings: undefined,
    effects: { disposition: 'certify', boundary: 'skeleton', plan },
  }, 1, signal);
  change.plan = frozen(db).id;
  return { ...f, plan };
}

it('blocks both workspace and cold publication on an actual public contract regression', async () => {
  const { s, change, db, signal } = await planned();
  const verify = createVerify(s.spec);
  for (const [scope, policy] of [['workspace', 'parity'], ['cold', 'verified']] as const) {
    const name = `broken-${scope}`;
    await expect(decide({ ...s, verify }, {
      ...change, name, policy, findings: undefined, author: async cwd => {
        await writeFile(join(cwd, 'api.js'), 'export const renamed = 42;');
        await writeFile(join(cwd, 'api.test.js'), "import { test } from 'node:test'; test('ok', () => {});");
      },
    }, 1, signal)).rejects.toThrow(`${scope}-boundary:api`);
    expect(db.prepare('SELECT passed,diagnostics FROM gates WHERE name=?').get(`${scope}-boundary:api`))
      .toEqual({ passed: 0, diagnostics: expect.stringContaining('answer') });
  }
  expect(required(db)).toEqual(change.base);
}, 45000);

it('keeps resolver and confirmation assignments stable despite unrelated ledger activity', async () => {
  const run = async (unrelated: boolean) => {
    const { s, change, signal } = await fixture();
    if (unrelated) {
      const other = begin(s.writer, { ...change, name: 'unrelated' });
      fail(s.writer, other, 'not mine', [gap('z', 'z')]);
    }
    const prompts: Assignment[] = [];
    const capture: Dispatch = async (a, env, accounting) => {
      prompts.push(a);
      return dispatch(a, env, accounting);
    };
    await decide({ ...s, dispatch: capture }, change, 1, signal);
    return prompts;
  };
  expect(await run(true)).toEqual(await run(false));
}, 45000);

it('merges a transitive bridge without broadening or confusing sibling paths', () => {
  const inputs = [gap('a', 'src/a'), gap('b', 'src/b'), gap('c', 'src/abc'), gap('d', 'src/a/impl', 'src/b/impl')];
  expect(packages(inputs, ['src']).map(p => p.findings.map(f => f.id))).toEqual([['a', 'b', 'd'], ['c']]);
  expect(() => packages([gap('invalid', 'src2/file')], ['src'])).toThrow(/Unauthorized/);
});

it('resumes a retained edit at independent confirmation, never repeating the writer or prematurely closing debt', async () => {
  const { s, change, db, signal } = await fixture();
  const interrupted: Dispatch = async (a, env, accounting) => {
    if (a.role === 'auditor') throw new Error('lost session');
    return dispatch(a, env, accounting);
  };
  await expect(decide({ ...s, dispatch: interrupted }, change, 1, signal)).rejects.toThrow(/lost session/);
  const pending = db.prepare('SELECT * FROM pending_confirmations').all();
  expect(pending).toHaveLength(1);
  expect(required(db)).toEqual(change.base);
  expect(db.prepare('SELECT * FROM confirmations').all()).toEqual([]);
  const writer = claim(db, s.spec);
  const accepted = await decide({ ...s, writer, verify: async () => { throw new Error('Repeated verified repair'); } }, change, 1, signal);
  expect(accepted.commit).toBe(pending[0].oid);
  expect(db.prepare("SELECT count(*) n FROM assignments WHERE role='resolver'").get()?.n).toBe(1);
  expect(db.prepare('SELECT count(*) n FROM repair_proof_inputs WHERE attempt=?').get(accepted.attempt)?.n).toBe(1);
  const receipt = db.prepare('SELECT * FROM confirmations').get()!;
  expect(receipt.finding).toBe(pending[0].finding);
  expect(() => assertRepairs(db, accepted.attempt, Number(receipt.verification))).not.toThrow();
  expect(() => assertRepairs(db, accepted.attempt, 0)).toThrow(/confirmation/);
  expect(db.prepare('SELECT * FROM pending_confirmations').all()).toEqual([]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
}, 45000);

it('rejects a noncausal citation and resumes with a fresh convergence allowance, not another edit', async () => {
  const { s, change, db, signal } = await fixture();
  change.findings = [gap('a', 'a'), gap('b', 'b')];
  const bad: Dispatch = async (a, env, accounting) => {
    const answer = await dispatch(a, env, accounting);
    for (const citation of answer.citations ?? []) citation.path = 'a';
    return answer;
  };
  await expect(decide({ ...s, dispatch: bad }, change, 1, signal)).rejects.toThrow(/causal citation/);
  expect(db.prepare('SELECT * FROM pending_confirmations').all()).toHaveLength(2);
  await expect(decide(s, change, 1, signal)).rejects.toThrow(/round limit/);
  await decide({ ...s, writer: claim(db, s.spec) }, change, 1, signal);
  expect(db.prepare("SELECT count(*) n FROM assignments WHERE role='resolver'").get()?.n).toBe(2);
}, 45000);

it('records requested scope separately, authorizes only the next assignment within the frozen roots', async () => {
  const { s, change, db, signal } = await fixture();
  change.scope = ['a', 'b'];
  const scopes: (readonly string[])[] = [];
  const expand: Dispatch = async (a, env) => {
    if (a.role === 'auditor') return verdict(a);
    scopes.push(a.scope);
    if (scopes.length < 3) return result.parse({
      status: 'failed', summary: 'missing dependency',
      scopeRequests: [{ id: a.findings[0].id, paths: [scopes.length === 1 ? 'outside' : 'b'], reason: 'needed' }],
    });
    await writeFile(join(env.cwd, 'b'), 'new');
    return result.parse({ status: 'pass', summary: 'fixed', outputFiles: ['b'] });
  };
  await decide({ ...s, dispatch: expand }, change, 3, signal);
  expect(scopes).toEqual([['a'], ['a'], ['a', 'b']]);
  expect(db.prepare('SELECT approved FROM repair_scopes ORDER BY assignment').all()).toEqual([{ approved: 0 }, { approved: 1 }]);
}, 45000);

it('keeps semantic no-edit costs across sessions and never dispatches beyond the limit', async () => {
  const { s, change, db, signal } = await fixture();
  change.stage = 3;
  change.policy = 'task';
  change.convergence = false;
  const noEdit: Dispatch = async () => result.parse({ status: 'pass', summary: 'no change', outputFiles: [] });
  await expect(decide({ ...s, dispatch: noEdit }, change, 1, signal)).rejects.toThrow(/No edit/);
  await expect(decide({ ...s, writer: claim(db, s.spec) }, change, 1, signal)).rejects.toThrow(/round limit/);
  expect(db.prepare('SELECT disposition FROM repair_dispositions').all()).toEqual([{ disposition: 'no-edit' }]);
  expect(required(db)).toEqual(change.base);
}, 45000);

it('reuses an edited sibling when another package returns no delta', async () => {
  const { s, change, db, signal } = await fixture();
  change.findings = [gap('a', 'a'), gap('b', 'b')];
  const edits: string[] = [];
  const delayed: Dispatch = async (a, env, accounting) => {
    if (a.role === 'resolver') {
      edits.push(a.scope[0]);
      if (a.scope[0] === 'b' && a.attempt === 1) return result.parse({ status: 'pass', summary: '', outputFiles: [] });
    }
    return dispatch(a, env, accounting);
  };
  const final = await decide({ ...s, dispatch: delayed }, change, 2, signal);
  expect(edits.sort()).toEqual(['a', 'b', 'b']);
  expect(db.prepare('SELECT count(*) n FROM package_history WHERE acceptance=?').get(final.id)?.n).toBe(2);
}, 45000);

it('stops after three non-improving parity rounds even without a new finding envelope', async () => {
  const { s, change, db, signal } = await fixture();
  const noEdit: Dispatch = async () => result.parse({ status: 'pass', summary: 'unchanged', outputFiles: [] });
  await expect(decide({ ...s, dispatch: noEdit }, change, 9, signal)).rejects.toThrow(/no improvement/);
  expect(db.prepare('SELECT * FROM repair_packages').all()).toHaveLength(3);
}, 45000);

it('isolates failing packages on their original base and rechecks the retained subset', async () => {
  const { s, change, db, signal, plan } = await planned();
  change.findings = [gap('a', 'a'), gap('b', 'b')];
  let count = 0;
  const flaky: Dispatch = async (a, env, accounting) => {
    const answer = await dispatch(a, env, accounting);
    if (a.role === 'resolver' && a.scope[0] === 'b' && !count++) await writeFile(join(env.cwd, 'b'), 'broken');
    return answer;
  };
  const verify: Verify = async subject => {
    expect(subject.units).toEqual(plan.units);
    const b = join(subject.cwd, 'b');
    const passed = !existsSync(b) || await readFile(b, 'utf8') === 'fixed';
    return [{ name: 'oracle', passed, diagnostics: 'mismatch', durationMs: 1, exitCode: passed ? 0 : 1 }];
  };
  await expect(decide({ ...s, dispatch: flaky, verify: async () => { throw new Error('interrupted checks'); } },
    change, 2, signal)).rejects.toThrow(/interrupted checks/);
  const final = await decide({ ...s, writer: claim(db, s.spec), dispatch: flaky, verify }, change, 2, signal);
  expect(await s.git.changed(change.base, final)).toEqual(['a', 'b']);
  expect(db.prepare('SELECT kind FROM repair_probes ORDER BY id').all().map(r => r.kind))
    .toEqual([expect.stringMatching(/^isolated:/), expect.stringMatching(/^isolated:/), 'rebuilt']);
  expect(db.prepare('SELECT * FROM repair_exclusions').all()).toHaveLength(1);
  expect(db.prepare("SELECT count(*) n FROM assignments WHERE role='resolver'").get()?.n).toBe(3);
}, 45000);
