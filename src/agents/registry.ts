/**
 * @module agents/registry
 *
 * Canonical single source of truth composing all self-contained scenario
 * modules. Every scenario's context schema, payload schema, output schema,
 * capabilities, phase membership, artifact policy, and context-construction
 * function are defined once in its scenario module and inferred here.
 */

import { z } from 'zod';
import {
  knowledgeBuilderScenario,
  migrationPlannerScenario,
  adjudicatorScenario,
  interfaceContractDesignerScenario,
  KnowledgeBuilderSchema,
  MigrationPlannerSchema,
  AdjudicatorDecisionSchema,
  AdjudicatorSchema,
  InterfaceContractExportSchema,
  InterfaceDesignDecisionSchema,
  SymbolTargetMappingSchema,
  UnitTaskOwnershipSummarySchema,
  UnitInterfaceContractSchema,
  InterfaceContractDesignerSchema,
  type InterfaceContractExport,
  type InterfaceDesignDecision,
  type SymbolTargetMapping,
  type UnitTaskOwnershipSummary,
  type UnitInterfaceContract,
} from './scenarios/planning-scenarios.js';
import {
  codeMigratorScenario,
  parityVerifierScenario,
  testWriterScenario,
  parityFailureResolverScenario,
  CodeMigratorSchema,
  ParityVerifierSchema,
  TestWriterSchema,
  ParityFailureResolverSchema,
} from './scenarios/migration-scenarios.js';
import {
  finalParityCheckerScenario,
  e2eTestCrafterScenario,
  documentationWriterScenario,
  FinalParityCoverageEntrySchema,
  type FinalParityCoverageEntry,
  FinalParityCheckerSchema,
  E2eSuiteBriefSchema,
  E2eTestCrafterSchema,
  DocumentationWriterSchema,
} from './scenarios/finalization-scenarios.js';
import {
  idiomaticReviewerScenario,
  idiomaticPlannerScenario,
  idiomaticRefactorerScenario,
  IdiomaticReviewerSchema,
  IdiomaticPlannerSchema,
  IdiomaticRefactorerSchema,
} from './scenarios/refactor-scenarios.js';
import type { ScenarioCapability, ScenarioDefinition, JsonSchema } from './scenarios/common.js';

export {
  KnowledgeBuilderSchema,
  MigrationPlannerSchema,
  AdjudicatorDecisionSchema,
  AdjudicatorSchema,
  InterfaceContractExportSchema,
  InterfaceDesignDecisionSchema,
  SymbolTargetMappingSchema,
  UnitTaskOwnershipSummarySchema,
  UnitInterfaceContractSchema,
  InterfaceContractDesignerSchema,
  type InterfaceContractExport,
  type InterfaceDesignDecision,
  type SymbolTargetMapping,
  type UnitTaskOwnershipSummary,
  type UnitInterfaceContract,
  CodeMigratorSchema,
  ParityVerifierSchema,
  TestWriterSchema,
  ParityFailureResolverSchema,
  FinalParityCoverageEntrySchema,
  type FinalParityCoverageEntry,
  FinalParityCheckerSchema,
  E2eSuiteBriefSchema,
  E2eTestCrafterSchema,
  DocumentationWriterSchema,
  IdiomaticReviewerSchema,
  IdiomaticPlannerSchema,
  IdiomaticRefactorerSchema,
  type ScenarioDefinition,
};

// ─── Composed Scenario Registry ──────────────────────────────────────────────

export const AGENT_REGISTRY = {
  'knowledge-builder': knowledgeBuilderScenario,
  'migration-planner': migrationPlannerScenario,
  adjudicator: adjudicatorScenario,
  'interface-contract-designer': interfaceContractDesignerScenario,
  'code-migrator': codeMigratorScenario,
  'parity-verifier': parityVerifierScenario,
  'test-writer': testWriterScenario,
  'parity-failure-resolver': parityFailureResolverScenario,
  'final-parity-checker': finalParityCheckerScenario,
  'e2e-test-crafter': e2eTestCrafterScenario,
  'documentation-writer': documentationWriterScenario,
  'idiomatic-reviewer': idiomaticReviewerScenario,
  'idiomatic-planner': idiomaticPlannerScenario,
  'idiomatic-refactorer': idiomaticRefactorerScenario,
} as const;

export type AgentName = keyof typeof AGENT_REGISTRY;

export type AgentRegistryEntry<A extends AgentName = AgentName> = (typeof AGENT_REGISTRY)[A];

export const AGENT_NAMES = Object.keys(AGENT_REGISTRY) as [AgentName, ...AgentName[]];

export const AgentNameSchema = z.enum(AGENT_NAMES);

