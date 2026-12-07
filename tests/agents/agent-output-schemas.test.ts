import { describe, it, expect } from 'vitest';
import {
  KnowledgeBuilderSchema,
  MigrationPlannerSchema,
  AdjudicatorSchema,
  InterfaceContractDesignerSchema,
  CodeMigratorSchema,
  ParityVerifierSchema,
  TestWriterSchema,
  ParityFailureResolverSchema,
  FinalParityCheckerSchema,
  E2eTestCrafterSchema,
  DocumentationWriterSchema,
  ALL_AGENT_NAMES,
  getOutputSchema,
} from '../../src/agents/registry.js';
import { parseAamfOutput } from '../../src/agents/agent-output-schemas.js';

const VALID_STATUS = 'completed' as const;
const VALID_DECISION = {
  selectedOption: 'Strategy A',
  rationale: 'Dependency-led migration preserves shared-state contracts.',
  tradeOffs: ['Later complete CLI usability'],
  risks: [{ description: 'Integration defects', mitigation: 'Independent interoperability fixtures' }],
};

describe('Per-agent output schemas', () => {
  it.each(ALL_AGENT_NAMES)('round-trips a generated %s example through the runtime parser', agent => {
    const example: Record<string, unknown> = { status: 'completed', outputFiles: [] };
    if (agent === 'adjudicator') Object.assign(example, { decision: VALID_DECISION });
    if (agent === 'parity-verifier') Object.assign(example, { parity: 'pass', issues: [] });
    if (agent === 'final-parity-checker') Object.assign(example, { fixes: [] });
    if (agent === 'idiomatic-reviewer') Object.assign(example, { issues: [] });
    if (agent === 'idiomatic-planner') Object.assign(example, { tasks: [] });
    const output = `\`\`\`aamf-json\n${JSON.stringify(example)}\n\`\`\``;

    const parsed = parseAamfOutput(output, getOutputSchema(agent));

    expect(parsed.parsed).toBe(true);
  });

  describe('KnowledgeBuilderSchema', () => {
    it('accepts valid output', () => {
      expect(() =>
        KnowledgeBuilderSchema.parse({ status: VALID_STATUS }),
      ).not.toThrow();
    });
  });

  describe('MigrationPlannerSchema', () => {
    it('accepts valid output', () => {
      expect(() =>
        MigrationPlannerSchema.parse({ status: VALID_STATUS }),
      ).not.toThrow();
    });
  });

  describe('AdjudicatorSchema', () => {
    it('accepts a complete decision without any files', () => {
      const result = AdjudicatorSchema.parse({ status: VALID_STATUS, decision: VALID_DECISION });
      expect(result.decision).toEqual(VALID_DECISION);
      expect(result.outputFiles).toEqual([]);
    });

    it('rejects completed output without a decision', () => {
      expect(() => AdjudicatorSchema.parse({ status: VALID_STATUS }))
        .toThrow('Completed adjudication requires a decision');
    });

    it.each([
      { ...VALID_DECISION, selectedOption: ' ' },
      { ...VALID_DECISION, rationale: '' },
      { ...VALID_DECISION, tradeOffs: [''] },
      { ...VALID_DECISION, risks: [{ description: 'Integration defects' }] },
      { ...VALID_DECISION, risks: [{ description: 'Integration defects', mitigation: ' ' }] },
    ])('rejects incomplete decision fields: %j', (decision) => {
      expect(AdjudicatorSchema.safeParse({ status: VALID_STATUS, decision }).success).toBe(false);
    });

    it('rejects file declarations from the read-only adjudicator', () => {
      expect(AdjudicatorSchema.safeParse({
        status: VALID_STATUS, decision: VALID_DECISION, outputFiles: ['decision.md'],
      }).success).toBe(false);
    });

    it.each(['failed', 'needs-review'])('allows %s without inventing a decision', (status) => {
      expect(AdjudicatorSchema.parse({ status, notes: 'Options are incomplete' }).status).toBe(status);
    });
  });

  describe('InterfaceContractDesignerSchema', () => {
    it('accepts valid contracts and errorTypes with defaults', () => {
      const minimal = InterfaceContractDesignerSchema.parse({ status: VALID_STATUS });
      expect(minimal.contracts).toEqual([]);
      expect(minimal.errorTypes).toEqual([]);

      const full = InterfaceContractDesignerSchema.parse({
        status: VALID_STATUS,
        outputFiles: ['crates/core/src/lib.rs'],
        contracts: [
          {
            name: 'CodecError',
            kind: 'error',
            modulePath: 'crates/core/src/error.rs',
            signature: 'pub enum CodecError { InvalidInput, CorruptFrame }',
            notes: 'Shared error enum across crates',
          },
        ],
        errorTypes: ['CodecError'],
      });
      expect(full.contracts).toHaveLength(1);
      expect(full.contracts[0]!.name).toBe('CodecError');
      expect(full.errorTypes).toEqual(['CodecError']);
    });

    it('rejects contracts with empty name, modulePath, or signature', () => {
      expect(InterfaceContractDesignerSchema.safeParse({
        status: VALID_STATUS,
        contracts: [{ name: ' ', modulePath: 'src/lib.rs', signature: 'pub struct A;' }],
      }).success).toBe(false);
      expect(InterfaceContractDesignerSchema.safeParse({
        status: VALID_STATUS,
        contracts: [{ name: 'A', modulePath: '', signature: 'pub struct A;' }],
      }).success).toBe(false);
      expect(InterfaceContractDesignerSchema.safeParse({
        status: VALID_STATUS,
        contracts: [{ name: 'A', modulePath: 'src/lib.rs', signature: ' ' }],
      }).success).toBe(false);
    });
  });

  describe('CodeMigratorSchema', () => {
    it('does not accept an ownership blocker as a completed migration or passing parity', () => {
      const ownershipBlocker = { entryPoint: 'Handle.reset', facadeFile: 'src/handle.ts', reason: 'Missing shared state' };
      expect(CodeMigratorSchema.safeParse({ status: 'needs-review', ownershipBlocker }).success).toBe(true);
      expect(CodeMigratorSchema.safeParse({ status: 'completed', ownershipBlocker }).success).toBe(false);
      expect(ParityVerifierSchema.safeParse({ status: 'completed', parity: 'pass', ownershipBlocker }).success).toBe(false);
    });
    it('accepts valid output', () => {
      expect(() =>
        CodeMigratorSchema.parse({ status: VALID_STATUS }),
      ).not.toThrow();
    });
  });

  describe('ParityVerifierSchema', () => {
    it('accepts valid output', () => {
      expect(() =>
        ParityVerifierSchema.parse({ status: VALID_STATUS, parity: 'pass' }),
      ).not.toThrow();
    });

    it('accepts issues with suggestedFix', () => {
      const result = ParityVerifierSchema.parse({
        status: VALID_STATUS,
        parity: 'partial',
        issues: [{
          severity: 'major',
          description: 'stat_t uses wrong type',
          details: 'Source uses libc::stat, target uses std::fs::Metadata',
          sourceLocation: 'programs/util.h:111-190',
          targetLocation: 'programs/util.rs:21-48',
          suggestedFix: 'Change stat_t alias from std::fs::Metadata to libc::stat',
        }],
      });
      expect(result.issues[0]!.suggestedFix).toBe(
        'Change stat_t alias from std::fs::Metadata to libc::stat',
      );
    });

    it('accepts issues without suggestedFix', () => {
      const result = ParityVerifierSchema.parse({
        status: VALID_STATUS,
        parity: 'partial',
        issues: [{
          severity: 'minor',
          description: 'sleep boundary difference',
          details: 'Source has timespec overflow, target handles it correctly',
          sourceLocation: 'programs/util.h:55-58',
        }],
      });
      expect(result.issues[0]!.suggestedFix).toBeUndefined();
    });
  });

  describe('TestWriterSchema', () => {
    it('accepts valid output', () => {
      expect(() =>
        TestWriterSchema.parse({ status: VALID_STATUS }),
      ).not.toThrow();
    });
  });

  describe('ParityFailureResolverSchema', () => {
    it('accepts minimal valid output', () => {
      expect(() =>
        ParityFailureResolverSchema.parse({ status: VALID_STATUS }),
      ).not.toThrow();
    });

    it('accepts full recovery metadata fields', () => {
      const result = ParityFailureResolverSchema.parse({
        status: VALID_STATUS,
        outputFiles: ['src/codec.rs'],
        taskId: 'task-001',
        failureType: 'parity',
        strategyApplied: 'Direct fix for return code mapping',
        attempts: 2,
        scopeReduced: true,
        notes: 'Idiomatic Result<T, E> preserves observable error behavior',
      });
      expect(result.failureType).toBe('parity');
      expect(result.strategyApplied).toBe('Direct fix for return code mapping');
      expect(result.attempts).toBe(2);
      expect(result.scopeReduced).toBe(true);
    });

    it.each(['parity', 'build', 'test', 'blocked', 'lint'] as const)(
      'accepts failureType %s',
      (failureType) => {
        expect(ParityFailureResolverSchema.parse({ status: VALID_STATUS, failureType }).failureType)
          .toBe(failureType);
      },
    );

    it('rejects invalid failureType, non-positive attempts, and non-boolean scopeReduced', () => {
      expect(ParityFailureResolverSchema.safeParse({ status: VALID_STATUS, failureType: 'unknown' }).success)
        .toBe(false);
      expect(ParityFailureResolverSchema.safeParse({ status: VALID_STATUS, attempts: 0 }).success)
        .toBe(false);
      expect(ParityFailureResolverSchema.safeParse({ status: VALID_STATUS, scopeReduced: 'yes' }).success)
        .toBe(false);
    });
  });

  describe('FinalParityCheckerSchema', () => {
    it('accepts valid output', () => {
      expect(() =>
        FinalParityCheckerSchema.parse({ status: VALID_STATUS }),
      ).not.toThrow();
    });
  });

  describe('E2eTestCrafterSchema', () => {
    it('accepts valid output', () => {
      expect(() =>
        E2eTestCrafterSchema.parse({ status: VALID_STATUS }),
      ).not.toThrow();
    });
  });

  describe('DocumentationWriterSchema', () => {
    it('accepts valid output', () => {
      expect(() =>
        DocumentationWriterSchema.parse({ status: VALID_STATUS }),
      ).not.toThrow();
    });
  });

  describe('parseAamfOutput recovery via framework extractor', () => {
    it('does not terminate a block at backticks inside a JSON string', () => {
      const notes = 'Example:\n```ts\nconst answer = 42;\n```';
      const stdout = `\`\`\`aamf-json\n${JSON.stringify({
        status: 'completed', outputFiles: [], notes,
      })}\n\`\`\``;
      const parsed = parseAamfOutput(stdout, CodeMigratorSchema);
      expect(parsed.parsed).toBe(true);
      if (parsed.parsed) expect(parsed.data.notes).toBe(notes);
    });

    it('selects the final cadre-json fallback block rather than an earlier example', () => {
      const stdout = [
        '```cadre-json\n{"status":"failed","outputFiles":[]}\n```',
        '```cadre-json\n{"status":"completed","outputFiles":[]}\n```',
      ].join('\n');
      const parsed = parseAamfOutput(stdout, CodeMigratorSchema);
      expect(parsed.parsed).toBe(true);
      if (parsed.parsed) expect(parsed.data.status).toBe('completed');
    });

    it('reports malformed native output instead of accepting a fallback example', () => {
      const stdout = [
        '```cadre-json\n{"status":"completed","outputFiles":[]}\n```',
        '```aamf-json\n{broken}\n```',
      ].join('\n');
      expect(parseAamfOutput(stdout, CodeMigratorSchema)).toEqual({
        parsed: false,
        error: expect.stringContaining('malformed JSON in aamf-json block'),
      });
    });

    it('recovers unescaped double quotes inside native aamf-json blocks', () => {
      const stdout = [
        'Some narrative text',
        '```aamf-json',
        '{"status": "completed", "outputFiles": [], "notes": "Migrated "zstd" decoder cleanly"}',
        '```',
      ].join('\n');

      const parsed = parseAamfOutput(stdout, CodeMigratorSchema);
      expect(parsed.parsed).toBe(true);
      if (parsed.parsed) {
        expect(parsed.data.notes).toBe('Migrated "zstd" decoder cleanly');
      }
    });

    it('extracts the last aamf-json block with CRLF line endings', () => {
      const stdout = [
        '```aamf-json\r\n{"status": "failed", "outputFiles": []}\r\n```',
        '```aamf-json\r\n{"status": "completed", "outputFiles": ["src/lib.rs"]}\r\n```',
      ].join('\r\n');

      const parsed = parseAamfOutput(stdout, CodeMigratorSchema);
      expect(parsed.parsed).toBe(true);
      if (parsed.parsed) {
        expect(parsed.data.status).toBe('completed');
        expect(parsed.data.outputFiles).toEqual(['src/lib.rs']);
      }
    });

    it('ignores an unclosed truncated aamf-json fence from an aborted stream before a complete block', () => {
      const stdout = [
        '```aamf-json',
        '{',
        '  "status": "completed",',
        '  "notes": "Aborted mid-stream without closing quote or fence',
        '```aamf-json',
        '{',
        '  "status": "completed",',
        '  "outputFiles": ["crates/codec/src/block.rs"],',
        '  "notes": "Final complete response"',
        '}',
        '```',
        '',
        '```rust',
        'fn unrelated_example() {}',
        '```',
      ].join('\n');

      const parsed = parseAamfOutput(stdout, CodeMigratorSchema);
      expect(parsed.parsed).toBe(true);
      if (parsed.parsed) {
        expect(parsed.data.status).toBe('completed');
        expect(parsed.data.outputFiles).toEqual(['crates/codec/src/block.rs']);
        expect(parsed.data.notes).toBe('Final complete response');
      }
    });
  });

});
