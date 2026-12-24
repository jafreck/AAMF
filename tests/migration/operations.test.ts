import '../helpers/migration.ts';
import { dispatch, fixture, gap, planned, verdict } from '../helpers/operations.ts';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { checked } from '../../src/agents/protocol.ts';
import { materialize } from '../../src/agents/roles.ts';
import { result, type Assignment, type Attribution, type CheckedDispatch, type Dispatch, type Gate, type Verify } from '../../src/contracts.ts';
import { launchStageAgent } from '../../src/migration/invocation.ts';
import { decide, packages } from '../../src/migration/operations.ts';
import { assertRepairs } from '../../src/state/audits.ts';
import { required } from '../../src/state/identity.ts';
import { attemptRepairJson, parseJson } from '../../src/state/json-types.ts';
import { confirmedFindings } from '../../src/state/repair.ts';
import { claim } from '../../src/state/schema.ts';
import { begin, fail } from '../../src/state/work.ts';
import type { DatabaseSync } from 'node:sqlite';

function pendingConfirmations(db: DatabaseSync) {
  const confirmed = confirmedFindings(db);
  const rows = db.prepare("SELECT candidate_oid oid, repair_json FROM attempts WHERE json_extract(repair_json,'$.retention') IS NOT NULL").all();
  const seen = new Set<string>();
  const out: { oid: string; finding: number }[] = [];
  for (const row of rows) {
    const repair = parseJson(row.repair_json, attemptRepairJson);
    for (const cause of repair.retention?.causes ?? []) {
      const tag = `${String(row.oid)}:${cause.key}`;
      if (confirmed.has(cause.key) || seen.has(tag)) continue;
      seen.add(tag);
      out.push({ oid: String(row.oid), finding: cause.key });
    }
  }
  return out;
}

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
    await decide({ ...s, dispatch: checked(capture) }, change, 1, signal);
    return prompts;
  };
  expect(await run(true)).toEqual(await run(false));
});

it('merges a transitive bridge without broadening or confusing sibling paths', () => {
  const inputs = [gap('a', 'src/a'), gap('b', 'src/b'), gap('c', 'src/abc'), gap('d', 'src/a/impl', 'src/b/impl')];
  expect(packages(inputs, ['src']).map(p => p.findings.map(f => f.id))).toEqual([['a', 'b', 'd'], ['c']]);
  expect(() => packages([gap('invalid', 'src2/file')], ['src'])).toThrow(/Unauthorized/);
});

it('grants resolvers concrete repair paths without inheriting the original writer ownership', async () => {
  const { s, change, signal } = await fixture();
  const assignments: Assignment[] = [];
  const edit: Dispatch = async (assignment, env, accounting) => {
    if (assignment.role === 'resolver') assignments.push(assignment);
    return dispatch(assignment, env, accounting);
  };
  await decide({ ...s, dispatch: checked(edit) }, {
    ...change, role: 'finalizer', job: 'docs', authoredPaths: ['README.md'], protectedPaths: ['api.test.js'],
  }, 1, signal);
  expect(assignments).toHaveLength(1);
  expect(assignments[0]).toMatchObject({ role: 'resolver', job: 'repair', scope: ['a'], ownedPaths: ['a'] });
  expect(JSON.parse(assignments[0].evidence!)).toMatchObject({ protectedPaths: ['api.test.js'] });
});

it('rejects a stage ownership mismatch before recording an assignment or calling the adapter', async () => {
  const { s, change, db, plan, signal } = await planned();
  const job = begin(s.writer, { ...change, stage: 3, name: 'task:api', policy: 'task', scope: ['api.js'] });
  await expect(launchStageAgent(s, {
    job, role: 'implementer', brief: { design: plan, unit: plan.units[0], job: 'serial' },
    target: change.base, cwd: s.source.root, signal, scope: ['outside.js'], ownedPaths: job.scope,
  })).rejects.toThrow(/outside its declared ownership/);
  expect(db.prepare('SELECT id FROM assignments WHERE attempt=?').get(job.attempt)).toBeUndefined();
});

