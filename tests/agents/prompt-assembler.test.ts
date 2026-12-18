import { describe, expect, it } from 'vitest';
import {
  PromptAssembler,
  type DiagnosticPack,
  type UnitPrefixInput,
} from '../../src/agents/index.js';
import { parseMigrationSpec } from '../../src/spec/loader.js';
import type { TaskSpec } from '../../src/spec/contracts.js';

function makeSpec() {
  return parseMigrationSpec({
    projectName: 'codec-mig',
    source: {
      path: '/abs/secret/source/repo',
      language: 'c',
      buildProfiles: [
        { name: 'posix', defines: ['HAVE_MMAP=1'], platform: 'linux', notes: 'Default POSIX build' },
      ],
    },
    target: {
      outputPath: '/abs/worktree/run-42/target-checkout',
      language: 'rust',
      framework: 'tokio',
    },
    policy: {
      style: 'native-rewrite',
      apiCompatibility: 'strict',
      prohibitedDependencies: ['unsafe-c-wrapper'],
      nonFunctionalRequirements: ['Zero panics on untrusted input'],
      waivers: [
        { id: 'W-001', scope: 'simd', reason: 'Scalar fallback approved for v1', approvedBy: 'lead' },
      ],
    },
    pipeline: {
      stateDir: '/abs/state/.aamf-worktree-99',
    },
    guidance: ['Prefer iterative decoding over recursion'],
  });
}

function makeTask(id: string, name: string, file: string): TaskSpec {
  return {
    id,
    unitId: 'core',
    name,
    description: `Migrate ${name}`,
    sourceFiles: [file],
    symbolNames: [`${id}_fn`],
    ownedPaths: [`crates/core/src/${id}.rs`],
    dependsOn: [],
    difficulty: 'medium',
    estimatedLines: 120,
    acceptanceCriteria: [`${id} matches C reference output`],
  };
}

