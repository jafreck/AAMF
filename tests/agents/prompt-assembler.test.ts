import { describe, expect, it } from 'vitest';
import {
  V2PromptAssembler,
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

describe('V2PromptAssembler (3-layer prefix-cache-first)', () => {
  it('includes exact partial-symbol implementation ranges in the task prompt', async () => {
    const assembler = new V2PromptAssembler(makeSpec());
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
    const assembler = new V2PromptAssembler(spec);

    const unitInputA: UnitPrefixInput = {
      architecture: 'Core framing and checksum compilation unit.',
      // Intentionally unsorted keys
      boundarySkeletons: {
        'crates/core/src/frame.rs': 'pub fn decode_frame(_: &[u8]) -> Result<(), Error> { todo!() }',
        'crates/core/src/crc.rs': 'pub fn crc32(_: &[u8]) -> u32 { todo!() }',
      },
      patternsMd: 'Use `thiserror` for structured domain errors.',
    };

    // Identical content with reversed key order should hash identically
    const unitInputB: UnitPrefixInput = {
      architecture: 'Core framing and checksum compilation unit.',
      boundarySkeletons: {
        'crates/core/src/crc.rs': 'pub fn crc32(_: &[u8]) -> u32 { todo!() }',
        'crates/core/src/frame.rs': 'pub fn decode_frame(_: &[u8]) -> Result<(), Error> { todo!() }',
      },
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

    // Skeletons sorted deterministically: crc.rs before frame.rs
    expect(task1Prompt.unitPrefix.indexOf('crates/core/src/crc.rs')).toBeLessThan(
      task1Prompt.unitPrefix.indexOf('crates/core/src/frame.rs'),
    );
  });

  it('never leaks timestamps, invocation IDs, attempt numbers, or absolute worktree paths into Layers 1 and 2', async () => {
    const spec = makeSpec();
    const assembler = new V2PromptAssembler(spec);

    const assembled = await assembler.assemble({
      role: 'implementer',
      unitId: 'core',
      unit: {
        architecture: 'Core unit',
        boundarySkeletons: { 'crates/core/src/lib.rs': 'pub mod crc;' },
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

  it('rejects absolute paths in Layer 2 boundary skeletons', async () => {
    const assembler = new V2PromptAssembler(makeSpec());

    await expect(
      assembler.assemble({
        role: 'implementer',
        unitId: 'core',
        unit: {
          boundarySkeletons: {
            '/abs/worktree/crates/core/src/lib.rs': 'pub fn x() {}',
          },
        },
      }),
    ).rejects.toThrow(/must be a relative path/i);
  });

  it('caches Layer 1 and Layer 2 by (role, unitId) and supports pre-registration, invalidation, and Layer 3 truncation', async () => {
    const assembler = new V2PromptAssembler(makeSpec(), { maxDynamicBytes: 512 });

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

    // Re-registering updated unit boundary skeletons invalidates per-role Layer 2 cache immediately
    const updated = assembler.registerUnitPrefix('core', {
      architecture: 'Pre-registered core architecture',
      boundarySkeletons: { 'crates/core/src/facade.rs': 'pub fn downgrade(&self) -> Weak<Self>;' },
      patternsMd: 'Shared patterns',
    });
    const p2 = await assembler.assemble({ role: 'implementer', unitId: 'core' });
    expect(p2.unitPrefix).toBe(updated.text);
    expect(p2.unitPrefix).toContain('pub fn downgrade(&self)');

    assembler.invalidateUnit('core');
    expect(assembler.getCacheStats()).toEqual({ layer1Entries: 1, layer2Entries: 0 });

    assembler.clearCache();
    expect(assembler.getCacheStats()).toEqual({ layer1Entries: 0, layer2Entries: 0 });
  });
});
