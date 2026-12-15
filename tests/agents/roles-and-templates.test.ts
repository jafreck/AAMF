import { readFile, readdir } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  AGENT_ROLES,
  ArchitectOutputSchema,
  AuditorOutputSchema,
  ImplementerOutputSchema,
  PromptAssembler,
  ROLE_OUTPUT_SCHEMAS,
  ROLE_REGISTRY,
  ResolverOutputSchema,
  RemediationPlanSchema,
  Stage5DisputeAdjudicationSchema,
  MISSING_BLOCK_ERROR,
  defaultTemplateRoot,
  parseOutputWithSchema,
  parseRoleOutput,
  renderSchemaSummary,
  renderSchemaSummaryForZod,
  resolveTemplatePath,
  roleHasCapability,
} from '../../src/agents/index.js';
import { parseMigrationSpec } from '../../src/spec/loader.js';
import type { AgentRole } from '../../src/spec/contracts.js';

describe('roles, templates, and schemas', () => {
  it('registers all 7 roles with expected stages, tiers, read-only flags, and sandbox profiles', () => {
    expect(AGENT_ROLES).toEqual([
      'architect',
      'implementer',
      'auditor',
      'resolver',
      'e2e-tester',
      'doc-writer',
      'refactorer',
    ]);

    expect(ROLE_REGISTRY.architect).toMatchObject({
      stage: 1,
      stages: [1, 4, 5],
      defaultTier: 'frontier',
      readOnly: true,
      sandboxProfile: 'online-agent',
    });
    expect(roleHasCapability('architect', 'source-kb')).toBe(true);
    expect(roleHasCapability('architect', 'target-kb')).toBe(true);
    expect(ROLE_REGISTRY.implementer).toMatchObject({
      stage: 3,
      defaultTier: 'balanced',
      readOnly: false,
      sandboxProfile: 'online-agent',
    });
    expect(ROLE_REGISTRY.auditor).toMatchObject({
      stage: 3,
      stages: [3, 4, 5],
      defaultTier: 'balanced',
      readOnly: true,
      sandboxProfile: 'online-agent',
    });
    expect(ROLE_REGISTRY.resolver).toMatchObject({
      stage: 3,
      stages: [3, 4, 5],
      defaultTier: 'frontier',
      readOnly: false,
      sandboxProfile: 'online-agent',
    });
    expect(ROLE_REGISTRY['e2e-tester']).toMatchObject({
      stage: 5,
      stages: [5],
      defaultTier: 'balanced',
      readOnly: false,
      sandboxProfile: 'online-agent',
    });
    expect(ROLE_REGISTRY['doc-writer']).toMatchObject({
      stage: 5,
      stages: [5],
      defaultTier: 'fast',
      readOnly: false,
      sandboxProfile: 'online-agent',
    });
    expect(ROLE_REGISTRY.refactorer).toMatchObject({
      stage: 5,
      stages: [5],
      defaultTier: 'balanced',
      readOnly: false,
      sandboxProfile: 'online-agent',
    });

    // Read-only roles never hold write or execute capabilities
    for (const role of AGENT_ROLES) {
      if (ROLE_REGISTRY[role].readOnly) {
        expect(roleHasCapability(role, 'write')).toBe(false);
        expect(roleHasCapability(role, 'execute')).toBe(false);
      } else {
        expect(roleHasCapability(role, 'write')).toBe(true);
      }
    }
  });

  it('ships exactly 7 concise templates in agents/templates/ with no front matter, manual schemas, or forbidden instructions', async () => {
    const files = (await readdir(defaultTemplateRoot())).filter((f) => f.endsWith('.md')).sort();
    expect(files).toEqual(AGENT_ROLES.map((r) => `${r}.md`).sort());

    for (const role of AGENT_ROLES) {
      const content = await readFile(resolveTemplatePath(role), 'utf-8');
      const lines = content.split(/\r?\n/);

      expect(lines.length, `${role}.md should be concise (<= 90 lines)`).toBeLessThanOrEqual(90);
      expect(lines.length, `${role}.md should be substantive (>= 25 lines)`).toBeGreaterThanOrEqual(25);

      // No YAML front matter
      expect(content, `${role}.md must not contain YAML front matter`).not.toMatch(/^---\r?\n/);
      // No manual Output Schema section
      expect(content, `${role}.md must not include manual ## Output Schema`).not.toMatch(
        /^##\s+Output Schema\b/im,
      );
      // No instructions to invoke Git, checkpoints, or other agents
      expect(content, `${role}.md must not instruct calling git`).not.toMatch(
        /\bgit\s+(?:add|commit|checkout|switch|push|pull|rebase|reset|merge|status|diff)\b/i,
      );
      expect(content, `${role}.md must not mention checkpoints`).not.toMatch(/\bcheckpoint/i);
      expect(content, `${role}.md must not instruct invoking other agents`).not.toMatch(
        /\b(?:copilot|claude)\s+--agent\b|\bsub-?agent\b|\binvoke\s+(?:the\s+)?(?:auditor|resolver|implementer|architect)\b/i,
      );
      // Must instruct emitting aamf-json
      expect(content).toContain('aamf-json');
      // Shared role templates must stay language-agnostic (language-specific hints belong in Language Packs)
      expect(content, `${role}.md must remain language-agnostic`).not.toMatch(
        /\b(?:Rust|safe-Rust|Cargo\.toml|src\/lib\.rs|src\/main\.rs|index\.ts|todo!\(\)|HashMap|Arc::|Box::|malloc|sizeof)\b/,
      );
    }

    const auditorTemplate = await readFile(resolveTemplatePath('auditor'), 'utf-8');
    expect(auditorTemplate).toContain('close it as invalid');
    expect(auditorTemplate).toContain('workspace-root non-code assets');
    expect(auditorTemplate).toContain('internal buffer slack');
    expect(auditorTemplate).toContain('OS-level syscalls');
    expect(auditorTemplate).toContain('policy-compliant target standard-library semantics');
    expect(auditorTemplate).toContain('unwired-integration');
    expect(auditorTemplate).toContain('missing-export');
  });

  it.each(AGENT_ROLES)('renders a deterministic JSON Schema summary for %s', (role: AgentRole) => {
    expect(ROLE_OUTPUT_SCHEMAS[role]).toBeDefined();
    const first = renderSchemaSummary(role);
    const second = renderSchemaSummary(role);
    expect(first).toBe(second);
    expect(first).toContain('## Output Schema (Required)');
    expect(first).toContain('```json');

    const jsonMatch = first.match(/```json\n([\s\S]*?)\n```/);
    expect(jsonMatch?.[1]).toBeDefined();
    const parsed = JSON.parse(jsonMatch![1]!) as { type?: string; properties?: Record<string, unknown> };
    expect(parsed.type).toBe('object');
    expect(parsed.properties).toBeDefined();
    expect(Object.hasOwn(parsed.properties!, 'status')).toBe(true);
    expect(Object.hasOwn(parsed.properties!, 'summary')).toBe(true);
  });

  it('validates wiringDelta and apiChangeRequest on implementer and resolver and submoduleSplits on architect', () => {
    const implParsed = ImplementerOutputSchema.safeParse({
      status: 'completed',
      summary: 'Implemented codec module with unit tests',
      taskId: 'task-codec-1',
      implementedFiles: ['crates/core/src/codec.rs'],
      testFiles: ['crates/core/src/codec.rs'],
      dischargedPlaceholders: ['codec::decode_frame'],
      outputFiles: ['crates/core/src/codec.rs'],
      wiringDelta: {
        modules: ['codec'],
        exports: ['pub use codec::decode_frame;'],
        manifestDeps: { crc32fast: '1.4' },
      },
      apiChangeRequest: {
        targetUnit: 'core',
        kind: 'additive',
        reason: 'Need shared registry handle for dynamic lookup',
        proposedApi: 'Expose weak registry accessor on Api facade',
      },
    });
    expect(implParsed.success).toBe(true);

    const resolverParsed = ResolverOutputSchema.safeParse({
      status: 'completed',
      summary: 'Fixed boundary overflow in decode_frame',
      resolvedFindingIds: ['parity:src/codec:decode_frame'],
      modifiedFiles: ['crates/core/src/codec.rs'],
      outputFiles: ['crates/core/src/codec.rs'],
      wiringDelta: {
        exports: ['pub use codec::CodecError;'],
      },
    });
    expect(resolverParsed.success).toBe(true);

    const archWithSplits = ArchitectOutputSchema.safeParse({
      status: 'completed',
      summary: 'Architecture with submodule splits for giant interpreter',
      outputFiles: [],
      units: [
        { id: 'vm', name: 'VM', targetPath: 'crates/vm', sourceFiles: ['src/vdbe.c'], dependsOn: [] },
      ],
      patterns: '# Patterns',
      submoduleSplits: {
        'src/vdbe.c': [
          { name: 'dispatch', targetPath: 'crates/vm/src/vdbe_dispatch.rs', startLine: 1, endLine: 2500, symbols: ['sqlite3VdbeExec'] },
          { targetPath: 'crates/vm/src/vdbe_tail.rs', startLine: 2501, endLine: 5000 },
        ],
      },
    });
    expect(archWithSplits.success).toBe(true);
  });

  it('enforces positive coverage evidence and finding severity invariants on AuditorOutputSchema', () => {
    // Empty coverage cannot pass
    const emptyCoveragePass = AuditorOutputSchema.safeParse({
      status: 'completed',
      summary: 'Looks fine',
      passed: true,
      coverage: { checkedFiles: [], checkedSymbols: [] },
      findings: [],
    });
    expect(emptyCoveragePass.success).toBe(false);

    // Critical or major findings cannot pass
    const criticalFindingPass = AuditorOutputSchema.safeParse({
      status: 'completed',
      summary: 'Passed despite critical issue',
      passed: true,
      coverage: { checkedFiles: ['src/codec.rs'], checkedSymbols: ['decode_frame'] },
      findings: [
        {
          id: 'parity:src/codec.rs:decode_frame',
          severity: 'critical',
          category: 'parity',
          message: 'Missing CRC check',
        },
      ],
    });
    expect(criticalFindingPass.success).toBe(false);

    // Non-empty coverage with zero critical/major findings passes
    const validPass = AuditorOutputSchema.safeParse({
      status: 'completed',
      summary: 'Verified decode_frame parity',
      passed: true,
      coverage: { checkedFiles: ['src/codec.rs'], checkedSymbols: ['decode_frame'] },
      findings: [
        {
          id: 'style:src/codec.rs:decode_frame',
          severity: 'minor',
          category: 'style',
          message: 'Could simplify match arm',
        },
      ],
    });
    expect(validPass.success).toBe(true);

    // Failing audit with findings is valid
    const validFail = AuditorOutputSchema.safeParse({
      status: 'completed',
      summary: 'Found parity defect in decode_frame',
      passed: false,
      coverage: { checkedFiles: ['src/codec.rs'], checkedSymbols: ['decode_frame'] },
      findings: [
        {
          id: 'parity:src/codec.rs:decode_frame',
          severity: 'major',
          category: 'parity',
          message: 'Empty buffer edge case panics instead of returning error',
          filePath: 'src/codec.rs',
          line: 42,
          suggestedFix: 'Return CodecError::EmptyInput on empty slice',
        },
      ],
    });
    expect(validFail.success).toBe(true);
  });

  it('extracts and validates fenced aamf-json blocks via parseRoleOutput', () => {
    const raw = [
      'Here is an aborted partial block:',
      '```aamf-json',
      '{"status": "completed", "summary": "cut off',
      'Now the complete final block:',
      '```aamf-json',
      JSON.stringify({
        status: 'completed',
        summary: 'Implemented parser',
        taskId: 'task-1',
        implementedFiles: ['src/parser.ts'],
        testFiles: ['tests/parser.test.ts'],
        outputFiles: ['src/parser.ts', 'tests/parser.test.ts'],
      }),
      '```',
    ].join('\n');

    const ok = parseRoleOutput('implementer', raw);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.data.taskId).toBe('task-1');
      expect(ok.data.implementedFiles).toEqual(['src/parser.ts']);
    }

    const missing = parseRoleOutput('implementer', 'No fenced block here');
    expect(missing).toEqual({ ok: false, error: MISSING_BLOCK_ERROR });

    const malformed = parseRoleOutput('implementer', '```aamf-json\n{bad json\n```');
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.error).toContain('malformed JSON');
    }

    const schemaErr = parseRoleOutput(
      'implementer',
      '```aamf-json\n{"status":"completed","summary":"Missing taskId"}\n```',
    );
    expect(schemaErr.ok).toBe(false);
    if (!schemaErr.ok) {
      expect(schemaErr.error).toContain('schema validation failed');
    }
  });

  it('validates RemediationPlanSchema, Stage5DisputeAdjudicationSchema, parseOutputWithSchema, and PromptAssembler outputSchema caching', async () => {
    const validPlan = {
      status: 'completed' as const,
      summary: 'Grouped 3 findings into 1 work package and collapsed 1 duplicate',
      outputFiles: [],
      notes: 'Prioritized shared lock seam',
      duplicates: [
        { duplicateId: 'f-dup', canonicalId: 'f-1', reason: 'Same missing lock release across shards' },
      ],
      packages: [
        {
          id: 'wp-1',
          title: 'Unify lock guard seam',
          findingIds: ['f-1', 'f-2'],
          targetUnits: ['core', 'engine'],
          affectedPaths: ['crates/core/src/lock.rs', 'crates/engine/src/host.rs'],
          dependsOn: [],
          designBrief: 'Refactor shared lock trait to own guard drop semantics.',
          antiPatterns: ['Do not snapshot lock state at each callsite'],
          verificationHint: 'Run workspace build and tests.',
        },
      ],
    };

    expect(RemediationPlanSchema.safeParse(validPlan).success).toBe(true);
    // Tolerates legacy 'ok' status as well
    expect(RemediationPlanSchema.safeParse({ ...validPlan, status: 'ok' }).success).toBe(true);
    // Allows packages: [] when disputedFindings is non-empty
    expect(
      RemediationPlanSchema.safeParse({
        status: 'completed',
        summary: 'All findings disputed with evidence',
        outputFiles: [],
        packages: [],
        disputedFindings: [
          {
            findingId: 'f-1',
            reason: 'already-fixed',
            evidence: 'Verified symbol is exported at crates/core/src/lib.rs:10',
            citedFiles: ['crates/core/src/lib.rs'],
          },
        ],
      }).success,
    ).toBe(true);
    // Rejects non-empty outputFiles (read-only role) and empty packages + empty disputes
    expect(
      RemediationPlanSchema.safeParse({ ...validPlan, outputFiles: ['a.rs'] }).success,
    ).toBe(false);
    expect(
      RemediationPlanSchema.safeParse({ ...validPlan, packages: [] }).success,
    ).toBe(false);

    // Stage5DisputeAdjudicationSchema requires non-empty coverage and verdicts
    expect(
      Stage5DisputeAdjudicationSchema.safeParse({
        status: 'completed',
        summary: 'Adjudicated disputed finding',
        outputFiles: [],
        coverage: { checkedFiles: ['crates/core/src/lib.rs'], checkedSymbols: ['foo'] },
        verdicts: [{ findingId: 'f-1', decision: 'dismissed', rationale: 'Export verified on disk' }],
      }).success,
    ).toBe(true);
    expect(
      Stage5DisputeAdjudicationSchema.safeParse({
        status: 'completed',
        summary: 'Missing coverage',
        outputFiles: [],
        coverage: { checkedFiles: [], checkedSymbols: [] },
        verdicts: [{ findingId: 'f-1', decision: 'dismissed', rationale: 'Empty coverage' }],
      }).success,
    ).toBe(false);

    const parsed = parseOutputWithSchema(
      'architect',
      `\`\`\`aamf-json\n${JSON.stringify(validPlan)}\n\`\`\``,
      RemediationPlanSchema,
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.data.packages[0]?.id).toBe('wp-1');
    }

    const renderedCustom = renderSchemaSummaryForZod(RemediationPlanSchema);
    expect(renderedCustom).toBe(renderSchemaSummaryForZod(RemediationPlanSchema));
    expect(renderedCustom).toContain('"packages"');
    expect(renderedCustom).toContain('"designBrief"');

    const spec = parseMigrationSpec({
      projectName: 'schema-override-test',
      source: { path: '/tmp/src', language: 'c' },
      target: { outputPath: '/tmp/out', language: 'rust' },
      pipeline: { stateDir: '/tmp/state' },
    });
    const assembler = new PromptAssembler(spec);
    const defaultPrompt = await assembler.assemble({ role: 'architect' });
    const overridePrompt = await assembler.assemble({
      role: 'architect',
      outputSchema: { key: 'stage-remediation-plan', schema: RemediationPlanSchema },
    });
    const overridePromptAgain = await assembler.assemble({
      role: 'architect',
      outputSchema: { key: 'stage-remediation-plan', schema: RemediationPlanSchema },
    });
    // Override key named 'default' must NOT collide with default schema, and distinct schema with same key must NOT return stale cache
    const defaultKeyOverridePrompt = await assembler.assemble({
      role: 'architect',
      outputSchema: { key: 'default', schema: RemediationPlanSchema },
    });
    const swappedSchemaPrompt = await assembler.assemble({
      role: 'architect',
      outputSchema: { key: 'stage-remediation-plan', schema: ResolverOutputSchema },
    });

    expect(defaultPrompt.layer1Sha256).not.toBe(overridePrompt.layer1Sha256);
    expect(overridePrompt.layer1Sha256).toBe(overridePromptAgain.layer1Sha256);
    expect(defaultKeyOverridePrompt.layer1Sha256).toBe(overridePrompt.layer1Sha256);
    expect(swappedSchemaPrompt.layer1Sha256).not.toBe(overridePrompt.layer1Sha256);
    expect(swappedSchemaPrompt.systemPrefix).toContain('"resolvedFindingIds"');
    expect(defaultPrompt.systemPrefix).toContain('"ownershipSketch"');
    expect(overridePrompt.systemPrefix).toContain('"designBrief"');
    expect(overridePrompt.systemPrefix).not.toContain('"ownershipSketch"');
  });

  it('validates ResolverOutputSchema blockedFindings and GateFindingSchema repairPaths', () => {
    const defaultBlocked = ResolverOutputSchema.safeParse({
      status: 'completed',
      summary: 'Fixed local bug',
      resolvedFindingIds: ['f1'],
      unresolvedFindingIds: ['f2'],
    });
    expect(defaultBlocked.success).toBe(true);
    if (defaultBlocked.success) {
      expect(defaultBlocked.data.blockedFindings).toEqual([]);
    }

    const withBlocked = ResolverOutputSchema.safeParse({
      status: 'failed',
      summary: 'Requires sibling-owned engine edits',
      unresolvedFindingIds: ['8ea5811070ca'],
      blockedFindings: [
        {
          findingId: '8ea5811070ca',
          reason: 'ownership',
          requiredPaths: ['crates/sqlite-engine/src/runtime/catalog.rs'],
          note: 'Live CompileHost implementation is in sibling-owned engine crate',
        },
      ],
    });
    expect(withBlocked.success).toBe(true);
    if (withBlocked.success) {
      expect(withBlocked.data.blockedFindings).toHaveLength(1);
      expect(withBlocked.data.blockedFindings[0]?.reason).toBe('ownership');
    }

    const invalidReason = ResolverOutputSchema.safeParse({
      status: 'failed',
      summary: 'bad reason',
      blockedFindings: [{ findingId: 'f1', reason: 'unknown-reason', requiredPaths: ['a.rs'] }],
    });
    expect(invalidReason.success).toBe(false);

    const auditWithRepairPaths = AuditorOutputSchema.safeParse({
      status: 'completed',
      summary: 'Found unwired CompileHost hook',
      passed: false,
      coverage: { checkedFiles: ['crates/compiler/src/pragma.rs'], checkedSymbols: ['lower_pragma'] },
      findings: [
        {
          id: 'unwired-integration:crates/compiler/src/pragma.rs:busy_timeout',
          severity: 'critical',
          category: 'unwired-integration',
          filePath: 'crates/compiler/src/pragma.rs',
          line: 506,
          repairPaths: ['crates/engine/src/runtime/catalog.rs'],
          message: 'ConnectionRuntime inherits error default for busy_timeout',
        },
      ],
    });
    expect(auditWithRepairPaths.success).toBe(true);
  });
});
