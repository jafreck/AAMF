import { capabilitiesFor, registeredJob, type RoleContext } from '../agents/role-context.ts';
import { inScope, scope as pathScope, type AgentCapability, type AgentJob, type Role } from '../contracts.ts';

const read = new Set(['read', 'search', 'source-kb', 'target-kb']);
const edit = new Set([...read, 'write', 'edit']);
const shell = new Set([...edit, 'shell', 'execute']);

export function effectiveCapabilities(tools: RoleContext['tools'], requested?: readonly AgentCapability[]): readonly AgentCapability[] {
  const allowed = tools === 'read' ? read : tools === 'edit' ? edit : shell;
  if (requested?.some(capability => !allowed.has(capability))) throw new Error(`Unauthorized capability for ${tools} tools`);
  return requested ? [...new Set<AgentCapability>(['read', ...requested])] : capabilitiesFor(tools);
}

export function validateJobDispatch(job: AgentJob, role: Role, stage: number, scope: readonly string[],
  declared: readonly string[], capabilities?: readonly AgentCapability[]): void {
  const policy = registeredJob(job);
  if (role !== policy.role) throw new Error(`Agent job ${job} belongs to ${policy.role}, not ${role}`);
  if (!policy.stages.includes(stage)) throw new Error(`Agent job ${job} is unavailable in stage ${stage}`);
  effectiveCapabilities(policy.tools, capabilities);
  const invalid = (path: string) => !pathScope.safeParse(path).success;
  if (scope.some(invalid) || (declared !== scope && declared.some(invalid))) {
    throw new Error(`Agent job ${job} requested a noncanonical path`);
  }
  if (policy.workspace.kind === 'owned-paths' && !policy.allowWorkspaceRoot && (scope.includes('.') || declared.includes('.'))) {
    throw new Error(`Agent job ${job} requires scoped ownership`);
  }
  if (declared !== scope && scope.some(path => !inScope(declared, path))) {
    throw new Error(`Agent job ${job} requested a path outside its declared ownership`);
  }
}