export const AGENT_CONTEXT_SCHEMAS = {
  'knowledge-builder': AGENT_REGISTRY['knowledge-builder'].contextSchema,
  'migration-planner': AGENT_REGISTRY['migration-planner'].contextSchema,
  adjudicator: AGENT_REGISTRY.adjudicator.contextSchema,
  'interface-contract-designer': AGENT_REGISTRY['interface-contract-designer'].contextSchema,
  'code-migrator': AGENT_REGISTRY['code-migrator'].contextSchema,
  'parity-verifier': AGENT_REGISTRY['parity-verifier'].contextSchema,
  'test-writer': AGENT_REGISTRY['test-writer'].contextSchema,
  'parity-failure-resolver': AGENT_REGISTRY['parity-failure-resolver'].contextSchema,
  'final-parity-checker': AGENT_REGISTRY['final-parity-checker'].contextSchema,
  'e2e-test-crafter': AGENT_REGISTRY['e2e-test-crafter'].contextSchema,
  'documentation-writer': AGENT_REGISTRY['documentation-writer'].contextSchema,
  'idiomatic-reviewer': AGENT_REGISTRY['idiomatic-reviewer'].contextSchema,
  'idiomatic-planner': AGENT_REGISTRY['idiomatic-planner'].contextSchema,
  'idiomatic-refactorer': AGENT_REGISTRY['idiomatic-refactorer'].contextSchema,
} as const;

export const AGENT_OUTPUT_SCHEMAS = {
  'knowledge-builder': AGENT_REGISTRY['knowledge-builder'].outputSchema,
  'migration-planner': AGENT_REGISTRY['migration-planner'].outputSchema,
  adjudicator: AGENT_REGISTRY.adjudicator.outputSchema,
  'interface-contract-designer': AGENT_REGISTRY['interface-contract-designer'].outputSchema,
  'code-migrator': AGENT_REGISTRY['code-migrator'].outputSchema,
  'parity-verifier': AGENT_REGISTRY['parity-verifier'].outputSchema,
  'test-writer': AGENT_REGISTRY['test-writer'].outputSchema,
  'parity-failure-resolver': AGENT_REGISTRY['parity-failure-resolver'].outputSchema,
  'final-parity-checker': AGENT_REGISTRY['final-parity-checker'].outputSchema,
  'e2e-test-crafter': AGENT_REGISTRY['e2e-test-crafter'].outputSchema,
  'documentation-writer': AGENT_REGISTRY['documentation-writer'].outputSchema,
  'idiomatic-reviewer': AGENT_REGISTRY['idiomatic-reviewer'].outputSchema,
  'idiomatic-planner': AGENT_REGISTRY['idiomatic-planner'].outputSchema,
  'idiomatic-refactorer': AGENT_REGISTRY['idiomatic-refactorer'].outputSchema,
} as const;

// ─── Exact Per-Scenario Inferred Types ───────────────────────────────────────

export type AgentPayloadByName = {
  [A in AgentName]: z.input<(typeof AGENT_REGISTRY)[A]['payloadSchema']>;
};

export type TypedAgentContextByName = {
  [A in AgentName]: z.infer<(typeof AGENT_REGISTRY)[A]['contextSchema']>;
};

export type TypedAgentContext = TypedAgentContextByName[AgentName];

export type AgentOutputByName = {
  [A in AgentName]: z.infer<(typeof AGENT_REGISTRY)[A]['outputSchema']>;
};

// ─── Registry Query Helpers ──────────────────────────────────────────────────

/** All registered agent names (derived from the registry). */
export const ALL_AGENT_NAMES = Object.freeze([...AGENT_NAMES]);

/** Scenarios with live phase membership, used by startup prompt validation. */
export const ACTIVE_AGENT_NAMES = Object.freeze(
  ALL_AGENT_NAMES.filter(name => AGENT_REGISTRY[name].phases.length > 0),
);

/** Get agents that participate in a given phase. */
export function getAgentsForPhase(phaseId: number): AgentName[] {
  return ALL_AGENT_NAMES.filter(name => AGENT_REGISTRY[name].phases.includes(phaseId));
}

/** Get the exact typed output schema for a given scenario. */
export function getOutputSchema<A extends AgentName>(agent: A): (typeof AGENT_OUTPUT_SCHEMAS)[A] {
  return AGENT_OUTPUT_SCHEMAS[agent];
}

/** Return the immutable capability set for a scenario. */
export function getScenarioCapabilities(agent: AgentName): readonly ScenarioCapability[] {
  return AGENT_REGISTRY[agent].capabilities;
}

/** Test whether a scenario has a backend-neutral capability. */
export function hasScenarioCapability(agent: AgentName, capability: ScenarioCapability): boolean {
  return AGENT_REGISTRY[agent].capabilities.includes(capability);
}

export type { JsonSchema };


