/**
 * AAMF Analysis Subsystem Barrel.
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
  BoundaryContractSchema,
  CycleBreakSchema,
  ProposedUnitSchema,
  SubmoduleSplitSchema,
  buildFreezePlanOptions,
  computeOversizedUnitSccs,
  freezeExecutablePlan,
  normalizeBoundaryContracts,
  normalizeCycleBreaks,
  validateArchitectureProposal,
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
} from './task-decomposer.js';

export {
  DEFAULT_CONTEXT_MAX_BYTES,
  DEFAULT_TARGET_API_SIGNATURES_MAX_BYTES,
  buildScipSharedTypeInventory,
  extractTargetApiSignatures,
  sliceTaskContext,
  type ContextNeighborRef,
  type ContextSlicerOptions,
  type ContextSourceSpan,
  type ExtractTargetApiSignaturesOptions,
  type PreprocessorProfileHint,
  type TargetApiSignatureFile,
  type TaskContextPacket,
} from './context-slicer.js';

export {
  PriorityWorkerPool,
  classifyUnitExecutionMode,
  compareWorkPriority,
  computeEffectiveParallelWidth,
  computeIntraUnitTaskPriorities,
  computeStage3SchedulePriorities,
  computeTaskDurationWeight,
  computeUnitPriorities,
  estimateUnitDagCriticalPath,
  orderUnitTasksByCriticalPath,
  runUnitDagStage3,
  topologicalOrderOrThrow,
  type IntraUnitTaskPriority,
  type ParallelWidthReport,
  type PriorityWorkerLease,
  type Stage3SchedulePriorities,
  type Stage3UnitScheduleInfo,
  type UnitDagCriticalPathReport,
  type UnitDagCriticalPathUnitEstimate,
  type UnitDagSchedulerOptions,
  type UnitExecutionMode,
  type UnitExecutionModeDecision,
  type UnitPriorityInfo,
  type WideUnitModeThresholds,
  type WorkPriorityKey,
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

export {
  analyzeConsumerClusters,
  buildDirectedFileCallGraph,
  renderStructuralHintsMarkdown,
  type AnalyzeConsumerClustersOptions,
  type ConsumerClusterHint,
  type DirectedFileCallGraph,
  type FileGraphNodeStats,
  type OmittedOversizedScc,
  type RepresentativeSeam,
  type StructuralHintsReport,
} from './structural-hints.js';
