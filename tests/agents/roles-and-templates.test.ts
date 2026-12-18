import { readFile, readdir } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  AGENT_ROLES,
  ArchitectOutputSchema,
  AuditorOutputSchema,
  ImplementerOutputSchema,
  ROLE_OUTPUT_SCHEMAS,
  ROLE_REGISTRY,
  ResolverOutputSchema,
  MISSING_BLOCK_ERROR,
  defaultTemplateRoot,
  parseRoleOutput,
  renderSchemaSummary,
  resolveTemplatePath,
  roleHasCapability,
} from '../../src/agents/index.js';
import type { AgentRole } from '../../src/spec/contracts.js';

describe('roles, templates, and schemas', () => {
  it('registers all roles with expected stages, tiers, read-only flags, and sandbox profiles', () => {
    expect(AGENT_ROLES).toEqual([
      'architect',
      'implementer',
      'auditor',
      'resolver',
      'e2e-tester',
      'doc-writer',
    ]);

    expect(ROLE_REGISTRY.architect).toMatchObject({
      stage: 1,
      stages: [1],
      defaultTier: 'frontier',
      readOnly: true,
      sandboxProfile: 'online-agent',
    });
    expect(roleHasCapability('architect', 'source-kb')).toBe(true);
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

  it('ships one concise template per role with no front matter, manual schemas, or forbidden instructions', async () => {
    const files = (await readdir(defaultTemplateRoot())).filter((f) => f.endsWith('.md')).sort();
    expect(files).toEqual([...AGENT_ROLES.map((r) => `${r}.md`), 'implementer-recovery.md'].sort());

    for (const role of AGENT_ROLES) {
      const content = await readFile(resolveTemplatePath(role), 'utf-8');
      const lines = content.split(/\r?\n/);

      expect(lines.length, `${role}.md should be concise (<= 90 lines)`).toBeLessThanOrEqual(90);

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
      // Shared role templates must stay language-agnostic (language-specific hints belong in Language Packs)
      expect(content, `${role}.md must remain language-agnostic`).not.toMatch(
        /\b(?:Rust|safe-Rust|Cargo\.toml|src\/lib\.rs|src\/main\.rs|index\.ts|todo!\(\)|HashMap|Arc::|Box::|malloc|sizeof)\b/,
      );
    }

    const auditorTemplate = await readFile(resolveTemplatePath('auditor'), 'utf-8');
    expect(auditorTemplate).toContain('as invalid with concrete evidence');
    expect(auditorTemplate).toContain('internal buffer slack');
    expect(auditorTemplate).toContain('OS-level syscalls');
    expect(auditorTemplate).toContain('policy-compliant target standard-library semantics');
    expect(auditorTemplate).toContain('unwired-integration');
    expect(auditorTemplate).toContain('missing-export');
    expect(auditorTemplate).toContain('true root cause anywhere in the workspace');
    expect(auditorTemplate).toContain('repairPaths');
    expect(auditorTemplate).toContain('sourceRef');
    expect(auditorTemplate).toContain('verdicts');

    const resolverTemplate = await readFile(resolveTemplatePath('resolver'), 'utf-8');
    expect(resolverTemplate).toContain('differential regression test');
  });

  it.each(AGENT_ROLES)('renders a deterministic JSON Schema summary for %s', (role: AgentRole) => {
    expect(ROLE_OUTPUT_SCHEMAS[role]).toBeDefined();
    const first = renderSchemaSummary({ role });
    const second = renderSchemaSummary({ role });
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
      coverage: { checkedFiles: [], checkedSymbols: [] },
      findings: [],
    });
    expect(emptyCoveragePass.success).toBe(false);

    // Critical or major findings cannot pass
    const criticalFindingPass = AuditorOutputSchema.safeParse({
      status: 'completed',
      summary: 'Passed despite critical issue',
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

    // Incomplete verdicts are valid output, not proof of a pass.
    const incompleteVerdictPass = AuditorOutputSchema.safeParse({
      status: 'completed',
      summary: 'Claimed pass despite incomplete verdict',
      coverage: { checkedFiles: ['src/codec.rs'], checkedSymbols: ['decode_frame'] },
      findings: [],
      verdicts: [
        { findingId: 'parity:src/codec.rs:decode_frame', status: 'incomplete', evidence: 'Still fails edge case' },
      ],
    });
    expect(incompleteVerdictPass.success).toBe(true);

    // Valid confirmation output with confirmed-fixed + invalid verdicts and optional sourceRef passes
    const validVerdictsPass = AuditorOutputSchema.safeParse({
      status: 'completed',
      summary: 'Confirmed fixes and closed invalid finding',
      coverage: { checkedFiles: ['src/codec.rs'], checkedSymbols: ['decode_frame'] },
      findings: [
        {
          id: 'style:src/codec.rs:nit',
          severity: 'minor',
          category: 'style',
          sourceRef: 'src/codec.c::decode_frame',
          message: 'Minor doc note',
        },
      ],
      verdicts: [
        { findingId: 'parity:src/codec.rs:decode_frame', status: 'confirmed-fixed', evidence: 'Checked src/codec.rs:42' },
        { findingId: 'parity:src/codec.rs:contested', status: 'invalid', evidence: 'Exported at src/codec.rs::decode_frame' },
      ],
    });
    expect(validVerdictsPass.success).toBe(true);

    // Non-empty coverage with zero critical/major findings passes
    const validPass = AuditorOutputSchema.safeParse({
      status: 'completed',
      summary: 'Verified decode_frame parity',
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

    // Failing audit with major finding and valid repairPaths is valid
    const validFail = AuditorOutputSchema.safeParse({
      status: 'completed',
      summary: 'Found parity defect in decode_frame',
      coverage: { checkedFiles: ['src/codec.rs'], checkedSymbols: ['decode_frame'] },
      findings: [
        {
          id: 'parity:src/codec.rs:decode_frame',
          severity: 'major',
          category: 'parity',
          message: 'Empty buffer edge case panics instead of returning error',
          filePath: 'src/codec.rs',
          repairPaths: ['src/codec.rs'],
          line: 42,
          suggestedFix: 'Return CodecError::EmptyInput on empty slice',
        },
      ],
    });
    expect(validFail.success).toBe(true);

    // Critical finding missing repairPaths is rejected
    const missingRepairCritical = AuditorOutputSchema.safeParse({
      status: 'completed',
      summary: 'Critical finding without repairPaths',
      coverage: { checkedFiles: ['src/codec.rs'], checkedSymbols: ['decode_frame'] },
      findings: [
        {
          id: 'parity:src/codec.rs:crc',
          severity: 'critical',
          category: 'parity',
          filePath: 'src/codec.rs',
          message: 'Missing CRC check',
        },
      ],
    });
    expect(missingRepairCritical.success).toBe(false);

    // Major finding with empty repairPaths is rejected
    const emptyRepairMajor = AuditorOutputSchema.safeParse({
      status: 'completed',
      summary: 'Major finding with empty repairPaths',
      coverage: { checkedFiles: ['src/codec.rs'], checkedSymbols: ['decode_frame'] },
      findings: [
        {
          id: 'parity:src/codec.rs:empty',
          severity: 'major',
          category: 'parity',
          filePath: 'src/codec.rs',
          repairPaths: [],
          message: 'Missing edge case',
        },
      ],
    });
    expect(emptyRepairMajor.success).toBe(false);

    // Critical finding pointing repairPaths to upstream root cause is accepted
    const crossUnitRepair = AuditorOutputSchema.safeParse({
      status: 'completed',
      summary: 'Upstream root cause traced',
      coverage: { checkedFiles: ['crates/app/src/a.rs'], checkedSymbols: ['run'] },
      findings: [
        {
          id: 'parity:crates/app/src/a.rs:run',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/app/src/a.rs',
          repairPaths: ['crates/core/src/shared.rs'],
          message: 'Upstream helper returns wrong code',
        },
      ],
    });
    expect(crossUnitRepair.success).toBe(true);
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
        outputFiles: ['src/parser.ts', 'tests/parser.test.ts'],
      }),
      '```',
    ].join('\n');

    const job = { role: 'implementer' } as const;
    const ok = parseRoleOutput(job, raw);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.data.taskId).toBe('task-1');
      expect(ok.data.outputFiles).toEqual(['src/parser.ts', 'tests/parser.test.ts']);
    }

    const missing = parseRoleOutput(job, 'No fenced block here');
    expect(missing).toEqual({ ok: false, error: MISSING_BLOCK_ERROR });

    const malformed = parseRoleOutput(job, '```aamf-json\n{bad json\n```');
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.error).toContain('malformed JSON');
    }

    const schemaErr = parseRoleOutput(
      job,
      '```aamf-json\n{"status":"completed","summary":"Missing taskId"}\n```',
    );
    expect(schemaErr.ok).toBe(false);
    if (!schemaErr.ok) {
      expect(schemaErr.error).toContain('schema validation failed');
    }
  });

  it('uses the same stage-specific auditor schema for instructions and validation', () => {
    const raw = '```aamf-json\n' + JSON.stringify({
      status: 'completed', summary: 'missing upstream type',
      coverage: { checkedFiles: ['core.api'], checkedSymbols: [] },
      apiChangeRequest: { targetUnit: 'base', kind: 'additive', reason: 'type missing', proposedApi: 'Token' },
    }) + '\n```';
    const discovery = { role: 'auditor', auditProfile: 'discovery' } as const;
    expect(renderSchemaSummary(discovery)).not.toContain('apiChangeRequest');
    expect(parseRoleOutput(discovery, raw).ok).toBe(false);
    expect(parseRoleOutput({ role: 'auditor', auditProfile: 'task' }, raw).ok).toBe(true);
  });

  it('rejects resolver side channels not consumed by that job', () => {
    const raw = '```aamf-json\n{"status":"completed","summary":"repair","wiringDelta":{"modules":["core"]}}\n```';
    expect(parseRoleOutput({ role: 'resolver', resolverProfile: 'scoped-local' }, raw).ok).toBe(true);
    expect(parseRoleOutput({ role: 'resolver', resolverProfile: 'workspace' }, raw)).toMatchObject({
      ok: false, error: expect.stringContaining('wiringDelta'),
    });
    const recovery = '```aamf-json\n{"status":"completed","summary":"recovered","taskId":"t","wiringDelta":null}\n```';
    expect(parseRoleOutput({ role: 'implementer', repairOutputOnly: true }, recovery)).toMatchObject({
      ok: false, error: expect.stringContaining('apiChangeRequest'),
    });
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
