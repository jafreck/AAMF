/**
 * @module agents/scenarios/planning-scenarios
 *
 * Self-contained scenario definitions for Phases 2 and 3:
 * `knowledge-builder`, `migration-planner`, `adjudicator`,
 * and `interface-contract-designer`.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { AamfOutputBase } from '../agent-output-schemas.js';
import {
  ExecutionStrategySchema,
  LooseObjectSchema,
  PathArraySchema,
  StringArraySchema,
  capabilities,
  defineScenario,
} from './common.js';

export const KnowledgeBuilderSchema = AamfOutputBase;
export const MigrationPlannerSchema = AamfOutputBase;

export const InterfaceContractExportSchema = z.object({
  name: z.string().trim().min(1).describe('Public type, struct, enum, error, trait, interface, or function name'),
  kind: z.enum(['type', 'struct', 'enum', 'error', 'trait', 'interface', 'function', 'constant', 'module', 'other']).default('other'),
  modulePath: z.string().trim().min(1).describe('Target module or file path exposing this symbol'),
  signature: z.string().trim().min(1).describe('Compiled target-language declaration or signature'),
  notes: z.string().optional(),
});

export type InterfaceContractExport = z.infer<typeof InterfaceContractExportSchema>;

export const InterfaceDesignDecisionSchema = z.object({
  sourcePattern: z.string().trim().min(1).describe(
    'Source API family, symbol group, or language mechanism intentionally replaced, consolidated, or excluded by the target contract',
  ),
  targetRepresentation: z.string().trim().min(1).describe(
    'Authoritative target-language representation (or explicit intentional omission)',
  ),
  rationale: z.string().trim().min(1).describe(
    'Why the target contract replaces, consolidates, or omits the source pattern',
  ),
});

export type InterfaceDesignDecision = z.infer<typeof InterfaceDesignDecisionSchema>;

export const SymbolTargetMappingSchema = z.object({
  taskId: z.string().trim().min(1).optional().describe(
    'Exact Phase 4 task ID (from payload.unitTasks) owned by this target implementation submodule.',
  ),
  sourceFile: z.string().trim().min(1).describe(
    'Source file path (from payload.unit.sourceFiles, relative to source root or verbatim).',
  ),
  symbols: z.array(z.string().trim().min(1)).optional().describe(
    'Optional symbol-name subset within sourceFile routed to targetFile when taskId is omitted.',
  ),
  targetFile: z.string().trim().min(1).describe(
    'Exclusive target implementation submodule path (relative to target output root, inside payload.unit.targetPath).',
  ),
  facadeFile: z.string().trim().min(1).optional().describe(
    'Optional read-only shared facade/type-definition file (e.g. src/gc/mod.rs) wired in Phase 3.5 that exposes this submodule.',
  ),
}).refine(
  entry => Boolean(entry.taskId || (entry.symbols && entry.symbols.length > 0)),
  { message: 'symbolTargetMappings entry must specify taskId or non-empty symbols' },
);

export type SymbolTargetMapping = z.infer<typeof SymbolTargetMappingSchema>;

export const UnitTaskOwnershipSummarySchema = z.object({
  taskId: z.string().min(1),
  sourceFiles: PathArraySchema,
  symbolNames: z.array(z.string().min(1)).default([]),
  totalLines: z.number().int().nonnegative().optional(),
  sameLevelPeers: z.array(z.string().min(1)).default([]),
});

export type UnitTaskOwnershipSummary = z.infer<typeof UnitTaskOwnershipSummarySchema>;

export const UnitInterfaceContractSchema = z.object({
  unitId: z.string().trim().min(1),
  unitName: z.string().trim().min(1),
  targetPath: z.string().trim().min(1),
  dependsOn: z.array(z.string().min(1)).default([]),
  outputFiles: z.array(z.string().min(1)).default([]),
  contracts: z.array(InterfaceContractExportSchema).default([]),
  errorTypes: z.array(z.string().trim().min(1)).default([]),
  sourceFileMappings: z.record(z.string().min(1), z.string().min(1)).optional(),
  symbolTargetMappings: z.array(SymbolTargetMappingSchema).optional(),
  designDecisions: z.array(InterfaceDesignDecisionSchema).optional(),
  notes: z.string().optional(),
});

export type UnitInterfaceContract = z.infer<typeof UnitInterfaceContractSchema>;

export const InterfaceContractDesignerSchema = AamfOutputBase.extend({
  contracts: z.array(InterfaceContractExportSchema).default([]).describe(
    'Exported public target interface contracts (types, error enums, traits/interfaces, signatures, module paths) compiled for this compilation unit.',
  ),
  errorTypes: z.array(z.string().trim().min(1)).default([]).describe(
    'Primary public error types or enums defined for this compilation unit.',
  ),
  sourceFileMappings: z.record(z.string().min(1), z.string().min(1)).default({}).describe(
    'Optional map from source file path (from payload.unit.sourceFiles, relative to source root or verbatim) to the target file path (relative to target output root, inside payload.unit.targetPath) where Phase 4 code-migrator tasks should implement that source file.',
  ),
  symbolTargetMappings: z.array(SymbolTargetMappingSchema).default([]).describe(
    'Optional symbol/task-scope overrides mapping independent Phase 4 tasks carved from a monolithic source file onto disjoint target implementation submodules (and optional read-only facadeFile) inside payload.unit.targetPath.',
  ),
  designDecisions: z.array(InterfaceDesignDecisionSchema).default([]).describe(
    'Explicit architectural decisions documenting source API families, lifecycle/resource-management mechanisms, or profile-excluded components intentionally replaced, consolidated, or omitted by this unit contract.',
  ),
});

export const CompilationUnitPayloadSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  targetPath: z.string().min(1),
  sourceFiles: z.array(z.string().min(1)),
  dependsOn: z.array(z.string().min(1)).default([]),
  rationale: z.string().optional(),
}).passthrough();

export const ReprojectionFailurePayloadSchema = z.object({
  attempt: z.number().int().positive(),
  maxAttempts: z.number().int().positive(),
  reason: z.enum([
    'cycle',
    'duplicate-id',
    'duplicate-file',
    'self-dependency',
    'unknown-dependency',
    'uncovered-files',
    'unsafe-path',
    'invalid-schema',
  ]),
  error: z.string().min(1),
  cycles: z.array(z.array(z.string().min(1))).optional(),
  offendingEdges: z.array(z.string().min(1)).optional(),
  uncoveredFiles: z.array(z.string().min(1)).optional(),
  fileCallSccs: z.array(z.array(z.string().min(1))).default([]),
  compilationUnitsPath: z.string().min(1),
  strategyPath: z.string().min(1),
});

export type ReprojectionFailurePayload = z.infer<typeof ReprojectionFailurePayloadSchema>;

export const AdjudicatorDecisionSchema = z.object({
  selectedOption: z.string().trim().min(1),
  rationale: z.string().trim().min(1),
  tradeOffs: z.array(z.string().trim().min(1)).default([]),
  risks: z.array(z.object({
    description: z.string().trim().min(1),
    mitigation: z.string().trim().min(1),
  })).default([]),
});

export const AdjudicatorSchema = AamfOutputBase.extend({
  outputFiles: z.array(z.string().min(1)).max(0).default([]),
  decision: AdjudicatorDecisionSchema.optional().describe('Required when status is completed. AAMF persists this decision; do not write files.'),
}).refine(result => result.status !== 'completed' || result.decision !== undefined, {
  message: 'Completed adjudication requires a decision',
  path: ['decision'],
});

export const knowledgeBuilderScenario = defineScenario({
  name: 'knowledge-builder',
  description: 'Investigates a legacy codebase and builds a structured knowledge base documenting its architecture, patterns, and behaviors.',
  payloadSchema: z.object({
    dependencySummaryPath: z.string().min(1),
    moduleGroups: z.array(LooseObjectSchema).optional(),
    chunkScope: z.object({
      chunkId: z.string().min(1),
      moduleIds: StringArraySchema,
      files: StringArraySchema,
      crossChunkDependencies: z.array(z.object({
        moduleId: z.string().min(1),
        dependsOn: z.array(z.object({
          moduleId: z.string().min(1),
          chunkId: z.string().min(1),
        })),
      })).optional(),
    }).passthrough().optional(),
    synthesisOnly: z.boolean().optional(),
    architectureOnly: z.boolean().optional(),
    moduleDocs: StringArraySchema.optional(),
  }).passthrough(),
  outputSchema: KnowledgeBuilderSchema,
  artifactPolicy: 'required',
  phases: [2],
  capabilities: capabilities('read', 'search', 'write', 'source-kb'),
  buildContext: ({ payload, helpers }) => {
    const kbDir = helpers.paths.knowledgeBaseDir;
    const chunkScope = helpers.isRecord(payload?.chunkScope) ? payload.chunkScope : undefined;
    const chunkFiles = helpers.getStringArray(chunkScope?.files).filter(file => file.length > 0);
    if (payload?.synthesisOnly === true) {
      const moduleDocs = helpers.getStringArray(payload?.moduleDocs).filter(file => file.length > 0);
      return {
        inputFiles: [...moduleDocs, helpers.paths.dependencySummaryFile],
        outputPath: kbDir,
        agentPayload: { dependencySummaryPath: helpers.paths.dependencySummaryFile },
      };
    }
    if (chunkFiles.length > 0) {
      return {
        inputFiles: [
          ...chunkFiles.map(file => helpers.resolveSourcePath(file)),
          helpers.paths.dependencySummaryFile,
        ],
        outputPath: kbDir,
        agentPayload: { dependencySummaryPath: helpers.paths.dependencySummaryFile },
      };
    }
    return {
      inputFiles: [helpers.config.source.path],
      outputPath: kbDir,
      agentPayload: { dependencySummaryPath: helpers.paths.dependencySummaryFile },
    };
  },
});

export const migrationPlannerScenario = defineScenario({
  name: 'migration-planner',
  description: 'Creates a detailed, ordered migration plan by analyzing the knowledge base and producing task breakdowns for code migration.',
  payloadSchema: z.object({
    executionStrategy: ExecutionStrategySchema,
    dependencySummaryPath: z.string().min(1),
    analysisFiles: PathArraySchema.optional(),
    reprojectionFailure: ReprojectionFailurePayloadSchema.optional(),
  }).passthrough(),
  outputSchema: MigrationPlannerSchema,
  artifactPolicy: 'required',
  phases: [3],
  capabilities: capabilities('read', 'search', 'write', 'source-kb'),
  buildContext: ({ payload, helpers }) => {
    const inputFiles = [
      join(helpers.paths.knowledgeBaseDir, 'index.md'),
      helpers.paths.dependencySummaryFile,
    ];
    if (payload?.reprojectionFailure) {
      const compilationUnitsPath = join(helpers.paths.artifactsPlanningDir, 'compilation-units.json');
      if (existsSync(compilationUnitsPath)) {
        inputFiles.push(compilationUnitsPath);
      }
      if (existsSync(helpers.paths.strategyFile)) {
        inputFiles.push(helpers.paths.strategyFile);
      }
    }
    return {
      inputFiles,
      outputPath: join(helpers.progressDir, 'artifacts', 'planning'),
      agentPayload: {
        executionStrategy: helpers.buildExecutionStrategy(),
        dependencySummaryPath: helpers.paths.dependencySummaryFile,
      },
    };
  },
});

export const adjudicatorScenario = defineScenario({
  name: 'adjudicator',
  description: 'Evaluates competing implementation plans or design decisions and selects the best option.',
  payloadSchema: z.object({
    competingStrategiesFile: z.string().optional(),
    decisionType: z.string().min(1),
    options: LooseObjectSchema.optional(),
  }).passthrough(),
  outputSchema: AdjudicatorSchema,
  artifactPolicy: 'structured-only',
  readOnly: true,
  phases: [3],
  capabilities: capabilities('read', 'search', 'source-kb'),
  buildContext: ({ payload, helpers }) => ({
    inputFiles: typeof payload?.competingStrategiesFile === 'string' && payload.competingStrategiesFile.length > 0
      ? [payload.competingStrategiesFile]
      : [],
    outputPath: helpers.paths.adjudicationResultFile,
    agentPayload: { decisionType: payload?.decisionType ?? 'migration-strategy' },
  }),
});

export const interfaceContractDesignerScenario = defineScenario({
  name: 'interface-contract-designer',
  description: 'Designs and compiles public target-language interface contracts (types, error enums, traits/interfaces, and module paths) for a compilation unit before Phase 4 fan-out.',
  payloadSchema: z.object({
    unit: CompilationUnitPayloadSchema,
    upstreamContracts: z.array(UnitInterfaceContractSchema).default([]),
    upstreamContractFiles: PathArraySchema.optional(),
    unitTasks: z.array(UnitTaskOwnershipSummarySchema).optional(),
    dependencySummaryPath: z.string().min(1),
  }).passthrough(),
  outputSchema: InterfaceContractDesignerSchema,
  artifactPolicy: 'required',
  phases: [3],
  capabilities: capabilities('read', 'search', 'write', 'execute', 'source-kb', 'target-kb'),
  buildContext: ({ payload, helpers }) => {
    const unit = helpers.isRecord(payload?.unit) ? payload.unit : undefined;
    const unitTargetPath = typeof unit?.targetPath === 'string' && unit.targetPath.length > 0
      ? helpers.resolveTargetPath(unit.targetPath)
      : helpers.config.target.outputPath;
    const upstreamContractFiles = helpers.getStringArray(payload?.upstreamContractFiles).filter(f => f.length > 0);
    const unitTasks = Array.isArray(payload?.unitTasks) ? payload.unitTasks : undefined;
    const inputFiles = [
      helpers.paths.strategyFile,
      join(helpers.paths.knowledgeBaseDir, 'index.md'),
      helpers.paths.dependencySummaryFile,
      ...upstreamContractFiles,
    ];
    if (existsSync(helpers.paths.adjudicationResultFile)) {
      inputFiles.push(helpers.paths.adjudicationResultFile);
    }
    return {
      inputFiles,
      outputPath: unitTargetPath,
      agentPayload: {
        dependencySummaryPath: helpers.paths.dependencySummaryFile,
        upstreamContracts: Array.isArray(payload?.upstreamContracts) ? payload.upstreamContracts : [],
        ...(upstreamContractFiles.length > 0 ? { upstreamContractFiles } : {}),
        ...(unitTasks && unitTasks.length > 0 ? { unitTasks } : {}),
      },
    };
  },
});