it.each([true, false])('rejects an integrate API request before it can reach the ledger (dispatch validation: %s)', async validates => {
  const { s, change, db, plan, signal } = await planned();
  const job = begin(s.writer, {
    ...change, stage: 3, name: 'task:api', stream: 'private:unit:api', policy: 'task', scope: ['api.js'],
  });
  const invented: Dispatch = async () => result.parse({
    status: 'failed', summary: 'corrected', apiChangeRequest: { unit: 'api', reason: 'invented export' },
  });
  const checkedDispatch = checked(invented);
  const dispatch: CheckedDispatch = validates ? checkedDispatch
    : (a, { cwd, sourceRoot, signal }, accounting) => checkedDispatch(a, { cwd, sourceRoot, signal }, accounting);
  await expect(s.git.checkout(change.base, cwd => launchStageAgent({ ...s, dispatch }, {
    job, role: 'implementer', brief: { design: plan, unit: plan.units[0], job: 'integrate' },
    target: change.base, cwd, signal, scope: ['api.js'],
  }))).rejects.toThrow(/API evolution requires a failed unit implementation/);
  const assignment = db.prepare("SELECT input,result FROM assignments WHERE role='implementer'").get();
  expect(JSON.parse(String(assignment?.input))).toMatchObject({ job: 'integrate', scope: ['api.js'] });
  expect(assignment?.result).toBeNull();
  expect(db.prepare('SELECT value FROM unit_state, json_each(api_requests_json)').all()).toEqual([]);
});

const assertion = { path: 'api.test.js', name: 'fractions' };
function failedGate(attribution?: Attribution): Gate {
  return { name: 'suite', passed: false, attribution, diagnostics: 'private gate output', durationMs: 1 };
}

it.each([
  { gates: [{ ...failedGate(), passed: true }], reason: 'No gate failed' },
  { gates: [failedGate(), { ...failedGate(), name: 'build' }], reason: 'Multiple gates failed: build, suite' },
  { gates: [failedGate()], reason: 'No failing test identities from gate suite' },
  { gates: [failedGate({ kind: 'unattributable', reason: 'non-assertion' })], reason: 'Non-assertion failure' },
  { gates: [failedGate({ kind: 'unattributable', reason: 'no-identities' })], reason: 'Runner reported no failing test identities' },
  { gates: [failedGate({ kind: 'unattributable', reason: 'invalid-report' })], reason: 'Invalid test report' },
  { gates: [failedGate({ kind: 'unattributable', reason: 'duplicate-name', test: assertion })],
    reason: 'Duplicate test name "fractions" in "api.test.js"' },
  { gates: [failedGate({ kind: 'attributed', tests: [assertion] })], missing: true, reason: 'Missing test identity on finding bug' },
  { gates: [failedGate({ kind: 'attributed', tests: [{ ...assertion, path: 'other.js' }] })],
    reason: 'Failing tests outside the edited files: "fractions" in "other.js"' },
  { gates: [failedGate({ kind: 'attributed', tests: [{ ...assertion, name: 'x'.repeat(4096) }] })],
    reason: 'Reported tests differ from failures' },
])('returns the complete rejection once to the next tester without granting repair: $reason', async ({ gates, reason, missing }) => {
  const { s, change, db, signal } = await fixture();
  const attempts: Assignment[] = [];
  const tester: Dispatch = async (assignment, { cwd }) => {
    attempts.push(assignment);
    expect(assignment.ownedPaths).toEqual([assertion.path]);
    await writeFile(join(cwd, assertion.path), 'reproducer');
    return result.parse({ status: 'failed', summary: 'defect', outputFiles: [assertion.path],
      findings: [{ ...gap('bug', 'api.js'), test: missing ? undefined : assertion }] });
  };
  await expect(decide({ ...s, dispatch: checked(tester), verify: async () => gates }, {
    ...change, role: 'finalizer', job: 'test', authoredPaths: [assertion.path], findings: undefined,
  }, 2, signal)).rejects.toThrow(reason);
  expect(attempts.map(a => a.previous?.error)).toEqual([undefined, expect.stringContaining(reason)]);
  if (gates[0].attribution?.kind === 'attributed' && reason === 'Reported tests differ from failures') {
    expect(attempts[1].previous?.error).toContain(gates[0].attribution.tests[0].name);
  }
  expect(attempts[1].instructions).not.toContain(reason);
  expect(attempts[1].previous?.error?.split(reason)).toHaveLength(2);
  expect(JSON.stringify(attempts)).not.toContain('private gate output');
  expect(db.prepare('SELECT * FROM findings').all()).toEqual([]);
});

