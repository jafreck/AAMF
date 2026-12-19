import type { AgentJob, Role, WorkspacePermission } from '../contracts.ts';

export interface JobPolicy {
  readonly role: Role;
  readonly stages: readonly number[];
  readonly tools: 'read' | 'edit' | 'shell';
  readonly workspace: WorkspacePermission;
  readonly allowWorkspaceRoot?: boolean;
}

const read = new Set(['read', 'search', 'source-kb', 'target-kb']);
const edit = new Set([...read, 'write', 'edit']);
const shell = new Set([...edit, 'shell', 'execute']);

function validPath(path: string): boolean {
  return path === '.' || !!path && !/[\0\\:\r\n]/.test(path) &&
    path.split('/').every(part => !!part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

export function validateJobDispatch(job: AgentJob, role: Role, stage: number, scope: readonly string[],
  declared: readonly string[], capabilities: readonly string[], policy: JobPolicy): void {
  if (role !== policy.role) throw new Error(`Agent job ${job} belongs to ${policy.role}, not ${role}`);
  if (!policy.stages.includes(stage)) throw new Error(`Agent job ${job} is unavailable in stage ${stage}`);
  const allowed = policy.tools === 'read' ? read : policy.tools === 'edit' ? edit : shell;
  if (capabilities.some(capability => !allowed.has(capability))) throw new Error(`Unauthorized capability for agent job ${job}`);
  if (scope.some(path => !validPath(path)) || declared.some(path => !validPath(path))) {
    throw new Error(`Agent job ${job} requested a noncanonical path`);
  }
  if (policy.workspace.kind === 'owned-paths' && !policy.allowWorkspaceRoot && (scope.includes('.') || declared.includes('.'))) {
    throw new Error(`Agent job ${job} requires scoped ownership`);
  }
  if (scope.some(path => !declared.some(root => root === '.' || path === root || path.startsWith(`${root}/`)))) {
    throw new Error(`Agent job ${job} requested a path outside its declared ownership`);
  }
}
