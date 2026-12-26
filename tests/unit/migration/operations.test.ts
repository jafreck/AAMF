import '../../shared/migration.ts';
import { activeSlots, foreignKeyViolations, pendingConfirmations, repairExclusionCount, repairProbes } from '../../shared/ledger-probes.ts';
import { dispatch, fixture, gap, planned, propose, verdict } from '../../shared/operations.ts';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { checked } from '../../../src/agents/protocol.ts';
import { result, type Assignment, type Attribution, type CheckedDispatch, type Dispatch, type Gate, type Verify } from '../../../src/contracts.ts';
import { launchStageAgent } from '../../../src/migration/invocation.ts';
import { decide, packages } from '../../../src/migration/operations.ts';
import { requirements } from '../../../src/migration/policy.ts';
import { plan as planStage } from '../../../src/migration/planning.ts';
import { assertRepairs, limitReason } from '../../../src/migration/repair-state.ts';
import { required } from '../../../src/state/identity.ts';
import { readAttemptDetails, readDiagnostics, readFacts } from '../../../src/state/read-facts.ts';
import { readSpillovers } from '../../../src/state/spillovers.ts';
import { claim } from '../../../src/state/schema.ts';
import { begin, fail } from '../../../src/state/work.ts';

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
    await decide({ ...s, dispatch: checked(capture) }, change, { maxAttempts: 1 }, signal);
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
  }, { maxAttempts: 1 }, signal);
  expect(assignments).toHaveLength(1);
  expect(assignments[0]).toMatchObject({ role: 'resolver', job: 'repair', scope: ['a'], ownedPaths: ['a'] });
  expect(JSON.parse(assignments[0].evidence!)).toMatchObject({ protectedPaths: ['api.test.js'] });
});

it('rejects a stage ownership mismatch before recording an assignment or calling the adapter', async () => {
  const { s, change, db, plan, signal } = await planned();
  const job = begin(s.writer, { ...change, stage: 3, name: 'task:api', policy: 'task', scope: ['api.js'] });
  await expect(launchStageAgent(s, {
    job, role: 'implementer', brief: { design: plan, unit: plan.units[0], job: 'task' },
    target: change.base, cwd: s.source.root, signal, scope: ['outside.js'], ownedPaths: job.scope,
  })).rejects.toThrow(/outside its declared ownership/);
  expect(readFacts(db).assignments.filter(row => row.attempt === job.attempt)).toEqual([]);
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
  const facts = readFacts(db);
  const details = readAttemptDetails(db, facts.attempts.map(row => row.id));
  const assignment = details.assignments.find(row => row.role === 'implementer');
  expect(JSON.parse(String(assignment?.input))).toMatchObject({ job: 'integrate', scope: ['api.js'] });
  expect(assignment?.result).toBeNull();
  expect(readDiagnostics(db).apiRequests).toEqual([]);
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
  }, { maxAttempts: 2 }, signal)).rejects.toThrow(reason);
  expect(attempts.map(a => a.previous?.error)).toEqual([undefined, expect.stringContaining(reason)]);
  if (gates[0].attribution?.kind === 'attributed' && reason === 'Reported tests differ from failures') {
    expect(attempts[1].previous?.error).toContain(gates[0].attribution.tests[0].name);
  }
  expect(attempts[1].instructions).not.toContain(reason);
  expect(attempts[1].previous?.error).toContain(reason);
  expect(attempts[1].previous?.error).not.toContain('private gate output');
  expect(attempts[1].evidence).toBeUndefined();
  expect(readFacts(db).repairs).toEqual([]);
});

it('resumes a rejected implementation with its failure and only the actual changed files', async () => {
  const { s, change, db, signal } = await fixture();
  const task = { ...change, stage: 3, policy: 'task' as const, job: 'task' as const, role: 'implementer' as const,
    scope: ['a', 'b'], findings: undefined };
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
  await expect(decide(services, task, { maxAttempts: 1 }, signal)).rejects.toThrow('missing case');
  await decide({ ...services, writer: claim(db, s.spec) }, task, { maxAttempts: 2 }, signal);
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
      expect(a.findings.map(f => f.rawId)).toEqual(['first', 'second']);
      expect(a.findings.map(f => f.message)).toEqual(['missing first', 'missing second']);
      expect(a.previous?.error).toContain('incomplete repair');
      expect(a.previous?.patch?.diff).toContain('+wrong approach');
      expect(a.previous?.findings).toBeUndefined();
    }
    return dispatch(a, env, accounting);
  };
  await decide({ ...s, dispatch: checked(edit) }, change, { maxAttempts: 2 }, signal);
});

it('routes structured local findings and prior patches without duplicating gate output', async () => {
  const { s, change, plan, signal } = await planned();
  const task = { ...change, stage: 3, stream: 'private:unit:api', policy: 'unit' as const, job: 'integrate' as const, role: 'implementer' as const,
    unit: plan.units[0], scope: ['a', 'b'], findings: undefined, effects: { disposition: 'retain' as const } };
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
      expect(a.findings).toMatchObject([{ rawId: `original-${file}`, sourceRef: `old.ts::${file}`, message: `missing original-${file}` }]);
      expect(a.previous).toBeUndefined();
      expect(a.evidence).toContain(`candidate-${file}`);
      expect(a.evidence).not.toContain(`candidate-${sibling}`);
      expect(a.evidence).toContain('suite');
    }
    return dispatch(a, env, accounting);
  };
  await decide({ ...s, dispatch: checked(edit), verify }, task, { maxAttempts: 2 }, signal);
  expect(packages.sort()).toEqual(['a', 'b']);
});

it('handles path-disjoint findings in one resolver invocation when parallelRepairs is false', async () => {
  const { s, change, db, signal } = await fixture();
  const task = { ...change, stage: 3, policy: 'task' as const, job: 'task' as const, role: 'implementer' as const,
    scope: ['package.json', 'b'], findings: undefined, parallelRepairs: false };
  const findings = [gap('first', 'package.json'), gap('second', 'b'), gap('third', 'package.json')];
  let checks = 0;
  const verify: Verify = async () => checks++ ? [{ ...failedGate(), passed: true }] : [{
    ...failedGate(), findings, diagnostics: 'shared gate failure',
  }];
  const resolvers: Assignment[] = [];
  const edit: Dispatch = async (a, env, accounting) => {
    if (a.role === 'implementer') {
      for (const file of a.scope) await writeFile(join(env.cwd, file), `candidate-${file}`);
      return result.parse({ status: 'pass', summary: 'first pass', outputFiles: a.scope });
    }
    if (a.role === 'resolver') {
      resolvers.push(a);
      for (const file of a.scope) await writeFile(join(env.cwd, file), `fixed-${file}`);
      return result.parse({ status: 'pass', summary: 'fixed all', outputFiles: a.scope });
    }
    return dispatch(a, env, accounting);
  };
  await decide({ ...s, dispatch: checked(edit), verify }, task, { maxAttempts: 2 }, signal);
  expect(resolvers).toHaveLength(1);
  expect(resolvers[0].scope).toEqual(['package.json', 'b']);
  expect(resolvers[0].ownedPaths).toEqual(['package.json', 'b']);
  expect(resolvers[0].findings.map(f => f.rawId)).toEqual(['first', 'second', 'third']);
  expect(resolvers[0].evidence).toContain('candidate-package.json');
  expect(resolvers[0].evidence).toContain('candidate-b');
  expect(JSON.parse(resolvers[0].evidence!).observations).toHaveLength(1);
  const facts = readFacts(db);
  expect(new Set(facts.packages.map(row => row.assignment)).size).toBe(1);
  expect(facts.manifest).toHaveLength(1);
  expect(facts.packages).toHaveLength(3);
  expect(facts.assignments.filter(row => row.role === 'auditor')).toHaveLength(0);
  expect(facts.confirmations).toHaveLength(3);
  expect(pendingConfirmations(db)).toEqual([]);
});

