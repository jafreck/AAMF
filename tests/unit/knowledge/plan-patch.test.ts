import { expect, it } from 'vitest';
import { proposal } from '../../../src/contracts.ts';
import { mergePlanPatch, retiredSourceObligationId, seamId, symbolId, validate, type Evidence, type IndexedSymbol } from '../../../src/knowledge/plan.ts';
import { config, plan, source } from '../../shared/knowledge.ts';

function sym(file: string, name: string, startLine: number, endLine: number): IndexedSymbol {
  return { id: symbolId(file, { kind: 'function', name, signature: null, startLine }), name, kind: 'function', signature: null, startLine, endLine };
}

function evidence(a: number, b: number): Evidence {
  return {
    lines: new Map([['lib/a.ts', a], ['b.ts', b]]),
    declarations: new Map([
      ['lib/a.ts', [sym('lib/a.ts', 'f1', 1, 2), sym('lib/a.ts', 'f2', 3, 4), sym('lib/a.ts', 'f3', 5, Math.max(5, a))]],
      ['b.ts', [sym('b.ts', 'bar', 1, Math.max(1, b))]],
    ]),
    edges: [{ kind: 'call', from: 'lib/a.ts', to: 'b.ts', name: 'bar', line: 2 }],
  };
}

it('merges localized plan patches without disturbing unrelated units', () => {
  const spec = config();
  const base = validate(spec, source, plan(), evidence(4, 1));
  const patched = mergePlanPatch(base, {
    units: [{
      ...base.units[0],
      contract: 'updated contract',
    }],
    obligations: [{ id: 'extra', description: 'extra invariant' }],
  });
  expect(patched.units[0].contract).toBe('updated contract');
  expect(patched.obligations.map(o => o.id)).toContain('extra');
  expect(() => mergePlanPatch(base, { units: base.units, removeUnits: ['missing'] })).toThrow(/unknown unit/i);

  const splitBase = proposal.parse({
    ...base,
    obligations: [...base.obligations, { id: 'contract-old', description: 'old contract' }],
    fileMappings: { 'a.c': 'old/a.go', 'b.c': 'b/b.go' },
    seamBreaks: [{ from: 'old', to: 'b', obligation: 'contract-old', seams: ['s1'] }],
    units: [
      { ...base.units[0], id: 'old', root: 'old', tasks: [{ ...base.units[0].tasks[0], id: 't-old', sources: ['a.c'], paths: ['old/a.go'], obligations: ['contract-old'] }] },
      { ...base.units[0], id: 'b', root: 'b', tasks: [{ ...base.units[0].tasks[0], id: 't-b', sources: ['b.c'], paths: ['b/b.go'], obligations: ['compute'] }] },
    ],
  });
  const splitPatched = mergePlanPatch(splitBase, {
    removeUnits: ['old'],
    units: [
      { ...splitBase.units[0], id: 'new-1', root: 'new-1', tasks: [{ ...splitBase.units[0].tasks[0], id: 't-new-1', sources: ['a.c'], paths: ['new-1/a.go'], obligations: ['compute'] }] },
    ],
  });
  expect(splitPatched.seamBreaks).toBeUndefined();
  expect(splitPatched.obligations.map(o => o.id)).not.toContain('contract-old');
  expect(splitPatched.fileMappings).toEqual({ 'b.c': 'b/b.go' });
});

