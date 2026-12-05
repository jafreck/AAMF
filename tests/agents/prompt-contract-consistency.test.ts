import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  ACTIVE_AGENT_NAMES,
  AGENT_CONTEXT_SCHEMAS,
  AGENT_REGISTRY,
  hasScenarioCapability,
  type AgentName,
} from '../../src/agents/registry.js';
import {
  MAX_SCENARIO_PROMPT_BYTES,
  ScenarioPromptCatalog,
  clearScenarioPromptCatalogCache,
} from '../../src/agents/prompt-catalog.js';
import { MigrationConfigSchema, buildPromptCatalogVars } from '../../src/config/schema.js';
import {
  PHASE4_EXCLUDED_LORE_TOOLS,
  PHASE4_SLIM_LORE_SCENARIOS,
} from '../../src/core/copilot-backend.js';
import {
  projectClustersToTasks,
  projectEmptySymbolTasks,
} from '../../src/core/task-projector.js';
import { buildEpochTaskBranch } from '../../src/flow/steps/phase4-substeps.js';
import { MAX_PHASE } from '../../src/flow/phases.js';

interface JsonSchemaObject {
  type?: string;
  properties?: Record<string, JsonSchemaObject>;
}

/**
 * Custom fields read from `result.extensions.structuredOutput` by runtime steps.
 * Every field listed here MUST be explicitly advertised in the scenario's
 * `outputJsonSchema.properties` so the model sees it in `## Output Schema (Required)`.
 */
const RUNTIME_CONSUMED_OUTPUT_FIELDS: Partial<Record<AgentName, readonly string[]>> = {
  adjudicator: ['decision'],
  'interface-contract-designer': ['contracts', 'errorTypes'],
  'parity-verifier': ['parity', 'issues'],
  'parity-failure-resolver': ['scopeReduced', 'strategyApplied', 'failureType', 'attempts'],
  'final-parity-checker': ['fixes', 'coverage'],
  'e2e-test-crafter': ['suites'],
  'idiomatic-reviewer': ['issues'],
  'idiomatic-planner': ['tasks'],
};

function stripOutputSchemaSection(instructions: string): string {
  const idx = instructions.indexOf('## Output Schema (Required)');
  return idx === -1 ? instructions : instructions.slice(0, idx);
}