it('recovers a single combined resolver edit on resume when parallelRepairs is false', async () => {
  const { s, change, db, signal } = await fixture();
  const task = { ...change, stage: 3, policy: 'task' as const, job: 'task' as const, role: 'implementer' as const,
    scope: ['a', 'b'], findings: [gap('first', 'a'), gap('second', 'b')], parallelRepairs: false };
  const interrupted: Dispatch = async (a, env, accounting) => {
    if (a.role === 'auditor') throw new Error('lost session');
    if (a.role === 'resolver') {
      for (const file of a.scope) await writeFile(join(env.cwd, file), `fixed-${file}`);
      return result.parse({ status: 'pass', summary: 'fixed all', outputFiles: a.scope });
    }
    return dispatch(a, env, accounting);
  };
  await expect(decide({ ...s, dispatch: checked(interrupted) }, task, { maxAttempts: 1 }, signal)).rejects.toThrow(/lost session/);
  const writer = claim(db, s.spec);
  await decide({ ...s, writer, verify: async () => { throw new Error('Repeated verified repair'); } }, task, { maxAttempts: 1 }, signal);
  const facts = readFacts(db);
  expect(facts.assignments.filter(row => row.role === 'resolver')).toHaveLength(1);
  expect(new Set(facts.packages.map(row => row.assignment)).size).toBe(1);
  expect(facts.confirmations).toHaveLength(2);
});

it('rejects out-of-scope findings when parallelRepairs is false', async () => {
  const { s, change, signal } = await fixture();
  const task = { ...change, stage: 3, policy: 'task' as const, job: 'task' as const, role: 'implementer' as const,
    scope: ['a'], findings: [gap('invalid', 'outside')], parallelRepairs: false };
  await expect(decide(s, task, { maxAttempts: 1 }, signal)).rejects.toThrow(/Unauthorized repair scope/);
});

it('carries the previous repair summary into the next resolver retry', async () => {
  const { s, change, plan, signal } = await planned();
  const task = { ...change, stage: 3, stream: 'private:unit:api', policy: 'unit' as const, job: 'integrate' as const, role: 'implementer' as const,
    unit: plan.units[0], scope: ['a'], findings: [gap('initial', 'a')], effects: { disposition: 'retain' as const } };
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
  await decide({ ...s, dispatch: checked(edit), verify }, task, { maxAttempts: 2 }, signal);
  expect(previous).toEqual([undefined, 'first repair']);
});

it('resumes a retained edit at independent confirmation, never repeating the writer or prematurely closing debt', async () => {
  const { s, change, db, signal } = await fixture();
  const interrupted: Dispatch = async (a, env, accounting) => {
    if (a.role === 'auditor') throw new Error('lost session');
    return dispatch(a, env, accounting);
  };
  await expect(decide({ ...s, dispatch: checked(interrupted) }, change, { maxAttempts: 1 }, signal)).rejects.toThrow(/lost session/);
  const pending = pendingConfirmations(db);
  expect(pending).toHaveLength(1);
  expect(required(db)).toEqual(change.base);
  expect(readFacts(db).confirmations).toEqual([]);
  const writer = claim(db, s.spec);
  const accepted = await decide({ ...s, writer, verify: async () => { throw new Error('Repeated verified repair'); } }, change, { maxAttempts: 1 }, signal);
  expect(accepted.commit).toBe(pending[0].oid);
  const facts = readFacts(db);
  expect(facts.assignments.filter(row => row.role === 'resolver')).toHaveLength(1);
  expect(db.prepare('SELECT count(*) n FROM repair_proof_inputs WHERE attempt=?').get(accepted.attempt)?.n).toBe(1);
  const [receipt] = facts.confirmations;
  expect(receipt.finding).toBe(pending[0].finding);
  expect(() => assertRepairs(db, accepted.attempt, receipt.verification, change.stage)).not.toThrow();
  expect(() => assertRepairs(db, accepted.attempt, 0, change.stage)).toThrow(/confirmation/);
  expect(pendingConfirmations(db)).toEqual([]);
  expect(foreignKeyViolations(db)).toEqual([]);
});

it('rejects duplicate files from an injected dispatcher before persistence', async () => {
  const { s, change, db, signal } = await fixture();
  const mutate: Dispatch = async (assignment, env, accounting) => {
    const answer = await dispatch(assignment, env, accounting);
    if (assignment.role === 'auditor') answer.checkedFiles?.push('a');
    return answer;
  };
  await expect(decide({ ...s, dispatch: checked(mutate) }, change, { maxAttempts: 1 }, signal)).rejects.toThrow('Duplicate checked file');
  const facts = readFacts(db);
  const details = readAttemptDetails(db, facts.attempts.map(row => row.id));
  expect(details.assignments.filter(row => row.role === 'auditor').map(row => ({ result: row.result })))
    .toEqual([{ result: null }]);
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
  await decide({ ...s, dispatch: checked(review) }, change, { maxAttempts: 1 }, signal);
});

it('rejects a noncausal path and accepts a valid causal citation on retry', async () => {
  const { s, change, db, signal } = await fixture();
  change.findings = [gap('a', 'a'), gap('b', 'b')];
  const bad: Dispatch = async (a, env, accounting) => {
    const answer = await dispatch(a, env, accounting);
    for (const citation of answer.citations ?? []) citation.path = 'a';
    return answer;
  };
  await expect(decide({ ...s, dispatch: checked(bad) }, change, { maxAttempts: 1 }, signal)).rejects.toThrow(/causal citation/);
  expect(pendingConfirmations(db)).toHaveLength(2);
  await expect(decide(s, change, { maxAttempts: 1 }, signal)).rejects.toThrow(/round limit/);
  const retry: Dispatch = async (a, env, accounting) => {
    expect(a.previous?.error).toBe('Missing causal citation');
    const answer = await dispatch(a, env, accounting);
    for (const citation of answer.citations ?? []) citation.line = 1;
    return answer;
  };
  await decide({ ...s, dispatch: checked(retry), writer: claim(db, s.spec) }, change, { maxAttempts: 1 }, signal);
  expect(readFacts(db).assignments.filter(row => row.role === 'resolver')).toHaveLength(2);
});

