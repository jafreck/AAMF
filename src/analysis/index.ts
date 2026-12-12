/**
 * AAMF v2 Analysis Subsystem Barrel.
 *
 * Exports Stage 0 SCIP source indexing, generation-pinned advisory target
 * indexing, two-phase architecture validation & post-skeleton task freezing,
 * deterministic 1-hop context slicing, and Stage 3 Ready-DAG scheduling.
 *
 * @module analysis
 */

export {
  AAMF_SOURCE_INDEX_FINGERPRINT_KEY,
  MIGRATION_GRADE_VALIDATION_POLICY,
  SourceIndexService,
  buildInitialObligations,
  buildScipIndexConfig,
  extractSourceGraphSnapshot,
  normalizeSourcePath,
  writeDeterministicModuleDocs,
  type ExtractSourceGraphOptions,
  type LoreDatabase,
  type ScipIndexConfigBundle,
  type SourceGraphSnapshot,
  type SourceIndexBuilderLike,
  type SourceIndexResult,
  type SourceIndexServiceOptions,
  type SymbolMetricsRow,
} from './source-index.js';

export {
  TargetIndexService,
  type TargetIndexBuilder,
  type TargetIndexBuilderFactory,
  type TargetIndexBuilderFactoryOptions,
  type TargetIndexServer,
  type TargetIndexServerFactory,
  type TargetIndexServiceOptions,
  type TargetIndexStatus,
  type TargetIndexUpdateRequest,
  type TargetIndexUpdateResult,
} from './target-index.js';

export {
  ArchitectureProposalSchema,
  ContractOwnershipValidationError,
  CycleBreakSchema,
  ProposedUnitSchema,
  SubmoduleSplitSchema,
  computeOversizedUnitSccs,
  freezeExecutablePlan,
  planProvisionalTasks,
  validateArchitectureProposal,
  validateUnitContractOwnership,
  type ArchitectureProposal,
  type ContractOwnershipValidationResult,
  type ContractOwnershipViolation,
  type ContractOwnershipViolationCode,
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
  type ProvisionalPlan,
  type ProvisionalTaskSummary,
  type SkeletonInventory,
  type SkeletonPlaceholder,
  type SkeletonTaskMapping,
  type SubmoduleSplit,
  type UnitContractOutputLike,
  type ValidateUnitContractInput,
} from './task-decomposer.js';

export {
  DEFAULT_CONTEXT_MAX_BYTES,
  DEFAULT_UNIT_BOUNDARY_MAX_BYTES,
  sliceTaskContext,
  sliceUnitBoundaryContext,
  type BoundaryUnitLike,
  type ContextNeighborRef,
  type ContextSlicerOptions,
  type ContextSourceSpan,
  type InboundBoundarySymbol,
  type OutboundBoundarySymbol,
  type PreprocessorProfileHint,
  type SkeletonInterfaceRef,
  type TaskContextPacket,
  type UnitBoundaryContextOptions,
  type UnitBoundaryContextPacket,
  type UpstreamSkeletonExcerpt,
} from './context-slicer.js';

export {
  buildStage3Flow,
  classifyUnitExecutionMode,
  computeEffectiveParallelWidth,
  computeTaskPriorities,
  computeUnitPriorities,
  runStage3Flow,
  runUnitDagStage3,
  taskNodeId,
  topologicalOrderOrThrow,
  unitGateNodeId,
  type ParallelWidthReport,
  type Stage3FlowHandlers,
  type Stage3FlowOptions,
  type TaskPriorityInfo,
  type UnitDagSchedulerOptions,
  type UnitExecutionMode,
  type UnitExecutionModeDecision,
  type UnitPriorityInfo,
} from './dag-scheduler.js';

export {
  computePreProposalBoundarySummary,
  computeProposalBoundaryReview,
  type CrossUnitCallEdgeSummary,
  type CrossUnitTypeEdgeSummary,
  type HeaderConstantHub,
  type InvertedBoundaryEdge,
  type PreProposalBoundaryReport,
  type ProposalBoundaryReview,
  type UnresolvedMacroCallbackEdge,
} from './boundary-review.js';