it('refreshes runtime-managed contract and compatibility obligations when a patched unit changes', () => {
  const spec = config();
  spec.target.commands.unitBoundaryCheck = 'verify-api';
  const input = plan();
  const consumer = input.units[0];
  const apiTask = consumer.tasks.pop()!;
  apiTask.paths = ['api/b.go'];
  consumer.tasks[0].obligations = [];
  input.units.push({
    id: 'api', root: 'api', contract: 'old api contract', dependsOn: [], publicBoundary: true,
    tasks: [apiTask],
  });
  const facts = evidence(4, 1);
  const base = validate(spec, source, input, facts);
  expect(base.obligations.find(o => o.id === 'contract-api')?.description).toBe('old api contract');

  const updatedBoundary = structuredClone(base.units[1]);
  updatedBoundary.contract = 'new api contract';
  updatedBoundary.tasks[0].obligations = ['compute'];
  const mergedBoundary = mergePlanPatch(base, { units: [updatedBoundary] });
  expect(mergedBoundary.obligations.some(o => o.id === 'contract-api')).toBe(false);
  const revalidatedBoundary = validate(spec, source, mergedBoundary, facts);
  expect(revalidatedBoundary.obligations.find(o => o.id === 'contract-api')?.description).toBe('new api contract');
  expect(revalidatedBoundary.units.find(u => u.id === 'api')?.tasks[0].obligations).toContain('contract-api');

  const keptTaskRef = structuredClone(base.units[1]);
  keptTaskRef.contract = 'third api contract';
  const mergedKeptRef = mergePlanPatch(base, { units: [keptTaskRef] });
  expect(mergedKeptRef.units.find(u => u.id === 'api')?.tasks[0].obligations).not.toContain('contract-api');
  const revalidatedKeptRef = validate(spec, source, mergedKeptRef, facts);
  expect(revalidatedKeptRef.obligations.find(o => o.id === 'contract-api')?.description).toBe('third api contract');
  expect(revalidatedKeptRef.units.find(u => u.id === 'api')?.tasks[0].obligations).toContain('contract-api');

  const providerInput = structuredClone(input);
  providerInput.units[1].publicBoundary = false;
  const providerBase = validate(spec, source, providerInput, facts);
  expect(providerBase.obligations.find(o => o.id === 'contract-api')?.description).toBe('old api contract');
  const updatedProvider = structuredClone(providerBase.units[1]);
  updatedProvider.contract = 'updated provider contract';
  updatedProvider.tasks[0].obligations = ['compute'];
  const revalidatedProvider = validate(spec, source, mergePlanPatch(providerBase, { units: [updatedProvider] }), facts);
  expect(revalidatedProvider.obligations.find(o => o.id === 'contract-api')?.description).toBe('updated provider contract');
  expect(revalidatedProvider.units.find(u => u.id === 'api')?.tasks[0].obligations).toContain('contract-api');

  const strictSpec = config();
  strictSpec.target.commands.unitBoundaryCheck = 'verify-api';
  strictSpec.policy.apiCompatibility = 'strict';
  const strictBase = validate(strictSpec, source, input, facts);
  expect(strictBase.obligations.find(o => o.id === 'compatibility-api')?.description).toBe('Preserve API exactly: old api contract');
  const updatedStrict = structuredClone(strictBase.units[1]);
  updatedStrict.contract = 'new strict contract';
  updatedStrict.tasks[0].obligations = ['compute'];
  const revalidatedStrict = validate(strictSpec, source, mergePlanPatch(strictBase, { units: [updatedStrict] }), facts);
  expect(revalidatedStrict.obligations.find(o => o.id === 'contract-api')?.description).toBe('new strict contract');
  expect(revalidatedStrict.obligations.find(o => o.id === 'compatibility-api')?.description).toBe('Preserve API exactly: new strict contract');
  expect(revalidatedStrict.units.find(u => u.id === 'api')?.tasks[0].obligations).toContain('contract-api');
  expect(revalidatedStrict.units.find(u => u.id === 'api')?.tasks[0].obligations).toContain('compatibility-api');

  const singleBoundaryInput = plan();
  singleBoundaryInput.units[0].publicBoundary = true;
  const singleBoundaryBase = validate(spec, source, singleBoundaryInput, facts);
  expect(singleBoundaryBase.obligations.some(o => o.id === 'contract-pkg')).toBe(true);
  const demoted = structuredClone(singleBoundaryBase.units[0]);
  demoted.publicBoundary = false;
  demoted.tasks[0].obligations = ['compute'];
  const mergedDemoted = mergePlanPatch(singleBoundaryBase, { units: [demoted] });
  expect(mergedDemoted.obligations.some(o => o.id === 'contract-pkg')).toBe(false);
  expect(() => validate(spec, source, mergedDemoted, facts)).not.toThrow();

  const replacedViaRemove = structuredClone(base.units[1]);
  replacedViaRemove.contract = 're-added api contract';
  replacedViaRemove.tasks[0].obligations = ['compute'];
  const mergedReplace = mergePlanPatch(base, { removeUnits: ['api'], units: [replacedViaRemove] });
  const revalidatedReplace = validate(spec, source, mergedReplace, facts);
  expect(revalidatedReplace.obligations.find(o => o.id === 'contract-api')?.description).toBe('re-added api contract');

  const conflicting = mergePlanPatch(base, {
    units: [updatedBoundary],
    obligations: [{ id: 'contract-api', description: 'unrelated conflicting description' }],
  });
  expect(() => validate(spec, source, conflicting, facts)).toThrow('Conflicting review obligation: contract-api');
});