it('resumes a rejected implementation with its failure and only the actual changed files', async () => {
  const { s, change, db, signal } = await fixture();
  const task = { ...change, stage: 3, policy: 'defer-audit' as const, job: 'serial' as const, role: 'implementer' as const,
    scope: ['a', 'b'], findings: undefined, convergence: false };
  const implement: Dispatch = async (a, env, accounting) => {
    if (a.attempt === 1) {
      await writeFile(join(env.cwd, 'a'), 'rejected edit');
      return result.parse({ status: 'failed', summary: 'missing case', outputFiles: ['a'] });
    }
    expect(a.previous?.error).toContain('missing case');
    expect(a.previous?.patch?.base).toBe(a.target);
    expect(a.previous?.patch?.diff).toContain('+rejected edit');
    expect(a.previous?.patch?.diff).not.toContain('b/b');
    expect(existsSync(join(env.cwd, 'a'))).toBe(false);
    return dispatch(a, env, accounting);
  };
  const services = { ...s, dispatch: checked(implement) };
  await expect(decide(services, task, 1, signal)).rejects.toThrow('missing case');
  await decide({ ...services, writer: claim(db, s.spec) }, task, 2, signal);
});

it('carries one package rejection and its scoped patch for multiple original findings', async () => {
  const { s, change, signal } = await fixture();
  change.findings = [gap('first', 'a'), gap('second', 'a')];
  const edit: Dispatch = async (a, env, accounting) => {
    if (a.role === 'resolver') {
      if (a.attempt === 1) {
        await writeFile(join(env.cwd, 'a'), 'wrong approach');
        return result.parse({ status: 'failed', summary: 'incomplete repair', outputFiles: ['a'] });
      }
      const prompt = materialize(s.spec, a).prompt;
      for (const text of ['missing first', 'missing second', 'incomplete repair', '+wrong approach']) {
        expect(prompt.split(text)).toHaveLength(2);
      }
      expect(a.findings.map(f => f.rawId)).toEqual(['first', 'second']);
    }
    return dispatch(a, env, accounting);
  };
  await decide({ ...s, dispatch: checked(edit) }, change, 2, signal);
});

it('routes structured local findings and prior patches without duplicating gate output', async () => {
  const { s, change, signal } = await fixture();
  const task = { ...change, stage: 3, policy: 'task' as const, job: 'serial' as const, role: 'implementer' as const,
    scope: ['a', 'b'], findings: undefined, convergence: false };
  const findings = ['a', 'b'].map(file => ({ ...gap(`original-${file}`, file), sourceRef: `old.ts::${file}` }));
  let checks = 0;
  const verify: Verify = async () => checks++ ? [{ ...failedGate(), passed: true }] : [{
    ...failedGate(), findings, diagnostics: findings.map(f => f.message).join('\n'),
  }];
  const packages: string[] = [];
  const edit: Dispatch = async (a, env, accounting) => {
    if (a.role === 'implementer') {
      for (const file of a.scope) await writeFile(join(env.cwd, file), `candidate-${file}`);
      return result.parse({ status: 'pass', summary: 'first pass', outputFiles: a.scope });
    }
    if (a.role === 'resolver') {
      const [file] = a.scope;
      packages.push(file);
      const sibling = file === 'a' ? 'b' : 'a';
      expect(a.findings).toMatchObject([{ rawId: `original-${file}`, sourceRef: `old.ts::${file}` }]);
      expect(JSON.stringify(a).split(`missing original-${file}`)).toHaveLength(2);
      expect(JSON.stringify(a)).not.toContain(`original-${sibling}`);
      expect(a.evidence).toContain(`candidate-${file}`);
      expect(a.evidence).not.toContain(`candidate-${sibling}`);
      expect(a.evidence).toContain('suite');
    }
    return dispatch(a, env, accounting);
  };
  await decide({ ...s, dispatch: checked(edit), verify }, task, 2, signal);
  expect(packages.sort()).toEqual(['a', 'b']);
});

