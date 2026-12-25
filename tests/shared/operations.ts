import { PriorityWorkerPool } from '@cadre-dev/framework/flow';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, onTestFinished } from 'vitest';
import { AgentContextService } from '../../src/agents/context.ts';
import { checked } from '../../src/agents/protocol.ts';
import { agentContext } from '../../src/agents/role-context.ts';
import { issue, proposal, result, type Assignment, type Dispatch, type Verify } from '../../src/contracts.ts';
import { launchStageAgent } from '../../src/migration/invocation.ts';
import { decide, type Change, type Services } from '../../src/migration/operations.ts';
import { schema, verificationProfile } from '../../src/spec.ts';
import { accept } from '../../src/state/accept.ts';
import { frozen, proposed } from '../../src/state/identity.ts';
import { claim, open } from '../../src/state/schema.ts';
import { begin, recordCandidate } from '../../src/state/work.ts';
import { openGit } from '../../src/workspace/index.ts';

export function gap(id: string, ...paths: string[]) {
  return issue.parse({ id, message: `missing ${id}`, paths, severity: 'major' });
}

export function verdict(a: Assignment) {
  return result.parse({
    status: 'pass', summary: 'inspected', checkedFiles: a.scope, confirmed: a.findings.map(f => f.id),
    citations: a.findings.map(f => ({ id: f.id, path: f.paths[0], reason: 'fixed at source' })),
  });
}

export const dispatch: Dispatch = async (a, env) => {
  if (a.role === 'auditor') return verdict(a);
  const file = a.scope[0];
  await writeFile(join(env.cwd, file), 'fixed');
  return result.parse({ status: 'pass', summary: 'done', outputFiles: [file] });
};

export async function fixture() {
  const root = await mkdtemp(resolve('.repairs-'));
  const spec = schema.parse({
    projectName: 'repair', source: { path: join(root, 'source'), language: 'ts' },
    target: { outputPath: join(root, 'target'), language: 'js', commands: {
      build: 'node --check api.js',
      unitBoundaryCheck: `node -e "import('./api.js').then(m=>{if(!('answer' in m))throw new Error('missing answer')})"`,
    } },
    pipeline: { stateDir: join(root, 'state'), confinement: { enabled: true } },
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
  const source = { root: spec.source.path, files: [], fingerprint: 'source', context: async () => '', overview: '' };
  const s: Services = {
    spec, writer, git, pool: new PriorityWorkerPool(3), dispatch: checked(dispatch), verify,
    source, contextService: new AgentContextService({ source, git, role: agentContext }),
  };
  const plan = proposal.parse({
    architecture: 'public API', obligations: [{ id: 'behavior', description: 'same' }],
    finalization: { tests: ['api.test.js'], documentation: ['README.md'] },
    units: [{ id: 'api', root: '.', mode: 'serial', publicBoundary: true, contract: 'stable',
      tasks: [{ id: 'api', description: 'port', sources: ['old.ts'], paths: ['api.js'] }] }],
  });
  const change: Change = {
    stage: 5, name: 'parity:1', convergence: true, policy: 'parity', base, stream: 'head', scope: ['.'],
    dependencies: [], design: plan, selection: { obligations: [] },
    findings: [gap('a', 'a')], effects: { disposition: 'publish' },
  };
  return { s, change, db, plan, signal: new AbortController().signal };
}

export async function propose() {
  const f = await fixture();
  const { s, change, signal, db, plan } = f;
  await mkdir(s.source.root);
  const job = begin(s.writer, { ...change, stage: 1, name: 'plan', policy: 'plan', scope: [] });
  const dispatch: Dispatch = async () => result.parse({ status: 'pass', summary: '', plan });
  await launchStageAgent({ ...s, dispatch: checked(dispatch) }, {
    job, brief: { ...change, job: 'proposal' }, role: 'planner', target: change.base, cwd: s.source.root, signal, scope: [],
  });
  recordCandidate(s.writer, job, change.base, change.base);
  change.base = accept(s.writer, job, { disposition: 'administrative', boundary: 'plan', proposal: plan,
    requirements: [], guidance: [] });
  change.plan = proposed(db).id;
  return f;
}

export async function planned() {
  const f = await propose();
  const { s, change, signal, db, plan } = f;
  change.base = await decide(s, {
    ...change, stage: 2, name: 'skeleton', policy: 'scaffold', findings: undefined,
    effects: { disposition: 'certify', boundary: 'skeleton', plan },
  }, 1, signal);
  change.plan = frozen(db).id;
  return f;
}