it('carries rejected audit findings once through repair and causal confirmation', async () => {
  const { s, change, signal } = await fixture();
  const retry: Dispatch = async (a, env, accounting) => {
    if (a.role === 'auditor' && a.attempt === 1) {
      return result.parse({ status: 'failed', summary: 'gap remains', findings: [gap('b', 'b')] });
    }
    if (a.attempt === 2) {
      expect(a.findings.filter(f => f.message === 'missing b')).toHaveLength(1);
      expect(a.previous?.findings).toBeUndefined();
      if (a.role === 'auditor') expect(a.previous?.error).toBe('Rejected: gap remains');
    }
    return dispatch(a, env, accounting);
  };
  await decide({ ...s, dispatch: checked(retry) }, change, { maxAttempts: 2 }, signal);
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
  await decide({ ...s, dispatch: checked(expand) }, change, { maxAttempts: 3 }, signal);
  expect(scopes).toEqual([['a'], ['a'], ['a', 'b']]);
  expect(readDiagnostics(db).repairScopes.map(row => ({ approved: row.approved })))
    .toEqual([{ approved: 0 }, { approved: 1 }]);
});

it('resets semantic no-edit retry budgets per session while keeping prior costs', async () => {
  const { s, change, db, signal } = await fixture();
  change.stage = 3;
  change.policy = 'task';
  let calls = 0;
  const noEdit: Dispatch = async () => {
    calls++;
    return result.parse({ status: 'pass', summary: 'no change', outputFiles: [] });
  };
  await expect(decide({ ...s, dispatch: checked(noEdit) }, change, { maxAttempts: 1 }, signal)).rejects.toThrow(/No edit/);
  expect(calls).toBe(1);
  await expect(decide({ ...s, writer: claim(db, s.spec), dispatch: checked(noEdit) }, change, { maxAttempts: 1 }, signal)).rejects.toThrow(/No edit/);
  expect(calls).toBe(2);
  expect(readDiagnostics(db).repairDispositions.map(row => ({ disposition: row.disposition }))).toEqual([
    { disposition: 'no-edit' },
    { disposition: 'no-edit' },
  ]);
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
  const final = await decide({ ...s, dispatch: checked(delayed) }, change, { maxAttempts: 2 }, signal);
  expect(edits.sort()).toEqual(['a', 'b', 'b']);
  expect(readFacts(db).packages.filter(row => row.acceptance === final.id)).toHaveLength(2);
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
  await decide({ ...s, dispatch: checked(repair), verify }, change, { maxAttempts: 2 }, signal);
  expect(readFacts(db).confirmations).toHaveLength(2);
});

it('stops after three non-improving parity rounds even without a new finding envelope', async () => {
  const { s, change, db, signal } = await fixture();
  const noEdit: Dispatch = async () => result.parse({ status: 'pass', summary: 'unchanged', outputFiles: [] });
  await expect(decide({ ...s, dispatch: checked(noEdit) }, change, { maxAttempts: 9, stallAfter: 3 }, signal)).rejects.toThrow(/no improvement/);
  expect(new Set(readFacts(db).packages.map(row => row.assignment)).size).toBe(3);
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
    change, { maxAttempts: 2 }, signal)).rejects.toThrow(/interrupted checks/);
  const final = await decide({ ...s, writer: claim(db, s.spec), dispatch: checked(flaky), verify }, change, { maxAttempts: 2 }, signal);
  expect(await s.git.changed(change.base, final)).toEqual(['a', 'b']);
  expect(repairProbes(db).map(r => r.kind))
    .toEqual([expect.stringMatching(/^isolated:/), expect.stringMatching(/^isolated:/), 'rebuilt']);
  expect(repairExclusionCount(db)).toBe(1);
  expect(readFacts(db).assignments.filter(row => row.role === 'resolver')).toHaveLength(3);
});

it('clamps an out-of-scope gate finding to the frozen task scope and repairs locally', async () => {
  const { s, change, signal, db } = await fixture();
  const scopes: (readonly string[])[] = [];
  const task = { ...change, stage: 3, policy: 'task' as const, job: 'task' as const, role: 'implementer' as const,
    stream: 'private:test-scope', scope: ['package.json'], findings: undefined, selection: { obligations: [] },
    effects: { disposition: 'retain' as const } };
  const fileVerify: Verify = async subject => {
    const file = join(subject.cwd, 'package.json');
    if (existsSync(file) && readFileSync(file, 'utf8') === 'resolved') {
      return [{ name: 'suite', passed: true, diagnostics: '', durationMs: 1 }];
    }
    return [{ name: 'suite', passed: false, diagnostics: 'dependency failed in b', durationMs: 1, exitCode: 1,
      findings: [{ id: 'outside', message: 'dependency failed in b', paths: ['b'], obligations: [] }] }];
  };
  const fileCustom: Dispatch = async (assignment, env) => {
    if (assignment.role === 'auditor') return verdict(assignment);
    await writeFile(join(env.cwd, 'package.json'), assignment.role === 'resolver' ? 'resolved' : 'implemented');
    if (assignment.role === 'resolver') scopes.push(assignment.scope);
    return result.parse({ status: 'pass', summary: 'done', outputFiles: ['package.json'] });
  };
  await decide({ ...s, verify: fileVerify, dispatch: checked(fileCustom) }, task, { maxAttempts: 3 }, signal);
  expect(scopes).toEqual([['package.json']]);
  expect(activeSlots(db).some(row => row.name === change.name)).toBe(true);
});

it('counts a finding that targets a pinned end-to-end reproducer as a refusal instead of throwing', async () => {
  const { s, change, signal, db } = await fixture();
  const guarded = { ...change, stage: 5, name: 'final:e2e-tester', policy: 'parity' as const, role: 'finalizer' as const,
    job: 'test' as const, stream: 'private:final', scope: ['.'], authoredPaths: ['app.test.js'],
    protectedPaths: ['app.test.js'], findings: [gap('pinned', 'app.test.js')],
    selection: { obligations: [] }, effects: { disposition: 'retain' as const } };
  await expect(decide(s, guarded, { maxAttempts: 1 }, signal)).rejects.toThrow(/exhausted \(round limit\): Repair targets a protected end-to-end reproducer/);
  expect(readFacts(db).attempts.filter(row => row.name === 'final:e2e-tester')
    .sort((a, b) => a.id - b.id).map(row => ({ outcome: row.outcome })))
    .toEqual([{ outcome: 'failed' }]);
  expect(activeSlots(db).some(row => row.name === 'final:e2e-tester')).toBe(false);
});