it('carries the previous repair summary into the next resolver retry', async () => {
  const { s, change, signal } = await fixture();
  const task = { ...change, stage: 3, policy: 'task' as const, job: 'serial' as const, role: 'implementer' as const,
    scope: ['a'], findings: [gap('initial', 'a')], convergence: false };
  const previous: (string | undefined)[] = [];
  let checks = 0;
  let repairs = 0;
  const verify: Verify = async () => {
    checks += 1;
    return checks < 2
      ? [{ name: 'suite', passed: false, diagnostics: 'still failing', durationMs: 1, exitCode: 1 }]
      : [{ name: 'suite', passed: true, diagnostics: '', durationMs: 1 }];
  };
  const edit: Dispatch = async (a, env, accounting) => {
    if (a.role === 'resolver') {
      previous.push(a.previous?.summary);
      await writeFile(join(env.cwd, a.scope[0]), `fixed-${a.attempt}`);
      const summary = repairs++ === 0 ? 'first repair' : 'second repair';
      return result.parse({ status: 'pass', summary, outputFiles: a.scope });
    }
    return dispatch(a, env, accounting);
  };
  await decide({ ...s, dispatch: checked(edit), verify }, task, 2, signal);
  expect(previous).toEqual([undefined, 'first repair']);
});

it('resumes a retained edit at independent confirmation, never repeating the writer or prematurely closing debt', async () => {
  const { s, change, db, signal } = await fixture();
  const interrupted: Dispatch = async (a, env, accounting) => {
    if (a.role === 'auditor') throw new Error('lost session');
    return dispatch(a, env, accounting);
  };
  await expect(decide({ ...s, dispatch: checked(interrupted) }, change, 1, signal)).rejects.toThrow(/lost session/);
  const pending = pendingConfirmations(db);
  expect(pending).toHaveLength(1);
  expect(required(db)).toEqual(change.base);
  expect(db.prepare("SELECT value FROM decisions, json_each(lineage_json,'$.confirmations') WHERE active=1").all()).toEqual([]);
  const writer = claim(db, s.spec);
  const accepted = await decide({ ...s, writer, verify: async () => { throw new Error('Repeated verified repair'); } }, change, 1, signal);
  expect(accepted.commit).toBe(pending[0].oid);
  expect(db.prepare("SELECT count(*) n FROM assignments WHERE role='resolver'").get()?.n).toBe(1);
  expect(db.prepare("SELECT json_array_length(repair_json,'$.proofInputs') n FROM attempts WHERE id=?").get(accepted.attempt)?.n).toBe(1);
  const receipt = db.prepare(`SELECT json_extract(value,'$.finding') finding,json_extract(value,'$.verification') verification
    FROM decisions, json_each(lineage_json,'$.confirmations') WHERE active=1`).get()!;
  expect(receipt.finding).toBe(pending[0].finding);
  expect(() => assertRepairs(db, accepted.attempt, Number(receipt.verification))).not.toThrow();
  expect(() => assertRepairs(db, accepted.attempt, 0)).toThrow(/confirmation/);
  expect(pendingConfirmations(db)).toEqual([]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

it('rejects duplicate files from an injected dispatcher before persistence', async () => {
  const { s, change, db, signal } = await fixture();
  const mutate: Dispatch = async (assignment, env, accounting) => {
    const answer = await dispatch(assignment, env, accounting);
    if (assignment.role === 'auditor') answer.checkedFiles?.push('a');
    return answer;
  };
  await expect(decide({ ...s, dispatch: checked(mutate) }, change, 1, signal)).rejects.toThrow('Duplicate checked file');
  expect(db.prepare("SELECT result FROM assignments WHERE role='auditor'").get()).toEqual({ result: null });
  expect(required(db)).toEqual(change.base);
});

it('assigns the surviving repair paths and every required file independently of patch size', async () => {
  const { s, change, signal } = await fixture();
  change.findings = [gap('entry', 'api.js', 'unchanged.js'), gap('manifest', 'package.json')];
  const review: Dispatch = async (assignment, env) => {
    if (assignment.role === 'resolver') {
      const file = assignment.scope[0];
      await writeFile(join(env.cwd, file), file === 'api.js' ? 'x'.repeat(150_000) : '{}');
      return result.parse({ status: 'pass', summary: 'changed', outputFiles: [file] });
    }
    expect(assignment.scope).toEqual(['api.js', 'package.json']);
    expect(assignment.findings).toMatchObject([
      { id: 'finding-1', paths: ['api.js'] }, { id: 'finding-2', paths: ['package.json'] },
    ]);
    return verdict(assignment);
  };
  await decide({ ...s, dispatch: checked(review) }, change, 1, signal);
});

it('rejects a noncausal path and accepts a valid causal citation on retry', async () => {
  const { s, change, db, signal } = await fixture();
  change.findings = [gap('a', 'a'), gap('b', 'b')];
  const bad: Dispatch = async (a, env, accounting) => {
    const answer = await dispatch(a, env, accounting);
    for (const citation of answer.citations ?? []) citation.path = 'a';
    return answer;
  };
  await expect(decide({ ...s, dispatch: checked(bad) }, change, 1, signal)).rejects.toThrow(/causal citation/);
  expect(pendingConfirmations(db)).toHaveLength(2);
  await expect(decide(s, change, 1, signal)).rejects.toThrow(/round limit/);
  const retry: Dispatch = async (a, env, accounting) => {
    expect(a.previous?.error).toBe('Missing causal citation');
    const answer = await dispatch(a, env, accounting);
    for (const citation of answer.citations ?? []) citation.line = 1;
    return answer;
  };
  await decide({ ...s, dispatch: checked(retry), writer: claim(db, s.spec) }, change, 1, signal);
  expect(db.prepare("SELECT count(*) n FROM assignments WHERE role='resolver'").get()?.n).toBe(2);
});

it('carries rejected audit findings once through repair and causal confirmation', async () => {
  const { s, change, signal } = await fixture();
  const retry: Dispatch = async (a, env, accounting) => {
    if (a.role === 'auditor' && a.attempt === 1) {
      return result.parse({ status: 'failed', summary: 'gap remains', findings: [gap('b', 'b')] });
    }
    if (a.attempt === 2) {
      expect(JSON.stringify(a).match(/missing b/g)).toHaveLength(1);
      if (a.role === 'auditor') expect(a.previous?.error).toBe('Rejected: gap remains');
    }
    return dispatch(a, env, accounting);
  };
  await decide({ ...s, dispatch: checked(retry) }, change, 2, signal);
});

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
  await decide({ ...s, dispatch: checked(expand) }, change, 3, signal);
  expect(scopes).toEqual([['a'], ['a'], ['a', 'b']]);
  expect(db.prepare(`SELECT json_extract(s.value,'$.approved') approved
    FROM assignments a, json_each(a.package_json,'$.scopes') s ORDER BY a.id`).all()).toEqual([{ approved: 0 }, { approved: 1 }]);
});

it('keeps semantic no-edit costs across sessions and never dispatches beyond the limit', async () => {
  const { s, change, db, signal } = await fixture();
  change.stage = 3;
  change.policy = 'task';
  change.convergence = false;
  const noEdit: Dispatch = async () => result.parse({ status: 'pass', summary: 'no change', outputFiles: [] });
  await expect(decide({ ...s, dispatch: checked(noEdit) }, change, 1, signal)).rejects.toThrow(/No edit/);
  await expect(decide({ ...s, writer: claim(db, s.spec) }, change, 1, signal)).rejects.toThrow(/round limit/);
  expect(db.prepare("SELECT json_extract(package_json,'$.outcome') disposition FROM assignments WHERE package_json IS NOT NULL").all())
    .toEqual([{ disposition: 'no-edit' }]);
  expect(required(db)).toEqual(change.base);
});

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
  const final = await decide({ ...s, dispatch: checked(delayed) }, change, 2, signal);
  expect(edits.sort()).toEqual(['a', 'b', 'b']);
  expect(db.prepare("SELECT json_array_length(repair_json,'$.inputs') n FROM attempts WHERE id=?").get(final.attempt)?.n).toBe(2);
});