describe('PromptAssembler (3-layer prefix-cache-first)', () => {
  it('includes exact partial-symbol implementation ranges in the task prompt', async () => {
    const assembler = new PromptAssembler(makeSpec());
    const prompt = await assembler.assemble({
      role: 'implementer',
      taskContext: {
        task: {
          ...makeTask('vm', 'Opcode family', 'src/vdbe.c'),
          sourceRanges: [{ filePath: 'src/vdbe.c', startLine: 3038, endLine: 4467 }],
        },
      },
    });
    expect(prompt.dynamicSuffix).toContain('implement only these parts of shared symbols');
    expect(prompt.dynamicSuffix).toContain('`src/vdbe.c`: lines 3038..4467');
  });

  it('produces byte-for-byte identical Layer 1 & Layer 2 prefixes and SHA-256 hashes across different tasks and retry attempts in the same unit', async () => {
    const spec = makeSpec();
    const assembler = new PromptAssembler(spec);

    const unitInputA: UnitPrefixInput = {
      architecture: 'Core framing and checksum compilation unit.',
      charterMd: 'Error codes map 1:1 to `CoreError`.',
      patternsMd: 'Use `thiserror` for structured domain errors.',
    };

    const unitInputB: UnitPrefixInput = {
      architecture: 'Core framing and checksum compilation unit.',
      charterMd: 'Error codes map 1:1 to `CoreError`.',
      patternsMd: 'Use `thiserror` for structured domain errors.',
    };

    const task1Prompt = await assembler.assemble({
      role: 'implementer',
      unitId: 'core',
      unit: unitInputA,
      taskContext: {
        task: makeTask('crc', 'CRC32', 'src/crc.c'),
        sourceFiles: [{ filePath: 'src/crc.c', content: 'uint32_t crc32(const uint8_t* p, size_t n);' }],
      },
    });

    const retryDiagnostics: DiagnosticPack = {
      attempt: 2,
      reason: 'Unit test assertion failure on empty slice',
      failedDiff: '--- a/crates/core/src/frame.rs\n+++ b/crates/core/src/frame.rs\n@@ -1 +1 @@\n-todo!()\n+Ok(())',
      commandOutput: 'test frame::tests::empty_slice ... FAILED',
      findings: [
        {
          id: 'parity:crates/core/src/frame.rs:decode_frame',
          severity: 'critical',
          category: 'parity',
          message: 'Must reject empty frame',
          filePath: 'crates/core/src/frame.rs',
          line: 12,
          suggestedFix: 'Return Err(Error::EmptyInput)',
        },
      ],
    };

    const task2RetryPrompt = await assembler.assemble({
      role: 'implementer',
      unitId: 'core',
      unit: unitInputB,
      taskContext: {
        task: makeTask('frame', 'Frame Decoder', 'src/frame.c'),
        sourceFiles: [{ filePath: 'src/frame.c', content: 'int decode_frame(const uint8_t* p, size_t n);' }],
      },
      diagnosticPack: retryDiagnostics,
    });

    // Byte-for-byte prefix cache identity across tasks and attempts
    expect(task2RetryPrompt.systemPrefix).toBe(task1Prompt.systemPrefix);
    expect(task2RetryPrompt.layer1Sha256).toBe(task1Prompt.layer1Sha256);
    expect(task2RetryPrompt.unitPrefix).toBe(task1Prompt.unitPrefix);
    expect(task2RetryPrompt.layer2Sha256).toBe(task1Prompt.layer2Sha256);

    // Combined prompts start with the exact identical Layer 1 + Layer 2 byte prefix
    const sharedPrefix = `${task1Prompt.systemPrefix}\n\n---\n\n${task1Prompt.unitPrefix}`;
    expect(task1Prompt.combinedPrompt.startsWith(sharedPrefix)).toBe(true);
    expect(task2RetryPrompt.combinedPrompt.startsWith(sharedPrefix)).toBe(true);

    // Layer 3 differs per task and includes diagnostics on retry
    expect(task2RetryPrompt.dynamicSuffix).not.toBe(task1Prompt.dynamicSuffix);
    expect(task2RetryPrompt.dynamicSuffix).toContain('Retry Diagnostics (Attempt 2)');
    expect(task2RetryPrompt.dynamicSuffix).toContain('parity:crates/core/src/frame.rs:decode_frame');
    expect(task2RetryPrompt.dynamicSuffix).toContain('test frame::tests::empty_slice ... FAILED');
    expect(task1Prompt.dynamicSuffix).toContain('posix');
    expect(task1Prompt.estimatedTokens).toBeGreaterThan(0);
    expect(task1Prompt.unitPrefix).toContain('Cross-Cutting Contract Charter');
  });

  it('never leaks timestamps, invocation IDs, attempt numbers, or absolute worktree paths into Layers 1 and 2', async () => {
    const spec = makeSpec();
    const assembler = new PromptAssembler(spec);

    const assembled = await assembler.assemble({
      role: 'implementer',
      unitId: 'core',
      unit: {
        architecture: 'Core unit',
        charterMd: 'Shared invariants.',
        patternsMd: 'Clean Rust idioms.',
      },
      diagnosticPack: {
        attempt: 3,
        reason: 'Compiler error',
        commandOutput: 'error[E0308]: mismatched types',
      },
    });

    const cachedPrefixes = `${assembled.systemPrefix}\n${assembled.unitPrefix}`;

    // No absolute paths from spec
    expect(cachedPrefixes).not.toContain('/abs/secret/source/repo');
    expect(cachedPrefixes).not.toContain('/abs/worktree/run-42/target-checkout');
    expect(cachedPrefixes).not.toContain('/abs/state/.aamf-worktree-99');
    // No ISO timestamps
    expect(cachedPrefixes).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    // No attempt numbers or retry diagnostics in Layer 1/2
    expect(cachedPrefixes).not.toContain('Attempt 3');
    expect(cachedPrefixes).not.toContain('error[E0308]');

    // Layer 1 DOES contain policy, language pack hints, guidance, and injected schema
    expect(assembled.systemPrefix).toContain('## Output Schema (Required)');
    expect(assembled.systemPrefix).toContain('unsafe-c-wrapper');
    expect(assembled.systemPrefix).toContain('W-001');
    expect(assembled.systemPrefix).toContain('Cargo.toml');
    expect(assembled.systemPrefix).toContain('Prefer iterative decoding over recursion');
  });

  it('caches Layer 1 and Layer 2 by (role, unitId) and supports pre-registration, invalidation, and Layer 3 truncation', async () => {
    const assembler = new PromptAssembler(makeSpec(), { maxDynamicBytes: 512 });

    const preRegistered = assembler.registerUnitPrefix('core', {
      architecture: 'Pre-registered core architecture',
      patternsMd: 'Shared patterns',
    });

    // Omitting `unit` reuses pre-registered Layer 2
    const p1 = await assembler.assemble({
      role: 'implementer',
      unitId: 'core',
      taskContext: {
        extraSections: {
          LargeBlob: 'x'.repeat(2_000),
        },
      },
    });
    expect(p1.unitPrefix).toBe(preRegistered.text);
    expect(p1.layer2Sha256).toBe(preRegistered.sha256);
    expect(Buffer.byteLength(p1.dynamicSuffix, 'utf-8')).toBeLessThanOrEqual(512);
    expect(p1.dynamicSuffix).toContain('truncated to stay within Layer 3 dynamic budget');
    expect(assembler.getCacheStats()).toEqual({ layer1Entries: 1, layer2Entries: 1 });

    // Re-registering updated unit charter invalidates per-role Layer 2 cache immediately
    const updated = assembler.registerUnitPrefix('core', {
      architecture: 'Pre-registered core architecture',
      charterMd: 'Updated charter: expose weak handle accessor.',
      patternsMd: 'Shared patterns',
    });
    const p2 = await assembler.assemble({ role: 'implementer', unitId: 'core' });
    expect(p2.unitPrefix).toBe(updated.text);
    expect(p2.unitPrefix).toContain('expose weak handle accessor');

    assembler.invalidateUnit('core');
    expect(assembler.getCacheStats()).toEqual({ layer1Entries: 1, layer2Entries: 0 });

    assembler.clearCache();
    expect(assembler.getCacheStats()).toEqual({ layer1Entries: 0, layer2Entries: 0 });
  });

  it('reserves UTF-8 byte budget for diagnosticPack so huge inventories never truncate diagnostics', async () => {
    const assembler = new PromptAssembler(makeSpec(), { maxDynamicBytes: 4096 });
    const hugeInventory = Array.from({ length: 400 }, (_, i) => `- \`src/mod_${String(i).padStart(4, '0')}.x\` (~120 lines)`).join('\n');
    const diagnostic: DiagnosticPack = {
      attempt: 2,
      reason: 'CRITICAL_DIAGNOSTIC_MARKER_MUST_SURVIVE',
      commandOutput: 'REPAIR_HINT_TOKEN_987654321: split consumer clusters',
      findings: [
        {
          id: 'stage1:cross-unit-call-scc:0',
          severity: 'critical',
          category: 'cross-unit-call-scc',
          message: 'SCC_FINDING_PRESERVED_INTACT',
        },
      ],
    };

    const assembled = await assembler.assemble({
      role: 'architect',
      taskContext: {
        extraSections: {
          'In-Scope Source Files': hugeInventory,
        },
      },
      diagnosticPack: diagnostic,
    });

    expect(Buffer.byteLength(assembled.dynamicSuffix, 'utf-8')).toBeLessThanOrEqual(4096);
    expect(assembled.dynamicSuffix).toContain('CRITICAL_DIAGNOSTIC_MARKER_MUST_SURVIVE');
    expect(assembled.dynamicSuffix).toContain('REPAIR_HINT_TOKEN_987654321');
    expect(assembled.dynamicSuffix).toContain('SCC_FINDING_PRESERVED_INTACT');
  });

  it('keeps the Stage 3 retry contract and marks bounded candidate, diagnostics, and mapped source', async () => {
    const maxDynamicBytes = 4096;
    const assembler = new PromptAssembler(makeSpec(), { maxDynamicBytes });
    const largeText = '界'.repeat(5_000);
    const { dynamicSuffix } = await assembler.assemble({
      role: 'implementer',
      taskContext: {
        task: makeTask('crc', 'CRC32', 'src/crc.c'),
        targetFiles: ['crates/core/src/crc.rs'],
        sourceCoverage: [{ filePath: 'src/crc.c', startLine: 1, endLine: 400, status: 'inline' }],
        sourceFiles: [{ filePath: 'src/crc.c', content: `int crc(void);\n${largeText}` }],
        obligations: [{ id: 'audit-obligation-42', kind: 'audit-debt', status: 'open', subject: 'Handle empty input' }],
        extraSections: { 'Leaf Wiring Policy': 'Leave the root barrel unmodified.' },
      },
      implementerRetryDiff: `+fn crc() {}\n${largeText}`,
      diagnosticPack: { attempt: 1, reason: 'Checksum test failed', commandOutput: largeText },
    });

    expect(Buffer.byteLength(dynamicSuffix, 'utf-8')).toBeLessThanOrEqual(maxDynamicBytes);
    expect(dynamicSuffix).not.toContain('\uFFFD');
    expect(dynamicSuffix).toContain('crc matches C reference output');
    expect(dynamicSuffix).toContain('crates/core/src/crc.rs');
    expect(dynamicSuffix).toContain('audit-obligation-42');
    expect(dynamicSuffix).toContain('Leave the root barrel unmodified.');
    expect(dynamicSuffix).toContain('1-400: inline');
    expect(dynamicSuffix).toContain('+fn crc() {}');
    expect(dynamicSuffix).toContain('Checksum test failed');
    expect(dynamicSuffix).toContain('int crc(void);');
    expect(dynamicSuffix.match(/truncated to stay within Layer 3 dynamic budget/g)).toHaveLength(3);
  });

  it('keeps a complete compact 1,500-chunk assignment ahead of optional source and diagnostics', async () => {
    const maxDynamicBytes = 2048;
    const assembler = new PromptAssembler(makeSpec(), { maxDynamicBytes });
    const filePath = 'src/long-assigned-file.c';
    const startLine = 17;
    const endLine = 150_010;
    const chunks = Array.from({ length: 1_500 }, (_, i) => {
      const start = startLine + i * 100;
      const end = Math.min(endLine, start + 99);
      return { id: `${filePath}:${start}-${end}`, startLine: start, endLine: end };
    });
    const result = await assembler.assemble({
      role: 'implementer',
      taskContext: {
        sourceCoverage: [
          { filePath, startLine, endLine, status: 'retrieval-required', chunks },
          { filePath, startLine: 150_011, endLine: 150_030, status: 'retrieval-required', chunks: [
            { id: 'irregular-a', startLine: 150_011, endLine: 150_013 },
            { id: 'irregular-b', startLine: 150_014, endLine: 150_030 },
          ] },
          { filePath: 'src/最後.c', startLine: 10, endLine: 23, status: 'unavailable', indexUnavailable: true },
        ],
        sourceFiles: [{ filePath: 'optional.c', content: '界'.repeat(5_000) }],
      },
      diagnosticPack: { attempt: 2, reason: 'Retry the missing work', commandOutput: 'important diagnostic' },
    });
    expect(Buffer.byteLength(result.dynamicSuffix)).toBeLessThanOrEqual(maxDynamicBytes);
    expect(result.dynamicSuffix).toContain(`- \`${filePath}\`\n  17-150010: retrieval-required; chunks of 100 lines (1500 chunks)`);
    expect(result.dynamicSuffix).toContain('150011-150030: retrieval-required; chunks 150011-150013,150014-150030');
    expect(result.dynamicSuffix).toContain('cap the last chunk at the range end');
    expect(result.dynamicSuffix).toContain('- `src/最後.c`\n  10-23: unavailable; SCIP unavailable');
    expect(result.dynamicSuffix).toContain('important diagnostic');
  });

  it('includes crossUnitContracts in Layer 2 prefix and invalidates cache when updated', async () => {
    const assembler = new PromptAssembler(makeSpec());
    const first = assembler.registerUnitPrefix('alpha', {
      architecture: 'Unit alpha',
      crossUnitContracts: '### Explicit Cross-Unit Cycle Breaks\n- `alpha` <-> `beta`: Callback trait seam',
      patternsMd: '# Patterns',
    });
    const prompt1 = await assembler.assemble({ role: 'implementer', unitId: 'alpha' });
    expect(prompt1.unitPrefix).toContain('## Cross-Unit Seam & Cycle-Break Contracts');
    expect(prompt1.unitPrefix).toContain('Callback trait seam');
    expect(prompt1.layer2Sha256).toBe(first.sha256);

    const updated = assembler.registerUnitPrefix('alpha', {
      architecture: 'Unit alpha',
      crossUnitContracts: '### Explicit Cross-Unit Cycle Breaks\n- `alpha` <-> `beta`: Updated trait seam v2',
      patternsMd: '# Patterns',
    });
    expect(updated.sha256).not.toBe(first.sha256);
    const prompt2 = await assembler.assemble({ role: 'implementer', unitId: 'alpha' });
    expect(prompt2.unitPrefix).toContain('Updated trait seam v2');
  });

  it('lists all configured polyglot source languages in Layer 1 language hints', async () => {
    const polyglotSpec = parseMigrationSpec({
      projectName: 'polyglot-mig',
      source: {
        path: '/abs/source/pytorch',
        language: 'cpp',
        languages: ['cpp', 'c', 'python'],
      },
      target: {
        outputPath: '/abs/target/pytorch-rs',
        language: 'rust',
      },
    });
    const assembler = new PromptAssembler(polyglotSpec);
    const prompt = await assembler.assemble({ role: 'architect' });
    expect(prompt.systemPrefix).toContain('- **Source Language**: cpp (polyglot: cpp, c, python)');

    const singleLangAssembler = new PromptAssembler(makeSpec());
    const singlePrompt = await singleLangAssembler.assemble({ role: 'architect' });
    expect(singlePrompt.systemPrefix).toContain('- **Source Language**: c\n');
    expect(singlePrompt.systemPrefix).not.toContain('(polyglot:');
  });
});