it('derives changed files from git when outputFiles is omitted or mismatched within scope', async () => {
  const { s, change, signal } = await fixture();
  const edit: Dispatch = async (a, env) => {
    if (a.role === 'auditor') return verdict(a);
    await writeFile(join(env.cwd, 'a'), 'fixed');
    return result.parse({ status: 'pass', summary: 'done' });
  };
  await expect(decide({ ...s, dispatch: checked(edit) }, change, { maxAttempts: 1 }, signal)).resolves.toBeDefined();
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
  const task = {
    ...change, stage: 3, name: 'task:raw-diag', policy: 'task' as const, job: 'task' as const, role: 'implementer' as const,
    stream: 'private:raw-diag', scope: ['package.json'], findings: undefined, selection: { obligations: [] },
    effects: { disposition: 'retain' as const },
  };
  const diagEdit: Dispatch = async (a, env) => {
    if (a.role === 'resolver') seen.push(a.evidence ?? '');
    if (a.role === 'auditor') return verdict(a);
    await writeFile(join(env.cwd, 'package.json'), a.role === 'resolver' ? 'repaired' : 'initial');
    return result.parse({ status: 'pass', summary: 'done' });
  };
  await decide({ ...s, verify, dispatch: checked(diagEdit) }, task, { maxAttempts: 2 }, signal);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toContain('error[E0308]: mismatched types');
});

it.each([
  { name: 'skeleton', stage: 2, stream: 'head', policy: 'scaffold' as const, scope: ['.'], authoredPaths: ['a'], agent: { role: 'implementer' as const, job: 'scaffold' as const } },
  { name: 'task:a', stage: 3, stream: 'private:unit:a', policy: 'task' as const, scope: ['a'], authoredPaths: ['a'], agent: { role: 'implementer' as const, job: 'task' as const } },
  { name: 'integrate:a', stage: 3, stream: 'private:unit:a', policy: 'unit' as const, scope: ['a'], authoredPaths: ['a'], agent: { role: 'implementer' as const, job: 'integrate' as const } },
  { name: 'publish:api', stage: 3, stream: 'head', policy: 'unit' as const, scope: ['a'], authoredPaths: ['a'], agent: { role: 'implementer' as const, job: 'integrate' as const } },
  { name: 'final:e2e-tester', stage: 5, stream: 'private:final', policy: 'parity' as const, scope: ['.'], authoredPaths: ['app.test.js'], agent: { role: 'finalizer' as const, job: 'test' as const } },
  { name: 'final:doc-writer', stage: 5, stream: 'private:final', policy: 'parity' as const, scope: ['.'], authoredPaths: ['README.md'], agent: { role: 'finalizer' as const, job: 'docs' as const } },
])('resets decision retry budget per session while staying bounded for $name', async target => {
  const scaffold = target.name === 'skeleton';
  const { s, change, db, signal, plan } = scaffold ? await propose() : await planned();
  const verify: Verify = async subject => [{ name: subject.scope, passed: true, diagnostics: '', durationMs: 1 }];
  let dependencies = change.dependencies;
  let deltas: typeof change.deltas;
  const effects = scaffold
    ? { disposition: 'publish' as const, boundary: 'skeleton', plan }
    : target.name === 'publish:api'
      ? { disposition: 'publish' as const, boundary: 'cut:api', units: ['api'] }
      : { disposition: 'retain' as const };
  if (target.name === 'publish:api') {
    const tip = await decide({ ...s, verify }, {
      ...change, stage: 3, name: 'integrate:api', stream: 'private:unit:api', policy: 'unit',
      role: 'implementer', job: 'integrate', scope: ['a'], unit: plan.units[0],
      findings: undefined, selection: { obligations: [] }, effects: { disposition: 'retain' },
    }, { maxAttempts: 1 }, signal);
    dependencies = ['private:unit:api'];
    deltas = [{ from: change.base, to: tip }];
  }
  const limit = 2;
  let calls = 0;
  let succeedAt = Infinity;
  const attempts: number[] = [];
  const custom: Dispatch = async (a, env) => {
    if (a.role === 'auditor') return verdict(a);
    attempts.push(a.attempt);
    if (calls++ < succeedAt) return result.parse({ status: 'failed', summary: `fail-${calls}` });
    const file = target.authoredPaths[0];
    await writeFile(join(env.cwd, file), 'ok');
    return result.parse({ status: 'pass', summary: 'done', outputFiles: [file] });
  };
  const decision = {
    ...change, ...target.agent, stage: target.stage, name: target.name, stream: target.stream, policy: target.policy,
    scope: target.scope, dependencies, deltas, authoredPaths: target.authoredPaths,
    unit: target.policy === 'unit' ? plan.units[0] : undefined,
    findings: undefined, selection: { obligations: [] }, effects,
  };
  await expect(decide({ ...s, verify, dispatch: checked(custom) }, decision, { maxAttempts: limit }, signal))
    .rejects.toThrow(/exhausted \(round limit\)/);
  expect(calls).toBe(2);
  expect(attempts).toEqual([1, 2]);

  await expect(decide({ ...s, verify, writer: claim(db, s.spec), dispatch: checked(custom) }, decision, { maxAttempts: limit }, signal))
    .rejects.toThrow(/exhausted \(round limit\)/);
  expect(calls).toBe(4);
  expect(attempts).toEqual([1, 2, 3, 4]);

  succeedAt = 4;
  await expect(decide({ ...s, verify, writer: claim(db, s.spec), dispatch: checked(custom) }, decision, { maxAttempts: limit }, signal))
    .resolves.toBeDefined();
  expect(calls).toBe(5);
  expect(attempts).toEqual([1, 2, 3, 4, 5]);
  const rows = [...readFacts(db).attempts].filter(row => row.name === target.name).sort((a, b) => a.id - b.id);
  expect(rows.map(row => row.outcome)).toEqual(['failed', 'failed', 'failed', 'failed', 'accepted']);
  expect(new Set(rows.map(row => row.session)).size).toBe(3);
  expect(readDiagnostics(db).limits.filter(row => row.name === target.name).map(({ kind, reason }) => ({ kind, reason })))
    .toEqual([{ kind: 'repair', reason: 'round limit' }, { kind: 'repair', reason: 'round limit' }]);
});

it('resets Stage 3 maxAuditRounds per session while enforcing it within each session', async () => {
  const { s, change, db, plan, signal } = await planned();
  s.spec.verification.maxAuditRounds = 1;
  let audits = 0;
  const verify: Verify = async subject => [{ name: subject.scope, passed: true, diagnostics: '', durationMs: 1 }];
  const custom: Dispatch = async (a, env) => {
    if (a.role === 'auditor') {
      if (audits++ === 0) return result.parse({
        status: 'failed', summary: 'audit-fail', checkedFiles: a.scope,
        findings: [gap('audit-issue', 'a')],
      });
      return verdict(a);
    }
    await writeFile(join(env.cwd, 'a'), `v${audits}`);
    return result.parse({ status: 'pass', summary: 'done', outputFiles: ['a'] });
  };
  const unitWork = {
    ...change, stage: 3, name: 'integrate:api', stream: 'private:unit:api', policy: 'unit' as const,
    role: 'implementer' as const, job: 'integrate' as const, scope: ['a'], authoredPaths: ['a'],
    unit: plan.units[0], findings: undefined, selection: { obligations: [] }, effects: { disposition: 'retain' as const },
  };
  const budget = { maxAttempts: 5, maxAudits: s.spec.verification.maxAuditRounds };
  await expect(decide({ ...s, verify, dispatch: checked(custom) }, unitWork, budget, signal))
    .rejects.toThrow(/exhausted \(audit limit\)/);
  expect(audits).toBe(1);
  await expect(decide({ ...s, verify, writer: claim(db, s.spec), dispatch: checked(custom) }, unitWork, budget, signal))
    .resolves.toBeDefined();
  expect(audits).toBe(2);
  expect(readDiagnostics(db).limits
    .filter(row => row.name === 'integrate:api').map(({ kind, reason }) => ({ kind, reason })))
    .toEqual([{ kind: 'repair', reason: 'audit limit' }]);
});