it('validates retiredSources, tracks obligations for referenced and unreferenced files, and supports patching', () => {
  const spec = config();
  const unsafe = 'unsafe.java';
  const reflect = 'reflect.java';
  const extendedSource = { ...source, files: [...source.files, unsafe, reflect] };
  const facts: Evidence = {
    lines: new Map([['lib/a.ts', 2], ['b.ts', 2], [unsafe, 5], [reflect, 5]]),
    declarations: new Map([
      ['lib/a.ts', [sym('lib/a.ts', 'f1', 1, 2)]],
      ['b.ts', [sym('b.ts', 'bar', 1, 2)]],
      [unsafe, [sym(unsafe, 'allocate', 1, 5)]],
      [reflect, [sym(reflect, 'findClass', 1, 5)]],
    ]),
    edges: [
      { kind: 'call', from: 'lib/a.ts', to: unsafe, name: 'allocate', line: 1 },
      { kind: 'call', from: unsafe, to: null, name: 'sun.misc.Unsafe', line: 3 },
      { kind: 'call', from: reflect, to: 'b.ts', name: 'bar', line: 2 },
    ],
  };

  expect(proposal.safeParse({ ...plan(), retiredSources: [{ path: unsafe, reason: '   ' }] }).success).toBe(false);

  const makeRetiredPlan = () => ({
    ...plan(),
    retiredSources: [
      { path: unsafe, reason: 'JVM Unsafe helper; target uses safe native memory.' },
      { path: reflect, reason: 'Java reflection helper not used in target runtime.' },
    ],
  });
  const validated = validate(spec, extendedSource, makeRetiredPlan(), facts);
  const unsafeId = retiredSourceObligationId(unsafe);
  const reflectId = retiredSourceObligationId(reflect);
  expect(validated.retiredSources).toHaveLength(2);
  expect(validated.obligations.find(o => o.id === unsafeId)?.description).toContain(unsafe);
  expect(validated.obligations.find(o => o.id === reflectId)?.description).toContain(reflect);
  expect(validated.units[0].tasks.find(task => task.id === 'a')?.obligations).toContain(unsafeId);
  expect(validated.units[0].tasks.find(task => task.id === 'b')?.obligations).not.toContain(unsafeId);
  expect(validated.units[0].tasks.some(task => task.obligations.includes(reflectId))).toBe(false);
  expect(validated.units[0].tasks.some(task => task.obligations.includes('seams-pkg'))).toBe(false);
  expect(validate(spec, extendedSource, validated, facts)).toEqual(validated);

  const withoutEvidence = validate(spec, extendedSource, makeRetiredPlan());
  expect(withoutEvidence.obligations.find(o => o.id === unsafeId)?.description).toContain(unsafe);
  expect(withoutEvidence.obligations.find(o => o.id === reflectId)?.description).toContain(reflect);
  expect(withoutEvidence.units[0].tasks.some(task => task.obligations.includes(unsafeId))).toBe(false);

  const retiredSeamId = seamId(facts.edges[0]);
  const withRetiredSeamBreak = makeRetiredPlan();
  withRetiredSeamBreak.units.push({
    id: 'other', root: 'other', contract: 'other api', dependsOn: [],
    tasks: [{ id: 'other-t', description: 'other', sources: ['b.ts'], paths: ['other/b.go'], dependsOn: [], obligations: [] }],
  });
  withRetiredSeamBreak.units[0].tasks.pop();
  withRetiredSeamBreak.units[0].tasks[0].obligations = ['compute'];
  withRetiredSeamBreak.seamBreaks = [{ from: 'pkg', to: 'other', obligation: 'compute', seams: [retiredSeamId] }];
  expect(() => validate(spec, extendedSource, withRetiredSeamBreak, facts)).toThrow(`references retired seam ${retiredSeamId}`);

  const multiUnitPlan = makeRetiredPlan();
  const taskB = multiUnitPlan.units[0].tasks.pop()!;
  taskB.paths = ['api/b.go'];
  multiUnitPlan.units.push({
    id: 'api', root: 'api', contract: 'api contract', dependsOn: [],
    tasks: [taskB],
  });
  const multiFacts: Evidence = {
    ...facts,
    edges: [...facts.edges, { kind: 'call', from: 'b.ts', to: unsafe, name: 'allocate', line: 1 }],
  };
  const multiValidated = validate(spec, extendedSource, multiUnitPlan, multiFacts);
  expect(multiValidated.units.find(u => u.id === 'pkg')?.tasks[0].obligations).toContain(unsafeId);
  expect(multiValidated.units.find(u => u.id === 'api')?.tasks[0].obligations).toContain(unsafeId);

  const stillUncovered = makeRetiredPlan();
  stillUncovered.retiredSources.pop();
  expect(() => validate(spec, extendedSource, stillUncovered, facts)).toThrow(`Uncovered source files: ${reflect}`);

  const duplicate = makeRetiredPlan();
  duplicate.retiredSources.push({ path: unsafe, reason: 'duplicate' });
  expect(() => validate(spec, extendedSource, duplicate, facts)).toThrow(`Duplicate retired source: ${unsafe}`);

  const unknown = makeRetiredPlan();
  unknown.retiredSources.push({ path: 'missing.java', reason: 'not in source' });
  expect(() => validate(spec, extendedSource, unknown, facts)).toThrow('Unknown retired source: missing.java');

  const entrySpec = config();
  entrySpec.source.entryPoints = [unsafe];
  expect(() => validate(entrySpec, extendedSource, makeRetiredPlan(), facts)).toThrow(`Entry point cannot be retired: ${unsafe}`);

  const withMapping = makeRetiredPlan();
  withMapping.fileMappings = { [unsafe]: 'pkg/unsafe.go' };
  expect(() => validate(spec, extendedSource, withMapping, facts)).toThrow(`Retired source cannot have a file mapping: ${unsafe}`);

  const withSymbolOwnership = makeRetiredPlan();
  withSymbolOwnership.units[0].symbolOwnership = { [unsafe]: { symbols: [], includeRemainder: true } };
  expect(() => validate(spec, extendedSource, withSymbolOwnership, facts)).toThrow(`Retired source cannot have symbol ownership: ${unsafe}`);

  const assignedToTask = makeRetiredPlan();
  assignedToTask.units[0].tasks[0].sources.push(unsafe);
  expect(() => validate(spec, extendedSource, assignedToTask, facts)).toThrow(`Retired source cannot be assigned to a: ${unsafe}`);

  const conflictingObligation = makeRetiredPlan();
  conflictingObligation.obligations.push({ id: unsafeId, description: 'wrong description' });
  expect(() => validate(spec, extendedSource, conflictingObligation, facts)).toThrow(`Conflicting review obligation: ${unsafeId}`);

  const updatedReason = mergePlanPatch(validated, {
    units: validated.units,
    retiredSources: [{ path: unsafe, reason: 'Updated rationale for retiring Unsafe.' }],
  });
  const revalidated = validate(spec, extendedSource, updatedReason, facts);
  expect(revalidated.obligations.find(o => o.id === unsafeId)?.description).toContain('Updated rationale for retiring Unsafe.');

  expect(() => mergePlanPatch(validated, {
    units: validated.units,
    retiredSources: [
      { path: unsafe, reason: 'one' },
      { path: unsafe, reason: 'two' },
    ],
  })).toThrow(`Duplicate retired source: ${unsafe}`);

  const unitWithoutB = structuredClone(revalidated.units[0]);
  unitWithoutB.tasks = unitWithoutB.tasks.filter(task => task.id !== 'b');
  unitWithoutB.tasks[0].obligations = [...new Set([...unitWithoutB.tasks[0].obligations, 'compute'])];
  const retireMappedInPlace = mergePlanPatch(revalidated, {
    units: [unitWithoutB],
    retiredSources: [{ path: 'b.ts', reason: 'Replaced by target runtime.' }],
  });
  expect(retireMappedInPlace.fileMappings?.['b.ts']).toBeUndefined();
  expect(() => validate(spec, extendedSource, retireMappedInPlace, facts)).not.toThrow();

  const retireMappedConflict = mergePlanPatch(revalidated, {
    units: [unitWithoutB],
    retiredSources: [{ path: 'b.ts', reason: 'Replaced by target runtime.' }],
    fileMappings: { 'b.ts': 'pkg/b.go' },
  });
  expect(() => validate(spec, extendedSource, retireMappedConflict, facts)).toThrow('Retired source cannot have a file mapping: b.ts');

  const removeUnitPreservesRetired = mergePlanPatch(multiValidated, {
    removeUnits: ['api'],
    units: [multiValidated.units[0]],
  });
  expect(removeUnitPreservesRetired.obligations.some(o => o.id === reflectId)).toBe(true);

  const unretiredUnit = structuredClone(revalidated.units[0]);
  unretiredUnit.tasks[0].sources.push(reflect);
  unretiredUnit.tasks[0].ranges?.push({ path: reflect, start: 1, end: 5 });
  const unretired = mergePlanPatch(revalidated, {
    units: [unretiredUnit],
    removeRetiredSources: [{ path: reflect }],
  });
  expect(unretired.retiredSources?.map(item => item.path)).toEqual([unsafe]);
  expect(unretired.obligations.some(o => o.id === reflectId)).toBe(false);
  expect(() => validate(spec, extendedSource, unretired, facts)).not.toThrow();

  const conflictingPatch = mergePlanPatch(revalidated, {
    units: [unretiredUnit],
    retiredSources: [{ path: reflect, reason: 'still retired' }],
  });
  expect(() => validate(spec, extendedSource, conflictingPatch, facts)).toThrow(`Retired source cannot be assigned to`);
});
it('validates symbol-level retiredSources with and without symbolOwnership, seams, and patching', () => {
  const spec = config();
  const mixed = 'mixed.java';
  const entry = 'Main.java';
  const helperA = { id: symbolId(mixed, { kind: 'method', name: 'keepA', signature: null, startLine: 1 }), name: 'keepA', kind: 'method', signature: null, startLine: 1, endLine: 5 };
  const jvmOnly = { id: symbolId(mixed, { kind: 'method', name: 'jmxHook', signature: null, startLine: 6 }), name: 'jmxHook', kind: 'method', signature: null, startLine: 6, endLine: 10 };
  const jvmOnly2 = { id: symbolId(mixed, { kind: 'method', name: 'gcHook', signature: null, startLine: 11 }), name: 'gcHook', kind: 'method', signature: null, startLine: 11, endLine: 14 };
  const helperB = { id: symbolId(mixed, { kind: 'method', name: 'keepB', signature: null, startLine: 15 }), name: 'keepB', kind: 'method', signature: null, startLine: 15, endLine: 20 };
  const mainSym = { id: symbolId(entry, { kind: 'method', name: 'main', signature: null, startLine: 1 }), name: 'main', kind: 'method', signature: null, startLine: 1, endLine: 5 };
  const mainHook = { id: symbolId(entry, { kind: 'method', name: 'jvmShutdown', signature: null, startLine: 6 }), name: 'jvmShutdown', kind: 'method', signature: null, startLine: 6, endLine: 10 };
  const mixedSource = { ...source, files: [mixed, entry, 'b.ts'] };
  const facts: Evidence = {
    lines: new Map([[mixed, 20], [entry, 10], ['b.ts', 5]]),
    declarations: new Map([
      [mixed, [helperA, jvmOnly, jvmOnly2, helperB]],
      [entry, [mainSym, mainHook]],
      ['b.ts', [{ id: symbolId('b.ts', { kind: 'function', name: 'fb', signature: null, startLine: 1 }), name: 'fb', kind: 'function', signature: null, startLine: 1, endLine: 5 }]],
    ]),
    edges: [
      { kind: 'call', from: mixed, to: 'b.ts', name: 'fb', line: 7 },
      { kind: 'call', from: 'b.ts', to: mixed, name: 'jmxHook', line: 2 },
    ],
  };

  expect(proposal.safeParse({
    ...plan(),
    retiredSources: [{ path: mixed, symbolId: '   ', reason: 'blank' }],
  }).success).toBe(false);

  const splitPlan = () => proposal.parse({
    architecture: 'library',
    finalization: { tests: ['tests/e2e_test.go'] },
    obligations: [{ id: 'compute', description: 'computes a result' }],
    retiredSources: [
      { path: mixed, symbolId: jvmOnly.id, reason: 'JVM JMX hook not applicable to target.' },
      { path: mixed, symbolId: jvmOnly2.id, reason: 'JVM GC hook not applicable to target.' },
      { path: entry, symbolId: mainHook.id, reason: 'JVM shutdown hook not used in target.' },
    ],
    units: [
      {
        id: 'u1', root: 'u1', contract: 'u1 api', dependsOn: [],
        symbolOwnership: { [mixed]: { symbols: [helperA.id] } },
        tasks: [{ id: 't1', description: 'keepA', sources: [mixed], paths: ['u1/a.go'], dependsOn: [], obligations: ['compute'] }],
      },
      {
        id: 'u2', root: 'u2', contract: 'u2 api', dependsOn: [],
        symbolOwnership: { [mixed]: { symbols: [helperB.id] } },
        tasks: [{ id: 't2', description: 'keepB', sources: [mixed], paths: ['u2/b.go'], dependsOn: [], obligations: [] }],
      },
      {
        id: 'app', root: 'app', contract: 'app api', dependsOn: [],
        tasks: [
          { id: 't-entry', description: 'entry', sources: [entry], paths: ['app/main.go'], dependsOn: [], obligations: [] },
          { id: 't-b', description: 'b', sources: ['b.ts'], paths: ['app/b.go'], dependsOn: [], obligations: [] },
        ],
      },
    ],
  });

  const entrySpec = config();
  entrySpec.source.entryPoints = [entry];
  entrySpec.pipeline.maxLinesPerTask = 30;
  const specLarge = config();
  specLarge.pipeline.maxLinesPerTask = 30;
  const validated = validate(entrySpec, mixedSource, splitPlan(), facts);
  const jmxId = retiredSourceObligationId(mixed, jvmOnly.id);
  const gcId = retiredSourceObligationId(mixed, jvmOnly2.id);
  const hookId = retiredSourceObligationId(entry, mainHook.id);
  expect(validated.obligations.find(o => o.id === jmxId)?.description).toContain(jvmOnly.id);
  expect(validated.obligations.find(o => o.id === gcId)?.description).toContain(jvmOnly2.id);
  expect(validated.obligations.find(o => o.id === hookId)?.description).toContain(mainHook.id);
  expect(validated.units.find(u => u.id === 'u1')?.tasks.find(t => t.id === 't1')?.obligations).toEqual(expect.arrayContaining([jmxId, gcId]));
  expect(validated.units.find(u => u.id === 'u2')?.tasks.find(t => t.id === 't2')?.obligations).toEqual(expect.arrayContaining([jmxId, gcId]));
  expect(validated.units.find(u => u.id === 'app')?.tasks.find(t => t.id === 't-b')?.obligations).toContain(jmxId);
  expect(validated.units.find(u => u.id === 'app')?.tasks.find(t => t.id === 't-entry')?.obligations).toContain(hookId);
  expect(validated.units.find(u => u.id === 'u1')?.dependsOn).toEqual([]);
  expect(validated.units.find(u => u.id === 'app')?.dependsOn).toEqual([]);
  expect(validated.units.find(u => u.id === 'u1')?.tasks.flatMap(t => t.ranges ?? [])).toEqual([{ path: mixed, start: 1, end: 5 }]);
  expect(validated.units.find(u => u.id === 'u2')?.tasks.flatMap(t => t.ranges ?? [])).toEqual([{ path: mixed, start: 15, end: 20 }]);
  expect(validated.units.find(u => u.id === 'app')?.tasks.filter(t => t.id.startsWith('t-entry')).flatMap(t => t.ranges ?? [])).toEqual([{ path: entry, start: 1, end: 5 }]);
  expect(validated.fileMappings?.[entry]).toBe('app/main.go');
  expect(validate(entrySpec, mixedSource, validated, facts)).toEqual(validated);

  const singleUnitNoOwnership = proposal.parse({
    architecture: 'library',
    finalization: { tests: ['tests/e2e_test.go'] },
    obligations: [{ id: 'compute', description: 'computes a result' }],
    retiredSources: [{ path: mixed, symbolId: jvmOnly.id, reason: 'JVM JMX hook.' }],
    units: [{
      id: 'pkg', root: 'pkg', contract: 'pkg api', dependsOn: [],
      tasks: [
        { id: 't1', description: 'mixed', sources: [mixed], paths: ['pkg/mixed.go'], dependsOn: [], obligations: ['compute'] },
        { id: 't2', description: 'rest', sources: [entry, 'b.ts'], paths: ['pkg/rest.go'], dependsOn: [], obligations: [] },
      ],
    }],
  });
  const singleValidated = validate(specLarge, mixedSource, singleUnitNoOwnership, facts);
  expect(singleValidated.fileMappings?.[mixed]).toBe('pkg/mixed.go');
  expect(singleValidated.units[0].tasks.filter(t => t.id.startsWith('t1')).flatMap(t => t.ranges ?? [])).toEqual([
    { path: mixed, start: 1, end: 5 },
    { path: mixed, start: 11, end: 20 },
  ]);
  expect(singleValidated.units[0].tasks.find(t => t.id === 't1')?.obligations).toContain(jmxId);
  expect(validate(specLarge, mixedSource, singleValidated, facts)).toEqual(singleValidated);

  const splitSmall = validate(spec, mixedSource, singleUnitNoOwnership, facts);
  const splitRanges = splitSmall.units[0].tasks.filter(t => t.id.startsWith('t1')).flatMap(t => t.ranges ?? []);
  expect(splitRanges.every(r => r.end < jvmOnly.startLine || r.start > jvmOnly.endLine)).toBe(true);

  const overlappingTaskRange = structuredClone(singleUnitNoOwnership);
  overlappingTaskRange.units[0].tasks[0].ranges = [{ path: mixed, start: 1, end: 20 }];
  expect(() => validate(specLarge, mixedSource, overlappingTaskRange, facts))
    .toThrow(`Retired symbol cannot be assigned to t1: ${mixed}:${jvmOnly.id}`);

  const multiTaskSlice = structuredClone(singleUnitNoOwnership);
  multiTaskSlice.units[0].tasks[0].ranges = [{ path: mixed, start: 1, end: 5 }];
  multiTaskSlice.units[0].tasks.push({
    id: 't3', description: 'tail', sources: [mixed], paths: ['pkg/mixed_tail.go'],
    ranges: [{ path: mixed, start: 11, end: 20 }], dependsOn: [], obligations: [],
  });
  expect(() => validate(specLarge, mixedSource, multiTaskSlice, facts)).not.toThrow();

  const sharedLineA = { id: symbolId(mixed, { kind: 'const', name: 'sharedA', signature: null, startLine: 5 }), name: 'sharedA', kind: 'const', signature: null, startLine: 5, endLine: 5 };
  const sharedLineB = { id: symbolId(mixed, { kind: 'const', name: 'sharedB', signature: null, startLine: 5 }), name: 'sharedB', kind: 'const', signature: null, startLine: 5, endLine: 5 };
  const sharedFacts: Evidence = {
    lines: new Map([[mixed, 5]]),
    declarations: new Map([[mixed, [sharedLineA, sharedLineB]]]),
    edges: [],
  };
  const sharedPlan = proposal.parse({
    architecture: 'library',
    finalization: { tests: ['tests/e2e_test.go'] },
    obligations: [{ id: 'compute', description: 'computes a result' }],
    retiredSources: [{ path: mixed, symbolId: sharedLineB.id, reason: 'JVM-only constant.' }],
    units: [{
      id: 'pkg', root: 'pkg', contract: 'pkg api', dependsOn: [],
      tasks: [{ id: 't1', description: 'shared', sources: [mixed], paths: ['pkg/mixed.go'], dependsOn: [], obligations: ['compute'] }],
    }],
  });
  const sharedValidated = validate(specLarge, { ...source, files: [mixed] }, sharedPlan, sharedFacts);
  expect(sharedValidated.units[0].tasks.flatMap(t => t.ranges ?? [])).toEqual([{ path: mixed, start: 1, end: 5 }]);

  const allRetired = structuredClone(sharedPlan);
  allRetired.retiredSources = [
    { path: mixed, symbolId: sharedLineA.id, reason: 'Retired.' },
    { path: mixed, symbolId: sharedLineB.id, reason: 'Retired.' },
  ];
  expect(() => validate(spec, { ...source, files: [mixed] }, allRetired, sharedFacts))
    .toThrow(`All symbols in ${mixed} are retired; retire the whole file instead`);

  const allRetiredSplit = structuredClone(allRetired);
  allRetiredSplit.units[0].symbolOwnership = { [mixed]: { symbols: [], includeRemainder: true } };
  expect(() => validate(spec, { ...source, files: [mixed] }, allRetiredSplit, sharedFacts))
    .toThrow(`All symbols in ${mixed} are retired; retire the whole file instead`);

  const coLocatedTask = proposal.parse({
    architecture: 'library',
    finalization: { tests: ['tests/e2e_test.go'] },
    obligations: [{ id: 'compute', description: 'computes a result' }],
    retiredSources: [{ path: mixed, symbolId: jvmOnly.id, reason: 'JVM JMX hook.' }],
    units: [{
      id: 'pkg', root: 'pkg', contract: 'pkg api', dependsOn: [],
      tasks: [{ id: 't1', description: 'both', sources: [mixed, 'b.ts'], paths: ['pkg/mixed.go', 'pkg/b.go'], dependsOn: [], obligations: ['compute'] }],
    }],
  });
  const coLocatedValidated = validate(specLarge, { ...source, files: [mixed, 'b.ts'] }, coLocatedTask, facts);
  expect(coLocatedValidated.units[0].tasks[0].sources).toEqual([mixed, 'b.ts']);
  expect(coLocatedValidated.units[0].tasks[0].ranges).toEqual([
    { path: mixed, start: 1, end: 5 },
    { path: mixed, start: 11, end: 20 },
    { path: 'b.ts', start: 1, end: 5 },
  ]);
  expect(validate(specLarge, { ...source, files: [mixed, 'b.ts'] }, coLocatedValidated, facts)).toEqual(coLocatedValidated);

  const missingMixedRange = structuredClone(coLocatedTask);
  missingMixedRange.units[0].tasks[0].ranges = [{ path: 'b.ts', start: 1, end: 5 }];
  expect(() => validate(specLarge, { ...source, files: [mixed, 'b.ts'] }, missingMixedRange, facts))
    .toThrow(`Missing source range for ${mixed}`);

  const overloadA = { id: symbolId(mixed, { kind: 'method', name: 'hook', signature: '()', startLine: 6 }), name: 'hook', kind: 'method', signature: '()', startLine: 6, endLine: 8 };
  const overloadB = { id: symbolId(mixed, { kind: 'method', name: 'hook', signature: '(int)', startLine: 9 }), name: 'hook', kind: 'method', signature: '(int)', startLine: 9, endLine: 11 };
  const overloadFacts: Evidence = {
    lines: new Map([[mixed, 15], ['b.ts', 5]]),
    declarations: new Map([
      [mixed, [helperA, overloadA, overloadB]],
      ['b.ts', [{ id: symbolId('b.ts', { kind: 'function', name: 'fb', signature: null, startLine: 1 }), name: 'fb', kind: 'function', signature: null, startLine: 1, endLine: 5 }]],
    ]),
    edges: [
      { kind: 'call', from: mixed, to: null, name: 'unresolvableFromRetired', line: 7 },
      { kind: 'call', from: 'b.ts', to: mixed, name: 'hook', line: 2 },
    ],
  };
  const overloadPlan = proposal.parse({
    architecture: 'library',
    finalization: { tests: ['tests/e2e_test.go'] },
    obligations: [{ id: 'compute', description: 'computes a result' }],
    retiredSources: [
      { path: mixed, symbolId: overloadA.id, reason: 'Retired overload 1.' },
      { path: mixed, symbolId: overloadB.id, reason: 'Retired overload 2.' },
    ],
    units: [
      {
        id: 'u1', root: 'u1', contract: 'u1 api', dependsOn: [],
        symbolOwnership: { [mixed]: { symbols: [helperA.id], includeRemainder: true } },
        tasks: [{ id: 't1', description: 'keepA', sources: [mixed], paths: ['u1/a.go'], dependsOn: [], obligations: ['compute'] }],
      },
      {
        id: 'app', root: 'app', contract: 'app api', dependsOn: [],
        tasks: [{ id: 't-b', description: 'b', sources: ['b.ts'], paths: ['app/b.go'], dependsOn: [], obligations: [] }],
      },
    ],
  });
  const overloadValidated = validate(specLarge, { ...source, files: [mixed, 'b.ts'] }, overloadPlan, overloadFacts);
  expect(overloadValidated.units.find(u => u.id === 'u1')?.tasks[0].obligations.includes('seams-u1')).toBe(false);
  expect(overloadValidated.units.find(u => u.id === 'app')?.dependsOn).toEqual([]);
  expect(overloadValidated.units.find(u => u.id === 'app')?.tasks[0].obligations).toEqual(expect.arrayContaining([
    retiredSourceObligationId(mixed, overloadA.id),
    retiredSourceObligationId(mixed, overloadB.id),
  ]));

  const mixedOverloadPlan = structuredClone(overloadPlan);
  mixedOverloadPlan.retiredSources = [{ path: mixed, symbolId: overloadA.id, reason: 'Only one overload retired.' }];
  mixedOverloadPlan.units[0].symbolOwnership![mixed].symbols.push(overloadB.id);
  const mixedOverloadValidated = validate(specLarge, { ...source, files: [mixed, 'b.ts'] }, mixedOverloadPlan, overloadFacts);
  expect(mixedOverloadValidated.units.find(u => u.id === 'app')?.dependsOn).toEqual([]);
  expect(mixedOverloadValidated.units.find(u => u.id === 'app')?.tasks[0].obligations).toContain('seams-app');

  const retiredCallSeam = seamId(facts.edges[1]);
  const withRetiredSeamBreak = splitPlan();
  withRetiredSeamBreak.seamBreaks = [{ from: 'app', to: 'u1', obligation: 'compute', seams: [retiredCallSeam] }];
  withRetiredSeamBreak.units[2].tasks[1].obligations = ['compute'];
  withRetiredSeamBreak.units[0].tasks[0].obligations = [];
  expect(() => validate(entrySpec, mixedSource, withRetiredSeamBreak, facts))
    .toThrow(`references retired seam ${retiredCallSeam}`);

  const withoutIndex = splitPlan();
  expect(() => validate(entrySpec, mixedSource, withoutIndex))
    .toThrow(`Retired symbol requires SCIP index for ${mixed}`);

  const unknownSym = splitPlan();
  unknownSym.retiredSources!.push({ path: mixed, symbolId: 'does-not-exist', reason: 'missing' });
  expect(() => validate(entrySpec, mixedSource, unknownSym, facts))
    .toThrow(`Unknown retired symbol does-not-exist in ${mixed}`);

  const dupSym = splitPlan();
  dupSym.retiredSources!.push({ path: mixed, symbolId: jvmOnly.id, reason: 'dup' });
  expect(() => validate(entrySpec, mixedSource, dupSym, facts))
    .toThrow(`Duplicate retired source: ${mixed}:${jvmOnly.id}`);

  const wholeAndSym = splitPlan();
  wholeAndSym.retiredSources!.push({ path: mixed, reason: 'retire whole file too' });
  expect(() => validate(entrySpec, mixedSource, wholeAndSym, facts))
    .toThrow(`Retired source cannot also retire individual symbols: ${mixed}`);

  const ownedRetired = splitPlan();
  ownedRetired.units[0].symbolOwnership![mixed].symbols.push(jvmOnly.id);
  expect(() => validate(entrySpec, mixedSource, ownedRetired, facts))
    .toThrow(`Retired symbol cannot be owned by u1: ${mixed}:${jvmOnly.id}`);

  const rangeMode = splitPlan();
  rangeMode.units[0].symbolOwnership = { [mixed]: { symbols: [], ranges: [{ path: mixed, start: 1, end: 5 }] } };
  rangeMode.units[1].symbolOwnership = { [mixed]: { symbols: [], ranges: [{ path: mixed, start: 15, end: 20 }] } };
  expect(() => validate(entrySpec, mixedSource, rangeMode, facts))
    .toThrow(`Retired symbols cannot be combined with range ownership in u1 for ${mixed}`);

  const updatedOneReason = mergePlanPatch(validated, {
    units: validated.units,
    retiredSources: [{ path: mixed, symbolId: jvmOnly.id, reason: 'Updated JMX rationale.' }],
  });
  const revalidated = validate(entrySpec, mixedSource, updatedOneReason, facts);
  expect(revalidated.obligations.find(o => o.id === jmxId)?.description).toContain('Updated JMX rationale.');
  expect(revalidated.obligations.find(o => o.id === gcId)?.description).toContain('JVM GC hook not applicable to target.');
  expect(revalidated.fileMappings?.[entry]).toBe('app/main.go');

  expect(() => mergePlanPatch(validated, {
    units: validated.units,
    retiredSources: [
      { path: mixed, symbolId: jvmOnly.id, reason: 'one' },
      { path: mixed, symbolId: jvmOnly.id, reason: 'two' },
    ],
  })).toThrow(`Duplicate retired source: ${mixed}:${jvmOnly.id}`);

  const unretiredUnit = structuredClone(revalidated.units[0]);
  unretiredUnit.symbolOwnership![mixed].symbols.push(jvmOnly.id);
  unretiredUnit.tasks[0].ranges = [{ path: mixed, start: 1, end: 10 }];
  const unretired = mergePlanPatch(revalidated, {
    units: [unretiredUnit],
    removeRetiredSources: [{ path: mixed, symbolId: jvmOnly.id }],
  });
  expect(unretired.retiredSources?.some(item => item.path === mixed && item.symbolId === jvmOnly.id)).toBe(false);
  expect(unretired.retiredSources?.some(item => item.path === mixed && item.symbolId === jvmOnly2.id)).toBe(true);
  expect(unretired.obligations.some(o => o.id === jmxId)).toBe(false);
  const unretiredFacts: Evidence = { ...facts, edges: [facts.edges[1]] };
  const unretiredValidated = validate(entrySpec, mixedSource, unretired, unretiredFacts);
  expect(unretiredValidated.units.find(u => u.id === 'app')?.dependsOn).toContain('u1');

  const keptOnSourceOnly = mergePlanPatch(singleValidated, { units: singleValidated.units });
  expect(keptOnSourceOnly.retiredSources).toEqual(singleValidated.retiredSources);
  expect(keptOnSourceOnly.fileMappings?.[mixed]).toBe('pkg/mixed.go');

  const removedSymUnit = structuredClone(singleValidated.units[0]);
  removedSymUnit.tasks[0].ranges = [{ path: mixed, start: 1, end: 20 }];
  const unretiredExplicit = mergePlanPatch(singleValidated, {
    units: [removedSymUnit],
    removeRetiredSources: [{ path: mixed, symbolId: jvmOnly.id }],
  });
  expect(unretiredExplicit.retiredSources).toBeUndefined();
  expect(unretiredExplicit.obligations.some(o => o.id === jmxId)).toBe(false);
  expect(() => validate(specLarge, mixedSource, unretiredExplicit, facts)).not.toThrow();

  expect(() => mergePlanPatch(singleValidated, {
    units: singleValidated.units,
    removeRetiredSources: [{ path: mixed, symbolId: 'missing' }],
  })).toThrow(`Cannot remove unknown retired source: ${mixed}:missing`);

  expect(() => mergePlanPatch(singleValidated, {
    units: singleValidated.units,
    retiredSources: [{ path: mixed, symbolId: jvmOnly.id, reason: 'keep' }],
    removeRetiredSources: [{ path: mixed, symbolId: jvmOnly.id }],
  })).toThrow(`Conflicting retired source removal: ${mixed}:${jvmOnly.id}`);

  const unitWithoutMixed = structuredClone(singleValidated.units[0]);
  unitWithoutMixed.tasks = unitWithoutMixed.tasks.filter(t => t.id !== 't1');
  unitWithoutMixed.tasks[0].obligations = [...new Set([...unitWithoutMixed.tasks[0].obligations, 'compute'])];
  const escalatedToWholeFile = mergePlanPatch(singleValidated, {
    units: [unitWithoutMixed],
    retiredSources: [{ path: mixed, reason: 'Retire entire file now.' }],
  });
  expect(escalatedToWholeFile.retiredSources).toEqual([{ path: mixed, reason: 'Retire entire file now.' }]);
  expect(escalatedToWholeFile.fileMappings?.[mixed]).toBeUndefined();
  expect(escalatedToWholeFile.obligations.some(o => o.id === jmxId)).toBe(false);
  expect(() => validate(specLarge, mixedSource, escalatedToWholeFile, facts)).not.toThrow();

  const conflictingPatchWholeAndSym = mergePlanPatch(singleValidated, {
    units: [unitWithoutMixed],
    retiredSources: [
      { path: mixed, reason: 'whole' },
      { path: mixed, symbolId: jvmOnly.id, reason: 'sym' },
    ],
  });
  expect(() => validate(specLarge, mixedSource, conflictingPatchWholeAndSym, facts))
    .toThrow(`Retired source cannot also retire individual symbols: ${mixed}`);
});
