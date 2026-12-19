import { loop, step } from '@cadre-dev/framework/flow';
import type { Plan } from '../contracts.ts';
import { copyAssets, deliverables } from '../knowledge/assets.ts';
import { sourceManifest, validatePlan } from '../knowledge/index.ts';
import { language } from '../languages/index.ts';
import { scaffold as generate, scaffoldPaths } from '../languages/scaffold.ts';
import { accept } from '../state/accept.ts';
import { accepted, begin, fail, failures, feedback, proposed, recordCandidate, required } from '../state/facts.ts';
import { runGraph } from './graph.ts';
import { charter, decide, invoke, type Services } from './operations.ts';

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

export async function plan(s: Services, signal: AbortSignal) {
  const { writer } = s;
  const { db, generation } = writer;
  const limit = 1 + s.spec.verification.maxUnitRetries;
  const needed = () => !accepted(db, 'plan') && failures(db, 'plan', generation) < limit;
  if (needed()) await runGraph('planning', [loop<Services>({
    id: 'proposal', while: needed, maxIterations: limit, do: [step({
      id: 'architect', run: async ctx => {
        const base = required(db);
        const prior = feedback(db, 'plan', generation);
        const job = begin(writer, { stage: 1, name: 'plan', policy: 'plan', stream: 'head', base, scope: [], dependencies: [] });
        const { output } = await s.git.checkout(base, async cwd => {
          const response = await invoke(s, job, {
            job: 'proposal', sources: [], architecture: s.spec.policy.charter ?? '', obligations: [],
            instructions: [
              'Assign one unit per source. Map every call and type seam to a direct dependency or a cycle break.',
              'For cycleBreaks use consuming unit id (from), provider id (to), and an obligation assigned to the consumer.',
              'Account for unresolved references. Use fileMappings or contiguous inclusive submoduleSplits, not both per source.',
              'Every split target must be writable by its task. Leave decomposition, estimates and mode selection to the runtime.',
              `Reserve test files matching the target patterns: ${language(s.spec, s.spec.target.language).testPatterns.join(', ')}.`,
              'Reserve Markdown docs under docs/ or use README.md, ARCHITECTURE.md, API.md, MIGRATION.md or migration-notes.md.',
              prior?.feedback,
            ].filter(Boolean).join('\n'),
          }, 'architect', base, cwd, ctx.signal, []);
          const after = await s.git.snapshot(cwd, base, [], 'check read-only proposal');
          if (after.tree !== base.tree) throw new Error('Architect modified the target');
          return response;
        });
        ctx.signal.throwIfAborted();
        if (output.status !== 'pass' || output.findings.length || !output.plan) {
          return fail(writer, job, output.summary, output.findings);
        }
        try {
          prepare(s, output.plan);
        } catch (error) {
          fail(writer, job, String(error));
          return;
        }
        recordCandidate(writer, job, base, base);
        accept(writer, job, { disposition: 'administrative', boundary: 'plan', proposal: output.plan });
      },
    })],
  })], s, signal);
  if (!accepted(db, 'plan')) throw new Error(`No valid plan: ${feedback(db, 'plan', generation)?.feedback}`);
}

export async function scaffold(s: Services, signal: AbortSignal) {
  const { db } = s.writer;
  if (accepted(db, 'skeleton')) return;
  const approved = proposed(db);
  const { plan, assets, scope } = prepare(s, approved.plan);
  await decide(s, {
    stage: 2, name: 'skeleton', stream: 'head', plan: approved.id, policy: 'scaffold', base: required(db),
    dependencies: [], scope, ...charter(plan),
    async author(cwd, abort) {
      await generate(s.spec, plan, cwd, abort);
      await copyAssets(s.source, assets, cwd, abort);
    },
    effects: { disposition: 'publish', boundary: 'skeleton', plan },
  }, 1, signal);
}