it('defers non-repairing task audits until unit verification runs runtime gates', () => {
  expect(requirements('task', false)).toEqual({ scope: 'task', audit: false, settle: false });
  expect(requirements('task', true)).toEqual({ scope: 'task', audit: true, settle: false });
  expect(requirements('unit', false)).toEqual({ scope: 'unit', audit: true, settle: false });
});

it('records a limit row when plan exhausts its session budget and resets on resume', async () => {
  const { s, db, signal } = await fixture();
  s.spec.verification.maxUnitRetries = 1;
  const validPlan = {
    architecture: 'public API',
    obligations: [{ id: 'behavior', description: 'same' }],
    finalization: { tests: ['api.test.js'], documentation: ['README.md'] },
    units: [{ id: 'api', root: '.', publicBoundary: true, contract: 'stable',
      tasks: [{ id: 'port-api', description: 'port', sources: ['old.ts'], paths: ['api.js'], obligations: ['behavior'] }] }],
  };
  const services = { ...s, source: { ...s.source, files: ['old.ts'] } };
  let calls = 0;
  const custom: Dispatch = async () => {
    if (calls++ < 2) return result.parse({ status: 'failed', summary: `plan-fail-${calls}` });
    return result.parse({ status: 'pass', summary: 'valid plan', plan: validPlan });
  };
  await expect(planStage({ ...services, dispatch: checked(custom) }, signal))
    .rejects.toThrow(/No valid plan: plan-fail-2/);
  expect(calls).toBe(2);
  expect(readDiagnostics(db).limits.filter(row => row.name === 'plan')).toEqual([
    { session: s.writer.session, kind: 'repair', name: 'plan', reason: 'round limit', remaining: '[]' },
  ]);

  await expect(planStage({ ...services, writer: claim(db, s.spec), dispatch: checked(custom) }, signal))
    .resolves.toBeUndefined();
  expect(calls).toBe(3);
});

it('detects stalls via stallAfter even when initial findings are omitted, skipping 0-blocker attempts', async () => {
  const { s, change, db } = await fixture();
  const task = { ...change, name: 'verified', policy: 'verified' as const, findings: undefined };
  const recordFail = (findings: ReturnType<typeof gap>[] = []) => {
    const job = begin(s.writer, task);
    fail(s.writer, job, 'failed', findings);
  };
  recordFail();
  recordFail();
  recordFail();
  expect(limitReason(db, 'verified', s.writer.generation, s.writer.session, { maxAttempts: 10, stallAfter: 3 })).toBeUndefined();
  recordFail([gap('b1', 'a')]);
  expect(limitReason(db, 'verified', s.writer.generation, s.writer.session, { maxAttempts: 10, stallAfter: 3 })).toBeUndefined();
  recordFail([gap('b2', 'a')]);
  recordFail([gap('b3', 'a')]);
  recordFail([gap('b4', 'a')]);
  expect(limitReason(db, 'verified', s.writer.generation, s.writer.session, { maxAttempts: 10, stallAfter: 3 }))
    .toBe('no improvement in blockers');
});