it('reopens only the recurring assertion when one resolver handled two findings', async () => {
  const { s, change, db, signal } = await fixture();
  const tests = ['a', 'b'].map(name => ({ name, path: 'app.test.js' }));
  change.findings = tests.map(test => ({ ...gap(test.name, test.name, 'shared'), test }));
  const repair: Dispatch = async (assignment, env) => {
    if (assignment.role === 'auditor') return verdict(assignment);
    const files = assignment.findings.map(finding => finding.paths[0]);
    expect(files).toEqual(assignment.attempt === 1 ? ['a', 'b'] : ['b']);
    for (const file of files) await writeFile(join(env.cwd, file), String(assignment.attempt));
    return result.parse({ status: 'pass', summary: 'edited', outputFiles: files });
  };
  const verify: Verify = async subject => {
    const passed = await readFile(join(subject.cwd, 'b'), 'utf8') === '2';
    return [{ name: 'suite', passed, diagnostics: '', durationMs: 1,
      attribution: passed ? undefined : { kind: 'attributed', tests: [tests[1]] } }];
  };
  await decide({ ...s, dispatch: checked(repair), verify }, change, 2, signal);
  expect(db.prepare("SELECT value FROM decisions, json_each(lineage_json,'$.confirmations') WHERE active=1").all()).toHaveLength(2);
});

