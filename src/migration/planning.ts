import { SemanticCorrection, type Plan, type Result } from '../contracts.ts';
import { copyAssets, deliverables } from '../knowledge/assets.ts';
import { sourceManifest, validatePlan } from '../knowledge/index.ts';
import { language } from '../languages/index.ts';
import { accept } from '../state/accept.ts';
import { accepted, proposed, required } from '../state/identity.ts';
import { recordPlanRevision } from '../state/plan-revisions.ts';
import { begin, recordCandidate } from '../state/work.ts';
import { decide, propose, type Services } from './operations.ts';

export async function initialize(s: Services) {
  if (accepted(s.writer.db, 'init')) return;
  const first = await s.git.initial();
  await s.git.pin(first);
  const job = begin(s.writer, { stage: 0, name: 'init', policy: 'init', stream: 'head', scope: [], dependencies: [] });
  recordCandidate(s.writer, job, first, first);
  accept(s.writer, job, {
    disposition: 'administrative', boundary: 'init',
    source: {
      fingerprint: s.source.fingerprint, baseline: s.baseline ?? null, manifest: sourceManifest(s.source),
      overview: s.source.overview,
    },
  });
}

function prepare(s: Services, input: Plan) {
  const plan = (s.validatePlan ?? validatePlan)(s.spec, s.source, input);
  const assets = deliverables(s.spec);
  return { plan, assets };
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
  const { db } = writer;
  const base = required(db);
  await propose(s, {
    label: 'planning',
    work: { stage: 1, name: 'plan', policy: 'plan', stream: 'head', base, scope: [], dependencies: [] },
    base,
    budget: { maxAttempts: 1 + s.spec.verification.maxUnitRetries },
    brief: {
      job: 'proposal',
      contextScope: { kind: 'run' },
      proposal: { testPatterns: language(s.spec, s.spec.target.language).testPatterns },
    },
    validate: output => validateProposal(s, output),
    done: () => accepted(db, 'plan'),
    settle: async (job, output) => {
      if (output.status !== 'pass' || output.findings.length || !output.plan) {
        return { ok: false, error: output.summary };
      }
      try {
        prepare(s, output.plan);
      } catch (error) {
        return { ok: false, error: String(error) };
      }
      recordCandidate(writer, job, base, base);
      return {
        ok: true,
        value: accept(writer, job, {
          disposition: 'administrative', boundary: 'plan', proposal: output.plan,
          requirements: s.spec.requirements, guidance: s.spec.guidance,
        }),
      };
    },
    errorMessage: lastError => `No valid plan: ${lastError ?? 'no attempts'}`,
  }, signal);
}

export async function scaffold(s: Services, signal: AbortSignal) {
  const { db } = s.writer;
  if (accepted(db, 'skeleton')) return;
  const approved = proposed(db);
  const { plan, assets } = prepare(s, approved.plan);
  const deliverablePaths = assets.map(asset => asset.target);
  const author = assets.length
    ? async (cwd: string, abort: AbortSignal) => copyAssets(s.source, assets, cwd, abort)
    : undefined;
  await decide(s, {
    stage: 2, name: 'skeleton', stream: 'head', plan: approved.id, policy: 'scaffold', base: required(db),
    dependencies: [], scope: ['.'], design: plan, author,
    role: 'implementer', job: 'scaffold', contextScope: { kind: 'workspace' },
    protectedPaths: deliverablePaths,
    selection: {
      details: {
        scaffold: {
          mode: 'initial',
          deliverables: deliverablePaths,
        },
      },
    },
    effects: { disposition: 'publish', boundary: 'skeleton', plan },
  }, { maxAttempts: 1 + s.spec.verification.maxUnitRetries }, signal);
  recordPlanRevision(s.writer, { plan, reason: 'initial' });
}
