import type { AgentJob, Assignment, ContextScope, Plan, Role, RoleInputs, Source } from '../contracts.ts';
import { jobContext, type AgentContextCapability, type JobContextInput, type PlanContextArtifacts,
  type PreparedPrompt } from '../policy/context.ts';
import { frozenArchitecture, targetEvidence } from '../policy/prompt.ts';
import { canonical } from '../spec.ts';
import type { Git } from '../workspace/index.ts';

export type { ContextScope } from '../contracts.ts';
export type { AgentContextCapability, JobContextInput, PlanContextArtifacts, PreparedPrompt, TaskContextEvidence } from '../policy/context.ts';

type ContextCapabilities = {
  readonly source: Pick<Source, 'overview' | 'context'> & Partial<Pick<Source, 'fingerprint'>>;
  readonly git: Pick<Git, 'diff'>;
  readonly role: (role: Role, job?: AgentJob) => RoleInputs;
};

export class AgentContextService implements AgentContextCapability {
  private bound?: { key: string; plan?: Plan; artifacts: PlanContextArtifacts };
  private readonly contexts = new Map<string, Promise<string>>();
  private readonly diffs = new Map<string, Promise<string>>();
  private readonly capabilities: ContextCapabilities;

  constructor(capabilities: ContextCapabilities) {
    this.capabilities = capabilities;
  }

  bindPlan(plan: Plan | undefined, artifacts: PlanContextArtifacts) {
    const key = canonical({ plan, charter: artifacts.charter, patterns: artifacts.patterns, spec: artifacts.spec });
    if (this.bound?.key === key) return;
    this.bound = { key, plan, artifacts };
    this.contexts.clear();
    this.diffs.clear();
  }

  async build<J extends AgentJob>(job: J, scope: ContextScope, input: JobContextInput<NoInfer<J>>): Promise<PreparedPrompt> {
    const bound = this.bound;
    if (!bound) throw new Error('Agent context is not bound');
    const { plan, artifacts } = bound;
    const unit = scope.kind === 'unit' ? plan?.units.find(unit => unit.id === scope.unitId) : undefined;
    if (scope.kind === 'unit' && !unit) throw new Error(`Missing context unit: ${scope.unitId}`);
    const brief = { ...input.brief, design: plan };
    const contract = this.capabilities.role(input.role, job);
    const target = { scope: input.scope, findings: input.findings ?? [] };
    const selected = jobContext(job, contract.source, brief, target, artifacts.spec);
    const evidence = targetEvidence(contract.evidence, input.target.tree, brief.evidence);
    const references = target.findings.flatMap(finding => finding.sourceRef ? [finding.sourceRef] : []);
    const context = contract.source === 'overview' ? this.capabilities.source.overview
      : await this.source(selected.sources, selected.ranges, references);
    const diff = input.retry?.edited && await this.diff(input.retry.base, input.retry.edited, input.scope);
    const patch = diff && input.retry?.edited ? { base: input.retry.base.tree, tree: input.retry.edited.tree, diff } : undefined;
    return {
      scope, sources: selected.sources, ranges: selected.ranges, obligations: selected.obligations,
      context, evidence, patch, architecture: frozenArchitecture(plan, artifacts.charter), instructions: selected.instructions,
    };
  }

  private source(sources: readonly string[], ranges: Assignment['ranges'], references: readonly string[]) {
    const key = canonical({ fingerprint: this.capabilities.source.fingerprint, sources, ranges, references });
    let context = this.contexts.get(key);
    if (!context) {
      context = this.capabilities.source.context(sources, ranges, references);
      this.contexts.set(key, context);
      void context.catch(() => {
        if (this.contexts.get(key) === context) this.contexts.delete(key);
      });
    }
    return context;
  }

  private diff(base: { commit: string; tree: string }, edited: { commit: string; tree: string }, scope: readonly string[]) {
    const paths = scope.includes('.') ? undefined : scope;
    const key = canonical({ base, edited, paths });
    let diff = this.diffs.get(key);
    if (!diff) {
      diff = this.capabilities.git.diff(base, edited, paths);
      this.diffs.set(key, diff);
      void diff.catch(() => {
        if (this.diffs.get(key) === diff) this.diffs.delete(key);
      });
    }
    return diff;
  }
}