it('stops after three non-improving parity rounds even without a new finding envelope', async () => {
  const { s, change, db, signal } = await fixture();
  const noEdit: Dispatch = async () => result.parse({ status: 'pass', summary: 'unchanged', outputFiles: [] });
  await expect(decide({ ...s, dispatch: checked(noEdit) }, change, 9, signal)).rejects.toThrow(/no improvement/);
  expect(db.prepare('SELECT package_json FROM assignments WHERE package_json IS NOT NULL').all()).toHaveLength(3);
});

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
  await expect(decide({ ...s, dispatch: checked(flaky), verify: async () => { throw new Error('interrupted checks'); } },
    change, 2, signal)).rejects.toThrow(/interrupted checks/);
  const final = await decide({ ...s, writer: claim(db, s.spec), dispatch: checked(flaky), verify }, change, 2, signal);
  expect(await s.git.changed(change.base, final)).toEqual(['a', 'b']);
  expect(db.prepare(`SELECT json_extract(p.value,'$.kind') kind
    FROM attempts a, json_each(a.repair_json,'$.probes') p ORDER BY json_extract(p.value,'$.id')`).all().map(r => r.kind))
    .toEqual([expect.stringMatching(/^isolated:/), expect.stringMatching(/^isolated:/), 'rebuilt']);
  expect(db.prepare("SELECT value FROM attempts, json_each(repair_json,'$.rebuild.exclusions')").all()).toHaveLength(1);
  expect(db.prepare("SELECT count(*) n FROM assignments WHERE role='resolver'").get()?.n).toBe(3);
});