it('formats only changed, non-protected files before verification', async () => {
  const { s, change, plan, signal } = await planned();
  const formatted: string[][] = [];
  const events: string[] = [];
  const format = async (cwd: string, paths: readonly string[]) => {
    events.push('format');
    formatted.push([...paths].sort());
    for (const file of paths) await writeFile(join(cwd, file), 'formatted');
  };
  const custom: Dispatch = async (a, env) => {
    if (a.role === 'auditor') return verdict(a);
    const file = a.job === 'task' ? 'crates/api/task.js' : a.scope[0];
    await mkdir(join(env.cwd, file, '..'), { recursive: true });
    await writeFile(join(env.cwd, file), 'raw');
    return result.parse({ status: 'pass', summary: 'done', outputFiles: [file] });
  };
  const verify: Verify = async subject => {
    events.push('verify');
    return [{ name: subject.scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  const services = { ...s, format, verify, dispatch: checked(custom) };

  const taskTip = await decide(services, {
    ...change, stage: 3, name: 'task:skip', stream: 'leaf:skip', policy: 'task',
    role: 'implementer', job: 'task', scope: ['crates/api'], authoredPaths: ['crates/api'],
    author: async cwd => {
      await mkdir(join(cwd, 'crates/api'), { recursive: true });
      await writeFile(join(cwd, 'crates/api/protected.js'), 'unformatted-protected');
    },
    findings: undefined, selection: { obligations: [] }, effects: { disposition: 'retain' },
  }, { maxAttempts: 1 }, signal);
  expect(formatted).toEqual([]);

  events.length = 0;
  const unitTip = await decide(services, {
    ...change, stage: 3, name: 'integrate:api', base: change.base, stream: 'private:unit:api', policy: 'unit',
    role: 'implementer', job: 'integrate', unit: plan.units[0], scope: ['crates/api'],
    authoredPaths: ['crates/api/entry.js'], protectedPaths: ['crates/api/protected.js'],
    findings: undefined, deltas: [{ from: change.base, to: taskTip }], dependencies: ['leaf:skip'],
    author: async cwd => {
      await mkdir(join(cwd, 'crates/api'), { recursive: true });
      await writeFile(join(cwd, 'crates/api/entry.js'), 'raw');
    },
    selection: { obligations: [] }, effects: { disposition: 'retain' },
  }, { maxAttempts: 1 }, signal);
  expect(events.slice(0, 2)).toEqual(['format', 'verify']);
  expect(formatted).toEqual([['crates/api/entry.js', 'crates/api/task.js']]);
  await s.git.checkout(unitTip, async cwd => {
    expect(await readFile(join(cwd, 'crates/api/task.js'), 'utf8')).toBe('formatted');
    expect(await readFile(join(cwd, 'crates/api/protected.js'), 'utf8')).toBe('unformatted-protected');
  });

  formatted.length = 0;
  const repairProd: Dispatch = async (a, env) => {
    if (a.role === 'auditor') return verdict(a);
    await writeFile(join(env.cwd, 'prod.js'), 'repaired');
    return result.parse({ status: 'pass', summary: 'done', outputFiles: ['prod.js'] });
  };
  await decide({ ...s, format, verify, dispatch: checked(repairProd) }, {
    ...change, stage: 5, name: 'final:repair-prod', stream: 'private:repair', policy: 'parity',
    role: 'finalizer', job: 'test', scope: ['.'], authoredPaths: ['tests/e2e.js'],
    protectedPaths: ['tests/e2e.js'], findings: [gap('prod-bug', 'prod.js')],
    selection: { obligations: [] }, effects: { disposition: 'retain' },
  }, { maxAttempts: 1 }, signal);
  expect(formatted).toEqual([['prod.js']]);
});

it('balances overflow when capping parallel repair packages via verification.maxParallelRepairs', async () => {
  const { s, change, plan, signal } = await planned();
  expect(s.spec.verification.maxParallelRepairs).toBe(3);
  const seenScopes: (readonly string[])[] = [];
  const edit: Dispatch = async (a, env, accounting) => {
    if (a.role === 'resolver') {
      seenScopes.push(a.scope);
      for (const file of a.scope) {
        await mkdir(join(env.cwd, file, '..'), { recursive: true });
        await writeFile(join(env.cwd, file), 'fixed');
      }
      return result.parse({ status: 'pass', summary: 'fixed', outputFiles: a.scope });
    }
    return dispatch(a, env, accounting);
  };
  s.spec.verification.maxParallelRepairs = 2;
  await decide({ ...s, dispatch: checked(edit) }, {
    ...change, stage: 3, stream: 'private:unit:api', policy: 'unit', unit: plan.units[0], scope: ['src'],
    findings: [gap('f1', 'src/a'), gap('f2', 'src/b'), gap('f3', 'src/c'), gap('f4', 'src/d'), gap('f5', 'src/e')],
    effects: { disposition: 'retain' },
  }, { maxAttempts: 1 }, signal);
  expect(seenScopes).toHaveLength(2);
  expect(seenScopes.map(scope => scope.length).sort((a, b) => a - b)).toEqual([2, 3]);
  expect(seenScopes.flat().sort()).toEqual(['src/a', 'src/b', 'src/c', 'src/d', 'src/e']);
});

it('partitions repairs by auditor-assigned repairGroup even when parallelRepairs is false', async () => {
  const { s, change, plan, signal } = await planned();
  let audited = false;
  const resolverPackages: { scope: readonly string[]; ids: string[]; groups: (string | undefined)[] }[] = [];
  const custom: Dispatch = async (a, env, accounting) => {
    if (a.role === 'auditor' && !audited) {
      audited = true;
      return result.parse({
        status: 'failed', summary: 'grouped findings', checkedFiles: a.scope,
        findings: [
          { ...gap('auth-1', 'a'), repairGroup: 'auth' },
          { ...gap('auth-2', 'b'), repairGroup: 'auth' },
          { ...gap('defaults-1', 'c'), repairGroup: 'defaults' },
        ],
      });
    }
    if (a.role === 'resolver') {
      resolverPackages.push({
        scope: a.scope,
        ids: a.findings.map(f => f.rawId ?? f.id).sort(),
        groups: a.findings.map(f => f.repairGroup),
      });
      for (const file of a.scope) await writeFile(join(env.cwd, file), `fixed-${file}`);
      return result.parse({ status: 'pass', summary: 'fixed group', outputFiles: a.scope });
    }
    return dispatch(a, env, accounting);
  };
  await decide({ ...s, dispatch: checked(custom) }, {
    ...change, stage: 3, name: 'integrate:grouped', stream: 'private:unit:grouped', policy: 'unit',
    role: 'implementer', job: 'integrate', unit: plan.units[0], scope: ['a', 'b', 'c'],
    findings: undefined, effects: { disposition: 'retain' }, parallelRepairs: false,
  }, { maxAttempts: 2 }, signal);
  expect(resolverPackages.sort((x, y) => x.ids[0].localeCompare(y.ids[0]))).toEqual([
    { scope: ['a', 'b'], ids: ['auth-1', 'auth-2'], groups: ['auth', 'auth'] },
    { scope: ['c'], ids: ['defaults-1'], groups: ['defaults'] },
  ]);
});

it('preserves completed sibling edits when another parallel repair package fails first', async () => {
  const { s, change, signal } = await fixture();
  const calls: string[] = [];
  let failOnce = true;
  const siblingFailed = Promise.withResolvers<void>();
  const edit: Dispatch = async (a, env, accounting) => {
    if (a.role === 'resolver') {
      const file = a.scope[0];
      calls.push(file);
      if (file === 'b' && failOnce) {
        failOnce = false;
        siblingFailed.resolve();
        return result.parse({ status: 'failed', summary: 'blocked on b' });
      }
      if (file === 'a') await siblingFailed.promise;
      await writeFile(join(env.cwd, file), `fixed-${file}`);
      return result.parse({ status: 'pass', summary: `fixed ${file}`, outputFiles: [file] });
    }
    return dispatch(a, env, accounting);
  };
  const accepted = await decide({ ...s, dispatch: checked(edit) }, {
    ...change, findings: [gap('a', 'a'), gap('b', 'b')],
  }, { maxAttempts: 2 }, signal);
  expect(calls.sort()).toEqual(['a', 'b', 'b']);
  await s.git.checkout(accepted, async cwd => {
    expect(await readFile(join(cwd, 'a'), 'utf8')).toBe('fixed-a');
    expect(await readFile(join(cwd, 'b'), 'utf8')).toBe('fixed-b');
  });
});

it('labels rejection feedback per package when multiple parallel packages fail', async () => {
  const { s, change, signal } = await fixture();
  const seenFeedback: Record<string, string | undefined> = {};
  let attempt = 0;
  const edit: Dispatch = async (a, env, accounting) => {
    if (a.role === 'resolver') {
      const file = a.scope[0];
      if (attempt < 2) {
        attempt++;
        return result.parse({ status: 'failed', summary: `fail-${file}` });
      }
      seenFeedback[file] = a.previous?.error;
      await writeFile(join(env.cwd, file), `fixed-${file}`);
      return result.parse({ status: 'pass', summary: `fixed ${file}`, outputFiles: [file] });
    }
    return dispatch(a, env, accounting);
  };
  await decide({ ...s, dispatch: checked(edit) }, {
    ...change, findings: [gap('a', 'a'), gap('b', 'b')],
  }, { maxAttempts: 2 }, signal);
  expect(seenFeedback.a).toContain('[a]');
  expect(seenFeedback.a).toContain('fail-a');
  expect(seenFeedback.a).toContain('[b]');
  expect(seenFeedback.a).toContain('fail-b');
  expect(seenFeedback.b).toContain('[a]');
  expect(seenFeedback.b).toContain('[b]');
});

it('defers stage-inapplicable minor/info audit findings without dropping real minor defects or allowing blocking deferrals', async () => {
  const { s, change, db, plan, signal } = await planned();
  let audited = false;
  const resolverIds: string[] = [];
  const custom: Dispatch = async (a, env, accounting) => {
    if (a.role === 'auditor' && !audited) {
      audited = true;
      return result.parse({
        status: 'failed', summary: 'mixed findings', checkedFiles: a.scope,
        findings: [
          gap('auth-bug', 'a'),
          { id: 'hdfs-floor', message: 'minor parity defect', paths: ['a'], obligations: [], severity: 'minor' },
          { id: 'unused-deps', message: 'wait for all crates', paths: ['a'], obligations: [], severity: 'minor', deferredToStage: 5 },
          { id: 'perf-bench', message: 'needs binary', paths: ['a'], obligations: [], severity: 'info', deferredToStage: 5 },
        ],
      });
    }
    if (a.role === 'resolver') {
      resolverIds.push(...a.findings.map(f => f.rawId ?? f.id));
      await writeFile(join(env.cwd, a.scope[0]), 'repaired');
      return result.parse({ status: 'pass', summary: 'repaired', outputFiles: [a.scope[0]] });
    }
    if (a.role === 'auditor' && a.job === 'confirmation') {
      const answer = verdict(a);
      return result.parse({
        ...answer,
        findings: [{ id: 'perf-bench', message: 'needs binary', paths: ['a'], obligations: [], severity: 'info', deferredToStage: 5 }],
      });
    }
    return dispatch(a, env, accounting);
  };
  const confirmed = await decide({ ...s, dispatch: checked(custom) }, {
    ...change, stage: 3, name: 'integrate:api', stream: 'private:unit:api', policy: 'unit',
    role: 'implementer', job: 'integrate', unit: plan.units[0], scope: ['a'],
    findings: undefined, effects: { disposition: 'retain' },
  }, { maxAttempts: 2 }, signal);
  expect(resolverIds.sort()).toEqual(['auth-bug', 'hdfs-floor']);
  const auditVerification = readFacts(db).verifications.find(v => v.kind === 'audit' && v.attempt === confirmed.attempt);
  expect(auditVerification).toBeDefined();
  expect(() => assertRepairs(db, confirmed.attempt, auditVerification!.id, 3)).not.toThrow();
  expect(() => assertRepairs(db, confirmed.attempt, auditVerification!.id, 5)).toThrow(/confirmation/);

  await expect(decide({
    ...s,
    dispatch: checked(async (a, env, accounting) => {
      if (a.role === 'auditor') {
        return result.parse({
          status: 'pass', summary: 'invalid deferral', checkedFiles: a.scope,
          findings: [{ id: 'major-deferred', message: 'cannot defer', paths: ['a'], obligations: [], severity: 'major', deferredToStage: 5 }],
        });
      }
      return dispatch(a, env, accounting);
    }),
  }, {
    ...change, stage: 3, name: 'integrate:bad-defer', stream: 'private:unit:bad', policy: 'unit',
    role: 'implementer', job: 'integrate', unit: plan.units[0], scope: ['a'],
    findings: undefined, effects: { disposition: 'retain' },
  }, { maxAttempts: 1 }, signal)).rejects.toThrow(/Only minor or info findings/);

  await expect(decide({
    ...s,
    dispatch: checked(async (a, env, accounting) => {
      if (a.role === 'auditor') {
        return result.parse({
          status: 'pass', summary: 'still deferred at stage 5', checkedFiles: a.scope,
          findings: [{ id: 'perf-bench', message: 'needs binary', paths: ['a'], obligations: [], severity: 'info', deferredToStage: 5 }],
        });
      }
      return dispatch(a, env, accounting);
    }),
  }, {
    ...change, stage: 5, name: 'parity:stage5-deferred', stream: 'head', policy: 'parity',
    unit: plan.units[0], scope: ['a'], findings: [gap('a', 'a')], effects: { disposition: 'publish' },
  }, { maxAttempts: 1 }, signal)).rejects.toThrow(/exhausted/);
});

it('records and accepts resolver spillover edits outside assigned scope without hard failure', async () => {
  const { s, change, signal, db } = await fixture();
  change.findings = [gap('fix-a', 'a')];
  const spilloverDispatch: Dispatch = async (a, env, accounting) => {
    if (a.role === 'resolver') {
      await writeFile(join(env.cwd, 'a'), 'fixed');
      await writeFile(join(env.cwd, 'shared.config'), 'adjusted');
      return result.parse({ status: 'pass', summary: 'fixed with spillover', outputFiles: ['a', 'shared.config'] });
    }
    return dispatch(a, env, accounting);
  };
  const decision = await decide({ ...s, dispatch: checked(spilloverDispatch) }, change, { maxAttempts: 1 }, signal);
  expect(await s.git.changed(change.base, decision)).toEqual(['a', 'shared.config']);
  expect(readSpillovers(db, decision.attempt)).toEqual({
    spillovers: [{ role: 'resolver', assigned: ['a'], paths: ['shared.config'] }],
    affectedUnits: [],
  });
  expect(readAttemptDetails(db, [decision.attempt]).gates.some(gate => gate.name === 'scope-spillover')).toBe(false);
});

it('ignores unpublished sibling units on spillover and re-verifies only published units', async () => {
  const { s, change, signal, db, plan } = await planned();
  const unitA = { ...plan.units[0], id: 'unit-a', root: 'pkg-a', tasks: [{ ...plan.units[0].tasks[0], id: 'task-a', paths: ['pkg-a/mod'] }] };
  const unitB = { ...plan.units[0], id: 'unit-b', root: 'pkg-b', dependsOn: [], tasks: [{ ...plan.units[0].tasks[0], id: 'task-b', paths: ['pkg-b/mod'] }] };
  const multiPlan = { ...plan, units: [unitA, unitB] };
  const verifiedUnits: string[] = [];
  const verify: Verify = async subject => {
    if (subject.unit) verifiedUnits.push(subject.unit.id);
    return [{ name: subject.scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  const spilloverDispatch: Dispatch = async (a, env, accounting) => {
    if (a.role === 'resolver') {
      await mkdir(join(env.cwd, 'pkg-a'), { recursive: true });
      await mkdir(join(env.cwd, 'pkg-b'), { recursive: true });
      await writeFile(join(env.cwd, 'pkg-a/mod'), 'fixed');
      await writeFile(join(env.cwd, 'pkg-b/helper'), 'updated');
      return result.parse({ status: 'pass', summary: 'fixed with cross-unit spillover', outputFiles: ['pkg-a/mod', 'pkg-b/helper'] });
    }
    return dispatch(a, env, accounting);
  };
  const unitChange = {
    ...change, stage: 3, name: 'integrate:unit-a', stream: 'private:unit:unit-a', policy: 'unit' as const,
    design: multiPlan, unit: unitA, scope: ['pkg-a'], findings: [gap('bug-a', 'pkg-a/mod')],
    effects: { disposition: 'retain' as const },
  };
  const decision = await decide({ ...s, verify, dispatch: checked(spilloverDispatch) }, unitChange, { maxAttempts: 1 }, signal);
  expect(verifiedUnits).toEqual(['unit-a']);
  expect(readSpillovers(db, decision.attempt)).toEqual({
    spillovers: [{ role: 'resolver', assigned: ['pkg-a/mod'], paths: ['pkg-b/helper'] }],
    affectedUnits: [],
  });
});

it('preserves spillover records across crash-resume and formats spillover files', async () => {
  const { s, change, signal, db } = await fixture();
  change.findings = [gap('fix-a', 'a')];
  const formatted: string[] = [];
  const format = async (_cwd: string, paths: readonly string[]) => { formatted.push(...paths); };
  const spilloverDispatch: Dispatch = async (a, env, accounting) => {
    if (a.role === 'resolver') {
      await writeFile(join(env.cwd, 'a'), 'fixed');
      await writeFile(join(env.cwd, 'shared.js'), 'const x = 1;');
      return result.parse({ status: 'pass', summary: 'fixed with spillover', outputFiles: ['a', 'shared.js'] });
    }
    return dispatch(a, env, accounting);
  };
  await expect(decide({
    ...s, format, dispatch: checked(spilloverDispatch),
    verify: async () => { throw new Error('crash during verify'); },
  }, change, { maxAttempts: 2 }, signal)).rejects.toThrow(/crash during verify/);
  const resumed = await decide({
    ...s, writer: claim(db, s.spec), format, dispatch: checked(spilloverDispatch),
  }, change, { maxAttempts: 2 }, signal);
  expect(formatted).toContain('shared.js');
  expect(readSpillovers(db, resumed.attempt).spillovers).toEqual([
    { role: 'resolver', assigned: ['a'], paths: ['shared.js'] },
  ]);
});

it('rejects parallel resolver spillovers conflicting on the same file without uncaught PreimageConflictError', async () => {
  const { s, change, signal } = await fixture();
  change.findings = [gap('fix-a', 'a'), gap('fix-b', 'b')];
  const conflicting: Dispatch = async (a, env, accounting) => {
    if (a.role === 'resolver') {
      const target = a.scope[0];
      await writeFile(join(env.cwd, target), `fixed-${target}`);
      await writeFile(join(env.cwd, 'shared.txt'), `from-${target}`);
      return result.parse({ status: 'pass', summary: 'fixed', outputFiles: [target, 'shared.txt'] });
    }
    return dispatch(a, env, accounting);
  };
  await expect(decide({ ...s, dispatch: checked(conflicting) }, change, { maxAttempts: 1 }, signal))
    .rejects.toThrow(/Parallel repair conflict in shared\.txt/);
});

it('does not falsely flag authoredPaths edits after change.deltas as implementer spillovers', async () => {
  const { s, change, signal, db, plan } = await planned();
  const baseEdit: Dispatch = async (_a, env) => {
    await writeFile(join(env.cwd, 'dep.js'), 'dep');
    return result.parse({ status: 'pass', summary: 'dep', outputFiles: ['dep.js'] });
  };
  const dep = await decide({ ...s, dispatch: checked(baseEdit) }, {
    ...change, stage: 3, name: 'task:dep', stream: 'private:dep', policy: 'task', scope: ['dep.js'],
    unit: plan.units[0], role: 'implementer', job: 'task', findings: undefined, effects: { disposition: 'retain' },
  }, { maxAttempts: 1 }, signal);
  const integrateEdit: Dispatch = async (a, env, accounting) => {
    if (a.role === 'implementer') {
      await writeFile(join(env.cwd, 'entry.js'), 'export * from "./dep.js";');
      return result.parse({ status: 'pass', summary: 'entry', outputFiles: ['entry.js'] });
    }
    return dispatch(a, env, accounting);
  };
  const integrated = await decide({ ...s, dispatch: checked(integrateEdit) }, {
    ...change, stage: 3, name: 'integrate:with-delta', stream: 'private:unit:delta', policy: 'unit',
    unit: plan.units[0], scope: ['.'], authoredPaths: ['entry.js'], deltas: [{ from: change.base, to: dep }],
    role: 'implementer', job: 'integrate', findings: undefined, effects: { disposition: 'retain' },
  }, { maxAttempts: 1 }, signal);
  expect(readSpillovers(db, integrated.attempt)).toEqual({ spillovers: [], affectedUnits: [] });
});

it('keeps protected paths, temporary wiring and finalizer exact files hard-blocked', async () => {
  const { s, change, signal } = await fixture();
  const protectedCase = {
    ...change, name: 'task:protected-block', protectedPaths: ['protected.txt'], findings: [gap('fix-a', 'a')],
  };
  const editProtected: Dispatch = async (a, env, accounting) => {
    if (a.role === 'resolver') {
      await writeFile(join(env.cwd, 'a'), 'fixed');
      await writeFile(join(env.cwd, 'protected.txt'), 'tampered');
      return result.parse({ status: 'pass', summary: 'touched protected', outputFiles: ['a', 'protected.txt'] });
    }
    return dispatch(a, env, accounting);
  };
  await expect(decide({ ...s, dispatch: checked(editProtected) }, protectedCase, { maxAttempts: 1 }, signal))
    .rejects.toThrow(/Edit to protected path/);

  const wiringCase = {
    ...change, name: 'task:wiring-block', wiring: { 'stub.js': 'export {};' }, findings: [gap('fix-a', 'a')],
  };
  const editWiring: Dispatch = async (a, env, accounting) => {
    if (a.role === 'resolver') {
      await mkdir(join(env.cwd, '.aamf-wiring'), { recursive: true });
      await writeFile(join(env.cwd, 'a'), 'fixed');
      await writeFile(join(env.cwd, '.aamf-wiring/scratch.js'), 'hack');
      return result.parse({ status: 'pass', summary: 'touched wiring', outputFiles: ['a', '.aamf-wiring/scratch.js'] });
    }
    return dispatch(a, env, accounting);
  };
  await expect(decide({ ...s, dispatch: checked(editWiring) }, wiringCase, { maxAttempts: 1 }, signal))
    .rejects.toThrow(/Edit to temporary wiring/);

  const finalizerCase = {
    ...change, stage: 5, name: 'final:doc-writer', stream: 'private:final', policy: 'parity' as const,
    role: 'finalizer' as const, job: 'docs' as const, scope: ['README.md'], authoredPaths: ['README.md'],
    findings: undefined, effects: { disposition: 'retain' as const },
  };
  const editOutsideFinalizer: Dispatch = async (a, env) => {
    await writeFile(join(env.cwd, 'README.md'), 'docs');
    await writeFile(join(env.cwd, 'other.md'), 'nope');
    return result.parse({ status: 'pass', summary: 'bad docs', outputFiles: ['README.md'] });
  };
  await expect(decide({ ...s, dispatch: checked(editOutsideFinalizer) }, finalizerCase, { maxAttempts: 1 }, signal))
    .rejects.toThrow(/outside scope|Finalization edit outside/);
});