function extractEmbeddedOutputSchema(instructions: string): JsonSchemaObject | undefined {
  const match = instructions.match(/^## Output Schema \(Required\)\s*\n\n```json\n([\s\S]*?)```\s*$/m);
  return match ? (JSON.parse(match[1]!) as JsonSchemaObject) : undefined;
}

function extractPayloadPaths(text: string): string[] {
  const matches = new Set<string>();
  const regex = /\bpayload\.([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match[1]) matches.add(match[1]);
  }
  return [...matches].sort();
}

function hasNestedSchemaProperty(
  schema: JsonSchemaObject | undefined,
  dotPath: string,
): boolean {
  let current = schema;
  for (const segment of dotPath.split('.')) {
    if (!current?.properties || !Object.hasOwn(current.properties, segment)) {
      return false;
    }
    current = current.properties[segment];
  }
  return true;
}

describe('Prompt ↔ contract static consistency', () => {
  let catalog: ScenarioPromptCatalog;

  beforeEach(async () => {
    clearScenarioPromptCatalogCache();
    catalog = await ScenarioPromptCatalog.load({ vars: { loreEnabled: 'true' } });
  });

  afterEach(() => {
    clearScenarioPromptCatalogCache();
  });

  it.each(ACTIVE_AGENT_NAMES)(
    '%s has no removed artifacts, wrong JSON keys, or unresolved directives',
    (agent) => {
      const prompt = catalog.get(agent);
      const body = stripOutputSchemaSection(prompt.instructions);

      expect(prompt.byteLength).toBeLessThanOrEqual(MAX_SCENARIO_PROMPT_BYTES);
      expect(body).not.toMatch(/\{\{|\}\}/);
      expect(prompt.instructions).not.toMatch(/\{\{/);
      expect(prompt.instructions).toContain('## Output Format');
      expect(prompt.instructions).toContain('## Output Schema (Required)');

      expect(body).not.toMatch(/impact-assessment\.md/i);
      expect(body).not.toMatch(/\bimpact-assessor\b/i);
      expect(body).not.toMatch(/\bagentPayload\b/);
    },
  );

  it('keeps parity-failure-resolver context paths aligned with ContextBuilder payload', () => {
    const body = stripOutputSchemaSection(catalog.get('parity-failure-resolver').instructions);

    expect(body).toContain('payload.remediationContext.parityIssues');
    expect(body).toContain('payload.remediationContext.priorAttempts');
    expect(extractPayloadPaths(body)).toEqual(
      expect.arrayContaining([
        'sourceFiles',
        'targetFiles',
        'taskScope',
        'remediationContext.parityIssues',
        'remediationContext.priorAttempts',
      ]),
    );
  });

  it('keeps migration-planner phase and step numbering aligned with Phase 3 / Phase 4', () => {
    const body = stripOutputSchemaSection(catalog.get('migration-planner').instructions);

    expect(AGENT_REGISTRY['migration-planner'].phases).toEqual([3]);
    expect(body).toContain('Phase 3');
    expect(body).toContain('Step 3a');
    expect(body).toContain('Step 3b');
    expect(body).toContain('Phase 4 `code-migrator`');

    expect(body).not.toMatch(/\bStep\s+4[ab]\b/i);
    expect(body).not.toMatch(/\bPhase\s+4\s+is\s+split\b/i);
    expect(body).not.toMatch(/\bPhase\s+5\s+code-migrator\b/i);
  });

  it.each(ACTIVE_AGENT_NAMES)(
    '%s only references valid pipeline phase numbers',
    (agent) => {
      const body = stripOutputSchemaSection(catalog.get(agent).instructions);
      const phaseMatches = [...body.matchAll(/\bPhase\s+(\d+)\b/g)];
      for (const match of phaseMatches) {
        const phaseNum = Number(match[1]);
        expect(phaseNum).toBeGreaterThanOrEqual(0);
        expect(phaseNum).toBeLessThanOrEqual(MAX_PHASE);
      }
    },
  );

  it.each(ACTIVE_AGENT_NAMES)(
    '%s only references payload.<field> paths declared in AGENT_CONTEXT_SCHEMAS',
    (agent) => {
      const body = stripOutputSchemaSection(catalog.get(agent).instructions);
      const referencedPaths = extractPayloadPaths(body);
      if (referencedPaths.length === 0) return;

      const contextJsonSchema = z.toJSONSchema(AGENT_CONTEXT_SCHEMAS[agent], {
        io: 'input',
      }) as JsonSchemaObject;
      const payloadSchema = contextJsonSchema.properties?.payload;

      for (const path of referencedPaths) {
        expect(
          hasNestedSchemaProperty(payloadSchema, path),
          `${agent} template references "payload.${path}" which is not declared in AGENT_CONTEXT_SCHEMAS['${agent}'].payload`,
        ).toBe(true);
      }
    },
  );

  it.each(
    Object.entries(RUNTIME_CONSUMED_OUTPUT_FIELDS) as Array<[AgentName, readonly string[]]>,
  )(
    '%s declares all runtime-consumed structuredOutput fields in outputJsonSchema',
    (agent, fields) => {
      const registrySchema = AGENT_REGISTRY[agent].outputJsonSchema as JsonSchemaObject;
      const embeddedSchema = extractEmbeddedOutputSchema(catalog.get(agent).instructions);

      expect(registrySchema.properties).toBeDefined();
      expect(embeddedSchema?.properties).toBeDefined();

      for (const field of fields) {
        expect(
          Object.hasOwn(registrySchema.properties!, field),
          `AGENT_REGISTRY['${agent}'].outputJsonSchema.properties must declare "${field}"`,
        ).toBe(true);
        expect(
          Object.hasOwn(embeddedSchema!.properties!, field),
          `Compiled prompt for "${agent}" must advertise "${field}" in Output Schema`,
        ).toBe(true);
      }
    },
  );

  it.each(ACTIVE_AGENT_NAMES.filter(agent => !hasScenarioCapability(agent, 'write')))(
    'read-only scenario %s does not instruct writing markdown report files',
    (agent) => {
      const body = stripOutputSchemaSection(catalog.get(agent).instructions);

      expect(AGENT_REGISTRY[agent].artifactPolicy).toBe('structured-only');
      expect(body).toMatch(/Do NOT write any markdown|Do not create or modify files/i);

      expect(body).not.toMatch(/Write each section of the report/i);
      expect(body).not.toMatch(/\b(?:Write|Create|Save)\s+(?:a|the)\s+markdown\s+report\b/i);
    },
  );

  it.each(ACTIVE_AGENT_NAMES.filter(agent => !hasScenarioCapability(agent, 'execute')))(
    'non-executing scenario %s does not require running bash, build, or test commands',
    (agent) => {
      const body = stripOutputSchemaSection(catalog.get(agent).instructions);

      expect(body).not.toMatch(/^\s*-\s+\*\*bash\*\*:/im);
      expect(body).not.toMatch(/\bRun the project's test command\b/i);
      expect(body).not.toMatch(/\bRun build\/compile commands\b/i);
      expect(body).not.toMatch(/\bRun the full test suite\b/i);
      expect(body).not.toMatch(/\bRun any available linter or type-checker\b/i);
    },
  );

  it('keeps code-migrator Phase 4 write-ownership contract aligned with payload.targetFiles', () => {
    const body = stripOutputSchemaSection(catalog.get('code-migrator').instructions);

    expect(body).toContain('payload.targetFiles');
    expect(body).toContain('interface-contracts.md');
    expect(body).toContain('buildProfiles');
    expect(body).toContain('nonCodeAssets');
    expect(body).toMatch(/Phase 7/);
    expect(body).toMatch(/shared root files/i);
    expect(body).not.toMatch(/single C file with 20 functions may become multiple Rust modules/i);
  });

  it('keeps raw scenario templates free of hardcoded language-specific guidance and injects target conventions exclusively from the active Language Pack', async () => {
    const templateDir = fileURLToPath(new URL('../../agents/templates/', import.meta.url));
    const entries = (await readdir(templateDir)).filter(f => f.endsWith('.md'));
    const forbiddenHardcodedPatterns = [
      /\bCargo\.toml\b/i,
      /\blib\.rs\b/i,
      /\bmod\.rs\b/i,
      /\b\.csproj\b/i,
      /\bgo\.mod\b/i,
      /\b__init__\.py\b/i,
      /\bpytest\b/i,
      /\bvitest\b/i,
      /\bcargo\s+(?:fmt|test)\b/i,
      /\bzstd\b/i,
      /\blibc::/i,
      /\*const c_char|\*mut c_char|\bc_int\b/i,
      /\b#\[macro_export\]/i,
      /\btodo!\(\)|\bunimplemented!\(\)/i,
    ];

    for (const file of entries) {
      const raw = await readFile(join(templateDir, file), 'utf-8');
      for (const pattern of forbiddenHardcodedPatterns) {
        expect(
          raw,
          `Raw template "${file}" must stay language-agnostic (move language-specific rules to src/languages/metadata.ts); matched ${pattern}`,
        ).not.toMatch(pattern);
      }
    }

    // Compiled Rust prompts pull Rust pack rules (and not Python/Go/TS rules)
    const rustCfg = MigrationConfigSchema.parse({
      projectName: 'rust-check',
      source: { path: './src', language: 'c' },
      target: { language: 'rust', outputPath: './out' },
    });
    const rustCatalog = await ScenarioPromptCatalog.load({ vars: buildPromptCatalogVars(rustCfg) });
    expect(rustCatalog.get('code-migrator').instructions).toContain('`Cargo.toml`');
    expect(rustCatalog.get('code-migrator').instructions).toContain('`src/lib.rs`');
    expect(rustCatalog.get('test-writer').instructions).toContain('#[cfg(test)]');
    expect(rustCatalog.get('test-writer').instructions).not.toContain('test_*.py');
    expect(rustCatalog.get('interface-contract-designer').instructions).toContain('`src/lib/...`');
    expect(rustCatalog.get('final-parity-checker').instructions).toContain('`todo!()`');

    // Compiled Python prompts pull Python pack rules (and not Rust rules)
    const pyCfg = MigrationConfigSchema.parse({
      projectName: 'py-check',
      source: { path: './src', language: 'java' },
      target: { language: 'python', outputPath: './out' },
    });
    const pyCatalog = await ScenarioPromptCatalog.load({ vars: buildPromptCatalogVars(pyCfg) });
    expect(pyCatalog.get('code-migrator').instructions).toContain('`pyproject.toml`');
    expect(pyCatalog.get('code-migrator').instructions).toContain('`__init__.py`');
    expect(pyCatalog.get('code-migrator').instructions).not.toContain('Cargo.toml');
    expect(pyCatalog.get('test-writer').instructions).toContain('test_*.py');
    expect(pyCatalog.get('test-writer').instructions).not.toContain('#[cfg(test)]');
    expect(pyCatalog.get('interface-contract-designer').instructions).toContain('`raise NotImplementedError`');
  });

  it('references interface-contracts.md in parity-verifier and profiles/assets in planners', () => {
    expect(stripOutputSchemaSection(catalog.get('parity-verifier').instructions)).toContain('interface-contracts.md');
    const plannerBody = stripOutputSchemaSection(catalog.get('migration-planner').instructions);
    expect(plannerBody).toContain('buildProfiles');
    expect(plannerBody).toContain('nonCodeAssets');
    const e2eBody = stripOutputSchemaSection(catalog.get('e2e-test-crafter').instructions);
    expect(e2eBody).toContain('buildProfiles');
    expect(e2eBody).toContain('nonCodeAssets');
  });

  it('enforces buildEpochTaskBranch NEVER includes a test-writer node (post-compilation serial test writing)', () => {
    const normalTask = {
      id: 'task-normal',
      name: 'Normal Task',
      sourceFiles: ['src/a.c'],
      targetFiles: ['target/src/a.rs'],
      knowledgeBaseRef: 'mod-a',
      dependencies: [],
      complexity: 'simple' as const,
      description: 'Migrate a.c',
      acceptanceCriteria: ['compiles'],
      parityChecks: ['matches semantics'],
    };
    const stubTask = {
      ...normalTask,
      id: 'task-stubs',
      name: 'SCC [stubs] declarations',
    };

    const normalBranch = buildEpochTaskBranch(normalTask);
    const stubBranch = buildEpochTaskBranch(stubTask);
    const allBranchNodes = [...normalBranch, ...stubBranch];

    expect(normalBranch.length).toBeGreaterThanOrEqual(2);
    expect(stubBranch.length).toBeGreaterThanOrEqual(1);
    for (const node of allBranchNodes) {
      expect(node.id, `sync-epoch parallel branch node ${node.id} must never invoke test-writer`).not.toContain('test-writer');
    }
  });

  it('keeps task-projector parityChecks aligned with parity-verifier behavioral equivalence (never demands identical signatures)', () => {
    const legacySignatureDemand = 'Function signatures preserved across source→target boundary';
    const fileIdToPath = new Map([[1, 'src/codec.c'], [2, 'src/empty.c']]);
    const clusters = [
      {
        id: 'cluster-0',
        symbols: [
          { id: 1, fileId: 1, name: 'compress_block', kind: 'function', startLine: 1, endLine: 60 },
          { id: 2, fileId: 1, name: 'CodecState', kind: 'struct', startLine: 61, endLine: 80 },
        ],
        totalLines: 80,
        dependencies: new Set<string>(),
        sccGroup: undefined,
        isStubs: false,
      },
    ];

    const { tasks } = projectClustersToTasks({
      clusters,
      fileIdToPath,
      sourceRoot: '/src',
      targetLanguage: 'rust',
      outputPath: 'target/src',
      fileToUnit: new Map(),
    });
    const emptyTasks = projectEmptySymbolTasks(
      [{ path: 'src/empty.c' }],
      'rust',
      'target/src',
      '/src',
      new Map(),
    );

    const allTasks = [...tasks, ...emptyTasks];
    expect(allTasks.length).toBeGreaterThanOrEqual(2);
    for (const task of allTasks) {
      expect(task.parityChecks).not.toContain(legacySignatureDemand);
      expect(
        task.parityChecks.some(check => /Function signatures preserved across/i.test(check)),
        `Task ${task.id} parityChecks must not contradict parity-verifier behavioral equivalence`,
      ).toBe(false);
    }

    const parityBody = stripOutputSchemaSection(catalog.get('parity-verifier').instructions);
    expect(parityBody).toMatch(/behavioral equivalence/i);
  });

  it('validates interface-contract-designer payload paths and required contracts/errorTypes output fields', () => {
    const prompt = catalog.get('interface-contract-designer');
    const body = stripOutputSchemaSection(prompt.instructions);

    expect(extractPayloadPaths(body)).toEqual(
      expect.arrayContaining([
        'dependencySummaryPath',
        'unit',
        'unit.id',
        'unit.name',
        'unit.targetPath',
        'unit.sourceFiles',
        'unit.dependsOn',
        'upstreamContracts',
      ]),
    );

    const embeddedSchema = extractEmbeddedOutputSchema(prompt.instructions);
    expect(embeddedSchema?.properties?.contracts).toBeDefined();
    expect(embeddedSchema?.properties?.errorTypes).toBeDefined();
    expect(embeddedSchema?.properties?.designDecisions).toBeDefined();
  });

  it('scopes Phase 4 reachability to task-owned entry points and documents unitContext & contract-aware acceptance criteria', () => {
    const parityBody = stripOutputSchemaSection(catalog.get('parity-verifier').instructions);
    expect(parityBody).toMatch(/Bottom-up migration rule/i);
    expect(parityBody).toMatch(/downstream callers belong to later tasks or upper compilation units/i);
    expect(parityBody).toMatch(/Unmigrated collaborator stubs/i);
    expect(parityBody).toMatch(/Split-file sibling tasks/i);
    expect(parityBody).toMatch(/modifications \(additive or breaking\) to an already-completed upstream compilation unit's API or contract/i);
    expect(parityBody).toMatch(/private or encapsulated internal state on opaque upstream types/i);
    expect(parityBody).toMatch(/Established prior-task representations & target memory management/i);
    expect(parityBody).toMatch(/Target-language memory-safety & concurrency-model trade-offs/i);
    expect(parityBody).toMatch(/Constraint-impossible OS\/platform capabilities/i);
    expect(parityBody).toMatch(/Do not oscillate across recovery rounds/i);
    expect(parityBody).toMatch(/anti-tunnel-vision/i);
    expect(parityBody).toMatch(/pre-resolver vs\. post-resolver unified diff/i);
    expect(parityBody).toMatch(/inspect surrounding callers, state, and invariants via `view`\/`rg`/i);
    expect(parityBody).toMatch(/payload\.priorAttempts/);
    expect(parityBody).toMatch(/payload\.lastResolution/);
    expect(parityBody).toMatch(/unitContext/);
    expect(parityBody).toMatch(/sameFileTasks/);

    const finalParityBody = stripOutputSchemaSection(catalog.get('final-parity-checker').instructions);
    expect(finalParityBody).toMatch(/strategy\.md/);
    expect(finalParityBody).toMatch(/interface-contracts\.md/);
    expect(finalParityBody).toMatch(/targetFiles/);
    expect(finalParityBody).toMatch(/coverage/i);
    expect(finalParityBody).toMatch(/payload\.scope\.scopeId/);
    expect(finalParityBody).toMatch(/payload\.scope\.kind/);
    expect(finalParityBody).toMatch(/empty `fixes: \[\]` array alone does \*\*NOT\*\* pass/i);
    expect(finalParityBody).toMatch(/Preserve blocking \(`"critical"`\/`"major"`\) severity whenever `interface-contracts\.md`, an explicit resource-limit\/capacity contract, or an explicit error specification promises recoverable allocation or resource-exhaustion errors/i);
    expect(finalParityBody).toMatch(/Only demote uncontracted internal allocator-pressure/i);
    expect(finalParityBody).toMatch(/without ignoring genuine newly exposed functional regressions/i);
    expect(finalParityBody).toMatch(/unless new concrete evidence demonstrates an implementable functional regression/i);

    const migratorBody = stripOutputSchemaSection(catalog.get('code-migrator').instructions);
    expect(migratorBody).toMatch(/Target-Platform & Constraint-Impossible Capabilities/i);
    expect(migratorBody).toMatch(/closest idiomatic safe target equivalent/i);

    const resolverBody = stripOutputSchemaSection(catalog.get('parity-failure-resolver').instructions);
    expect(resolverBody).toMatch(/Out-of-scope contract boundaries & unmigrated tasks/i);
    expect(resolverBody).toMatch(/unmigrated Phase 3\.5 scaffold stubs or collaborator types/i);
    expect(resolverBody).toMatch(/private\/encapsulated internals of an already-completed upstream compilation unit/i);
    expect(resolverBody).toMatch(/refactoring shared data structures already established by prior completed tasks/i);
    expect(resolverBody).toMatch(/oscillating verifier demands across `payload\.remediationContext\.priorAttempts`/i);
    expect(resolverBody).toMatch(/strictly unavailable under the migration's declared safety, no-FFI, sandbox, or dependency constraints/i);
    expect(resolverBody).toMatch(/scopeReduced.*true/i);
    expect(resolverBody).toMatch(/already-migrated helper function inside `payload\.targetFiles` or in an already-migrated sibling file within the \*\*same compilation unit\*\*/i);
    expect(resolverBody).toMatch(/cited source\/target excerpts are pre-bundled in the prompt/i);

    const testWriterBody = stripOutputSchemaSection(catalog.get('test-writer').instructions);
    expect(testWriterBody).toMatch(/Targeted verification & unrelated test failures/i);
    expect(testWriterBody).toMatch(/do NOT return `status: "needs-review"` solely because unrelated test files/i);

    const projected = projectClustersToTasks({
      clusters: [{
        id: 'c0',
        symbols: [{ id: 1, name: 'init', kind: 'function', fileId: 1, startLine: 1, endLine: 20 }],
        dependencies: new Set(),
        totalLines: 20,
      }],
      fileIdToPath: new Map([[1, 'src/mod.c']]),
      sourceRoot: '/src',
      targetLanguage: 'rust',
      outputPath: 'target/src',
      fileToUnit: new Map(),
    });
    expect(projected.tasks[0]?.acceptanceCriteria[0]).toMatch(/Observable domain behavior preserved for symbols in scope.*compiled interface contract/i);
  });

  it.each([...PHASE4_SLIM_LORE_SCENARIOS])(
    'Phase 4 scenario %s never references excluded Lore MCP tools',
    (agent) => {
      const body = stripOutputSchemaSection(catalog.get(agent).instructions);
      for (const excludedTool of PHASE4_EXCLUDED_LORE_TOOLS) {
        expect(
          body,
          `Phase 4 scenario "${agent}" must not instruct agents to call excluded Lore tool "${excludedTool}"`,
        ).not.toMatch(new RegExp(`\\b${excludedTool}\\b`));
      }
    },
  );

  it.each(ACTIVE_AGENT_NAMES.filter(agent => !hasScenarioCapability(agent, 'source-kb')))(
    'scenario %s without source-kb capability does not instruct calling aamf-kb',
    (agent) => {
      const body = stripOutputSchemaSection(catalog.get(agent).instructions);
      expect(body).not.toMatch(/\baamf-kb\b(?!-target)/);
    },
  );

  it.each(ACTIVE_AGENT_NAMES.filter(agent => !hasScenarioCapability(agent, 'target-kb')))(
    'scenario %s without target-kb capability does not instruct calling aamf-kb-target',
    (agent) => {
      const body = stripOutputSchemaSection(catalog.get(agent).instructions);
      expect(body).not.toMatch(/\baamf-kb-target\b/);
    },
  );

  it.each(['code-migrator', 'parity-failure-resolver', 'test-writer'] as const)(
    'multi-phase scenario %s scopes skipping view(context.json) conditionally to inlined invocations and keeps disk fallback for non-Phase-4 runs',
    (agent) => {
      const body = stripOutputSchemaSection(catalog.get(agent).instructions);
      expect(body).toMatch(/When an inlined task assignment/i);
      expect(body).toMatch(/When no inline assignment is provided/i);
      expect(body).toMatch(/read `contextPath` from disk/i);
    },
  );

  it('includes a strictly language-agnostic hot-cache Step 4 pre-exit parity self-audit checklist in code-migrator', () => {
    const body = stripOutputSchemaSection(catalog.get('code-migrator').instructions);
    const step4Start = body.indexOf('4. **Self-Verification');
    const step5Start = body.indexOf('5. **Report Results**');
    expect(step4Start).toBeGreaterThan(-1);
    expect(step5Start).toBeGreaterThan(step4Start);

    const step4 = body.slice(step4Start, step5Start);

    // Required behavioral checklist coverage
    expect(step4).toMatch(/Pre-Exit Parity Self-Audit/i);
    expect(step4).toMatch(/taskScope\.symbols/);
    expect(step4).toMatch(/non-hollow/i);
    expect(step4).toMatch(/reachable from task-owned entry points/i);
    expect(step4).toMatch(/empty.*zero.*null/i);
    expect(step4).toMatch(/overflow/i);
    expect(step4).toMatch(/error-propagation/i);
    expect(step4).toMatch(/partial-I\/O|state-rollback/i);
    expect(step4).toMatch(/default configuration\/behavior parity/i);
    expect(step4).toMatch(/buildProfiles/);
    expect(step4).toMatch(/buildProfileHints/);
    expect(step4).toMatch(/payload\.sourceFiles/);
    expect(step4).toMatch(/interface-contracts\.md/);
    expect(step4).toMatch(/payload\.readOnlyContextFiles/);
    expect(step4).toMatch(/fix any gaps immediately before emitting `aamf-json`/i);
    expect(step4).toMatch(/`parity-verifier` remains the authoritative parity gate/i);

    // Strictly language-agnostic: zero source/target language, OS, ISA, or preprocessor-specific names in Step 4
    expect(step4).not.toMatch(
      /\b(rust|cargo|rustc|c\+\+|cpp|golang|python|java|javascript|typescript|csharp|linux|windows|macos|darwin|posix|unix|win32|simd|avx\d*|sse\d*|neon|x86|arm64|gcc|clang|msvc|cmake|ifdef|ifndef|elif|pragma|macro|cfg)\b/i,
    );
    expect(step4).not.toMatch(/#\s*(if|ifdef|ifndef|define|elif|endif|pragma)\b/i);
  });
});
