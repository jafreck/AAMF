/**
 * Authoritative AAMF Agent Role Registry.
 *
 * Defines the 7 agent roles, their pipeline stages, backend-neutral
 * capabilities, default model tiers, template filenames, read-only enforcement
 * flags, and host sandbox profiles.
 *
 * @module agents/roles
 */

import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AgentCapability,
  AgentRole,
  ModelTier,
  SandboxProfile,
} from '../spec/contracts.js';

export type PipelineStage = 1 | 3 | 4 | 5;

export interface RoleDefinition {
  readonly role: AgentRole;
  /** Primary pipeline stage for this role. */
  readonly stage: PipelineStage;
  /** All pipeline stages in which this role may execute. */
  readonly stages: readonly PipelineStage[];
  /** Backend-neutral tool and MCP capabilities authorized for this role. */
  readonly capabilities: readonly AgentCapability[];
  /** Default model tier (overridden by difficulty routing for `implementer`, `byRole`, or `retryEscalation`). */
  readonly defaultTier: ModelTier;
  /** Template filename inside `agents/templates/`. */
  readonly templateFile: string;
  /** When true, the launcher mounts zero writable directories and backends block write/execute tools. */
  readonly readOnly: boolean;
  /** Host sandbox confinement profile used when launching this role. */
  readonly sandboxProfile: SandboxProfile;
}

function defineRole(def: RoleDefinition): RoleDefinition {
  return Object.freeze({
    ...def,
    stages: Object.freeze([...def.stages]),
    capabilities: Object.freeze([...def.capabilities]),
  });
}

export const ROLE_REGISTRY: Readonly<Record<AgentRole, RoleDefinition>> = Object.freeze({
  architect: defineRole({
    role: 'architect',
    stage: 1,
    stages: [1, 4, 5],
    capabilities: ['read', 'search', 'source-kb', 'target-kb'],
    defaultTier: 'frontier',
    templateFile: 'architect.md',
    readOnly: true,
    sandboxProfile: 'online-agent',
  }),
  implementer: defineRole({
    role: 'implementer',
    stage: 3,
    stages: [3],
    capabilities: ['read', 'search', 'write', 'execute', 'source-kb', 'target-kb'],
    defaultTier: 'balanced',
    templateFile: 'implementer.md',
    readOnly: false,
    sandboxProfile: 'online-agent',
  }),
  auditor: defineRole({
    role: 'auditor',
    stage: 3,
    stages: [3, 4, 5],
    capabilities: ['read', 'search', 'source-kb', 'target-kb'],
    defaultTier: 'balanced',
    templateFile: 'auditor.md',
    readOnly: true,
    sandboxProfile: 'online-agent',
  }),
  resolver: defineRole({
    role: 'resolver',
    stage: 3,
    stages: [3, 4, 5],
    capabilities: ['read', 'search', 'write', 'execute', 'source-kb', 'target-kb'],
    defaultTier: 'frontier',
    templateFile: 'resolver.md',
    readOnly: false,
    sandboxProfile: 'online-agent',
  }),
  'e2e-tester': defineRole({
    role: 'e2e-tester',
    stage: 5,
    stages: [5],
    capabilities: ['read', 'search', 'write', 'execute', 'source-kb', 'target-kb'],
    defaultTier: 'balanced',
    templateFile: 'e2e-tester.md',
    readOnly: false,
    sandboxProfile: 'online-agent',
  }),
  'doc-writer': defineRole({
    role: 'doc-writer',
    stage: 5,
    stages: [5],
    capabilities: ['read', 'search', 'write', 'source-kb', 'target-kb'],
    defaultTier: 'fast',
    templateFile: 'doc-writer.md',
    readOnly: false,
    sandboxProfile: 'online-agent',
  }),
  refactorer: defineRole({
    role: 'refactorer',
    stage: 5,
    stages: [5],
    capabilities: ['read', 'search', 'write', 'execute', 'target-kb'],
    defaultTier: 'balanced',
    templateFile: 'refactorer.md',
    readOnly: false,
    sandboxProfile: 'online-agent',
  }),
});

export const AGENT_ROLES: readonly AgentRole[] = Object.freeze(
  Object.keys(ROLE_REGISTRY) as AgentRole[],
);

export function getRoleDefinition(role: AgentRole): RoleDefinition {
  return ROLE_REGISTRY[role];
}

export function roleHasCapability(role: AgentRole, cap: AgentCapability): boolean {
  return ROLE_REGISTRY[role].capabilities.includes(cap);
}

export function defaultTemplateRoot(): string {
  return fileURLToPath(new URL('../../agents/templates', import.meta.url));
}

export function resolveTemplatePath(role: AgentRole, templateRoot?: string): string {
  const root = resolve(templateRoot ?? defaultTemplateRoot());
  return join(root, ROLE_REGISTRY[role].templateFile);
}
