import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  'final-parity-checker': ['fixes'],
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
      expect(prompt.instructions).not.toMatch(/\{\{|\}\}/);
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
    expect(body).toMatch(/lib\.rs.*mod\.rs/i);
    expect(body).not.toMatch(/single C file with 20 functions may become multiple Rust modules/i);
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
});
