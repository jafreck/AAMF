/**
 * Deterministic Task Decomposer & Architecture Proposal Validator.
 *
 * - Stage 1 Proposal Validator (`validateArchitectureProposal`): checks 100%
 *   single file ownership, call SCC integrity, unit DAG acyclicity, external
 *   type prerequisites, and gap-free non-overlapping submodule splits against
 *   the complete SCIP graph.
 * - Stage 2 Task Freezer (`freezeExecutablePlan`): projects tasks onto target
 *   paths using Lore `clusterSymbols` and `computeNonOverlappingLines`,
 *   computes risk/complexity metadata, parallel width, and canonical SHA-256
 *   `planHash`.
 *
 * @module analysis/task-decomposer
 */

export {
  ArchitectureProposalSchema,
  BoundaryContractSchema,
  CycleBreakSchema,
  ProposedUnitSchema,
  SubmoduleSplitSchema,
  type ArchitectureProposal,
  type BoundaryContract,
  type CycleBreak,
  type FreezePlanOptions,
  type FreezePlanResult,
  type OversizedSccBrokenEdge,
  type OversizedSccCluster,
  type OversizedSccCut,
  type OversizedSccCutResult,
  type OversizedSccKeptEdge,
  type OversizedSccSeam,
  type ProposalValidationResult,
  type ProposalViolation,
  type ProposalViolationCode,
  type ProposedUnit,
  type SubmoduleSplit,
} from './decomposer/types.js';
export { normalizeBoundaryContracts, normalizeCycleBreaks } from './decomposer/boundary-contracts.js';
export { validateArchitectureProposal } from './decomposer/proposal-validation.js';
export { computeOversizedUnitSccs } from './decomposer/task-splitting.js';
export { buildFreezePlanOptions, freezeExecutablePlan } from './decomposer/plan-freezer.js';
