import { loop, step } from '@cadre-dev/framework/flow';
import { ResponseCorrection, SemanticCorrection, type Plan, type Result } from '../contracts.ts';
import { copyAssets, deliverables } from '../knowledge/assets.ts';
import { sourceManifest, validatePlan } from '../knowledge/index.ts';
import { language } from '../languages/index.ts';
import { scaffold as generate, scaffoldPaths } from '../languages/scaffold.ts';
import { accept } from '../state/accept.ts';
import { accepted, proposed, required } from '../state/identity.ts';
import { recordPlanRevision } from '../state/plan-revisions.ts';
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
  const generated = scaffoldPaths(s.spec);
  const assets = deliverables(s.spec, generated);
  return { plan, assets, generated, scope: [...generated, ...assets.map(asset => asset.target)].sort() };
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
  const { plan, assets, generated, scope } = prepare(s, approved.plan);
  const deliverablePaths = assets.map(asset => asset.target);
  const deterministic = generated.length > 0;
  const pack = language(s.spec, s.spec.target.language);
  const author = deterministic || assets.length
    ? async (cwd: string, abort: AbortSignal) => {
      if (deterministic) await generate(s.spec, cwd, abort);
      if (assets.length) await copyAssets(s.source, assets, cwd, abort);
    }
    : undefined;
  const common = {
    stage: 2, name: 'skeleton', stream: 'head', plan: approved.id, policy: 'scaffold' as const, base: required(db),
    dependencies: [], design: plan, author, effects: { disposition: 'publish' as const, boundary: 'skeleton', plan },
  };
  await decide(s, deterministic
    ? { ...common, scope }
    : {
      ...common,
      scope: ['.'],
      role: 'implementer',
      job: 'scaffold',
      contextScope: { kind: 'workspace' },
      protectedPaths: deliverablePaths,
      selection: {
        details: {
          scaffold: {
            mode: 'initial',
            deliverables: deliverablePaths,
            gitignore: pack.gitignore,
            lockfiles: pack.lockfiles,
          },
        },
      },
    }, deterministic ? 1 : 1 + s.spec.verification.maxUnitRetries, signal);
  recordPlanRevision(s.writer, { plan, reason: 'initial' });
}