it('clamps an out-of-scope gate finding to the frozen task scope and repairs locally', async () => {
  const { s, change, signal, db } = await fixture();
  const verify: Verify = async subject => {
    const file = join(subject.cwd, 'a');
    if (existsSync(file) && readFileSync(file, 'utf8') === 'resolved') {
      return [{ name: 'suite', passed: true, diagnostics: '', durationMs: 1 }];
    }
    return [{ name: 'suite', passed: false, diagnostics: 'dependency failed in b', durationMs: 1, exitCode: 1,
      findings: [{ id: 'outside', message: 'dependency failed in b', paths: ['b'], obligations: [] }] }];
  };
  const scopes: (readonly string[])[] = [];
  const custom: Dispatch = async (assignment, env) => {
    if (assignment.role === 'auditor') return verdict(assignment);
    await writeFile(join(env.cwd, 'a'), assignment.role === 'resolver' ? 'resolved' : 'implemented');
    if (assignment.role === 'resolver') scopes.push(assignment.scope);
    return result.parse({ status: 'pass', summary: 'done', outputFiles: ['a'] });
  };
  const task = { ...change, stage: 3, policy: 'task' as const, job: 'serial' as const, role: 'implementer' as const,
    stream: 'private:test-scope', scope: ['a'], findings: undefined, convergence: false, selection: { obligations: [] },
    effects: { disposition: 'retain' as const } };
  await decide({ ...s, verify, dispatch: checked(custom) }, task, 3, signal);
  expect(scopes).toEqual([['a']]);
  expect(db.prepare('SELECT 1 FROM decisions d JOIN work_items w ON w.id=d.work WHERE d.active=1 AND w.name=?').get(change.name)).toBeDefined();
});

it('counts a finding that targets a pinned end-to-end reproducer as a refusal instead of throwing', async () => {
  const { s, change, signal, db } = await fixture();
  const guarded = { ...change, stage: 5, name: 'final:e2e-tester', policy: 'parity' as const, role: 'finalizer' as const,
    job: 'test' as const, stream: 'private:final', scope: ['.'], authoredPaths: ['app.test.js'],
    protectedPaths: ['app.test.js'], convergence: false, findings: [gap('pinned', 'app.test.js')],
    selection: { obligations: [] }, effects: { disposition: 'retain' as const } };
  await expect(decide(s, guarded, 1, signal)).rejects.toThrow(/exhausted \(round limit\): Repair targets a protected end-to-end reproducer/);
  expect(db.prepare("SELECT outcome FROM attempts a JOIN work_items w ON w.id=a.work WHERE w.name='final:e2e-tester' ORDER BY a.id").all())
    .toEqual([{ outcome: 'failed' }]);
  expect(db.prepare('SELECT 1 FROM decisions d JOIN work_items w ON w.id=d.work WHERE d.active=1 AND w.name=?').get('final:e2e-tester')).toBeUndefined();
});

it('derives changed files from git when outputFiles is omitted or mismatched within scope', async () => {
  const { s, change, signal } = await fixture();
  const edit: Dispatch = async (a, env) => {
    if (a.role === 'auditor') return verdict(a);
    await writeFile(join(env.cwd, 'a'), 'fixed');
    return result.parse({ status: 'pass', summary: 'done' });
  };
  await expect(decide({ ...s, dispatch: checked(edit) }, change, 1, signal)).resolves.toBeDefined();
});

it('routes raw compiler diagnostics without a findings envelope inside unit scope', async () => {
  const { s, change, signal } = await fixture();
  let failedOnce = false;
  const verify: Verify = async ({ scope }) => {
    if (!failedOnce) {
      failedOnce = true;
      return [{ name: `${scope}-build`, passed: false, exitCode: 1, diagnostics: 'error[E0308]: mismatched types', durationMs: 1 }];
    }
    return [{ name: `${scope}-build`, passed: true, diagnostics: '', durationMs: 1 }];
  };
  const seen: string[] = [];
  const edit: Dispatch = async (a, env) => {
    if (a.role === 'resolver') seen.push(a.evidence ?? '');
    if (a.role === 'auditor') return verdict(a);
    await writeFile(join(env.cwd, 'a'), a.role === 'resolver' ? 'repaired' : 'initial');
    return result.parse({ status: 'pass', summary: 'done' });
  };
  const task = {
    ...change, stage: 3, name: 'task:raw-diag', policy: 'task' as const, job: 'serial' as const, role: 'implementer' as const,
    stream: 'private:raw-diag', scope: ['a'], findings: undefined, convergence: false, selection: { obligations: [] },
    effects: { disposition: 'retain' as const },
  };
  await decide({ ...s, verify, dispatch: checked(edit) }, task, 2, signal);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toContain('error[E0308]: mismatched types');
});
