import { loop, step } from '@cadre-dev/framework/flow';
import { ResponseCorrection, SemanticCorrection, type Plan, type Result } from '../contracts.ts';
import { copyAssets, deliverables } from '../knowledge/assets.ts';
import { sourceManifest, validatePlan } from '../knowledge/index.ts';
import { language } from '../languages/index.ts';
import { scaffold as generate, scaffoldPaths } from '../languages/scaffold.ts';
import { accept } from '../state/accept.ts';
import { accepted, proposed, required } from '../state/identity.ts';
import { latestPlanRevision, recordPlanRevision } from '../state/plan-revisions.ts';
import { begin, fail, failures, lastFailure, recordCandidate } from '../state/work.ts';
import { runGraph } from './graph.ts';
import { launchStageAgent } from './invocation.ts';
import { decide, type Services } from './operations.ts';

export async function initialize(s: Services) {
  if (accepted(s.writer.db, 'init')) return;
  const first = await s.git.initial();
  await s.git.pin(first);
  const job = begin(s.writer, { stage: 0, name: 'init', policy: 'init', stream: 'head', scope: [], dependencies: [] });
  recordCandidate(s.writer, job, first, first);
  accept(s.writer, job, {
    disposition: 'administrative', boundary: 'init',
    source: { fingerprint: s.source.fingerprint, baseline: s.baseline ?? null, manifest: sourceManifest(s.source) },
  });
}

function prepare(s: Services, input: Plan) {
  const plan = validatePlan(s.spec, s.source, input);
  const generated = scaffoldPaths(s.spec, plan);
  const assets = deliverables(s.spec, generated);
  return { plan, assets, scope: [...generated, ...assets.map(asset => asset.target)].sort() };
}

function validateProposal(s: Services, output: Result) {
  if (output.status !== 'pass' || output.findings.length || !output.plan) return;
  try {
    prepare(s, output.plan);
  } catch (error) {
    throw new SemanticCorrection(error instanceof Error ? error.message : String(error), output);
  }
}

export async function plan(s: Services, signal: AbortSignal) {
  const { writer } = s;
  const { db, generation } = writer;
  const limit = 1 + s.spec.verification.maxUnitRetries;
  const needed = () => !accepted(db, 'plan') && failures(db, 'plan', generation) < limit;
  if (needed()) await runGraph('planning', [loop<Services>({
    id: 'proposal', while: needed, maxIterations: limit, do: [step({
      id: 'planner', run: async ctx => {
        const base = required(db);
        const job = begin(writer, { stage: 1, name: 'plan', policy: 'plan', stream: 'head', base, scope: [], dependencies: [] });
        const result = await s.git.checkout(base, async cwd => {
          const brief = {
            job: 'proposal' as const,
            contextScope: { kind: 'run' as const },
            proposal: { testPatterns: language(s.spec, s.spec.target.language).testPatterns },
          };
          try {
            const response = await launchStageAgent(s, {
              job, brief, role: 'planner', target: base, cwd, signal: ctx.signal, scope: [],
              validate: output => validateProposal(s, output),
            });
            const after = await s.git.snapshot(cwd, base, [], 'check read-only proposal');
            if (after.tree !== base.tree) throw new Error('Planner modified the target');
            return response;
          } catch (error) {
            if (!(error instanceof ResponseCorrection)) throw error;
            const after = await s.git.snapshot(cwd, base, [], 'check read-only proposal');
            if (after.tree !== base.tree) throw new Error('Planner modified the target');
            return { error: error.message };
          }
        });
        ctx.signal.throwIfAborted();
        if ('error' in result) {
          fail(writer, job, result.error);
          return;
        }
        const { output } = result;
        if (output.status !== 'pass' || output.findings.length || !output.plan) {
          return fail(writer, job, output.summary);
        }
        try {
          prepare(s, output.plan);
        } catch (error) {
          fail(writer, job, String(error));
          return;
        }
        recordCandidate(writer, job, base, base);
        accept(writer, job, { disposition: 'administrative', boundary: 'plan', proposal: output.plan,
          requirements: s.spec.requirements, guidance: s.spec.guidance });
      },
    })],
  })], s, signal);
  if (!accepted(db, 'plan')) throw new Error(`No valid plan: ${lastFailure(db, 'plan', generation)}`);
}

export async function scaffold(s: Services, signal: AbortSignal) {
  const { db } = s.writer;
  if (accepted(db, 'skeleton')) return;
  const approved = proposed(db);
  const { plan, assets, scope } = prepare(s, approved.plan);
  await decide(s, {
    stage: 2, name: 'skeleton', stream: 'head', plan: approved.id, policy: 'scaffold', base: required(db),
    dependencies: [], scope, design: plan,
    async author(cwd, abort) {
      await generate(s.spec, plan, cwd, abort);
      await copyAssets(s.source, assets, cwd, abort);
    },
    effects: { disposition: 'publish', boundary: 'skeleton', plan },
  }, 1, signal);
  if (!latestPlanRevision(db)) {
    recordPlanRevision(s.writer, { plan, reason: 'initial' });
  }
}
