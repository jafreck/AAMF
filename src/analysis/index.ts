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
  CycleBreakSchema,
  ProposedUnitSchema,
  SubmoduleSplitSchema,
  freezeExecutablePlan,
  validateArchitectureProposal,
  type ArchitectureProposal,
  type CycleBreak,
  type FreezePlanOptions,
  type FreezePlanResult,
  type ProposalValidationResult,
  type ProposalViolation,
  type ProposalViolationCode,
  type ProposedUnit,
  type SkeletonInventory,
  type SkeletonPlaceholder,
  type SubmoduleSplit,
} from './task-decomposer.js';

export {
  DEFAULT_CONTEXT_MAX_BYTES,
  sliceTaskContext,
  type ContextNeighborRef,
  type ContextSlicerOptions,
  type ContextSourceSpan,
  type PreprocessorProfileHint,
  type SkeletonInterfaceRef,
  type TaskContextPacket,
} from './context-slicer.js';

export {
  buildStage3Flow,
  computeEffectiveParallelWidth,
  computeTaskPriorities,
  runStage3Flow,
  taskNodeId,
  unitGateNodeId,
  type ParallelWidthReport,
  type Stage3FlowHandlers,
  type Stage3FlowOptions,
  type TaskPriorityInfo,
} from './dag-scheduler.js';
