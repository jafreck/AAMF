import { describe, expect, it } from 'vitest';
import type { GateFinding, GateResult } from '../../src/spec/contracts.js';
import { buildDiagnosticPack } from '../../src/verification/diagnostic-pack.js';
import { createCommandGate } from '../../src/verification/gate-runner.js';
import { extractChangedDiffInfo, filterCausalReauditFindings } from '../../src/verification/unit-audit.js';

describe('analysis/verification audit contracts', () => {
  it('extracts nested oracle streams once, preserving command labels, ANSI stripping and bounds', () => {
    const gate: GateResult = {
      gateName: 'oracle-verify', tier: 3, passed: false, treeOid: 'tree', durationMs: 1, findings: [],
      evidence: { gateKind: 'oracle', commandsRun: ['policy', 'verify', 'differential'], outputs: {
        differential: { stderr: '\u001b[31mdifferential failure\u001b[0m', stdout: 'differential stdout' },
        verify: { stderr: '', stdout: 'verify stdout' },
        policy: { stderr: 'policy stderr', stdout: 'policy stdout' },
      } },
    };
    const pack = buildDiagnosticPack([gate]);
    expect(pack.findings[0]?.message).toContain('[policy] stderr: policy stderr');
    expect(pack.findings[0]?.message).toContain('[differential] stderr: differential failure');
    expect(pack.commandOutput).toContain('[policy] stderr:\npolicy stderr');
    expect(pack.commandOutput).toContain('[verify] stdout:\nverify stdout');
    expect(pack.commandOutput).toContain('[differential] stderr:\ndifferential failure');
    expect(pack.commandOutput).not.toContain('\u001b');
    expect(pack.commandOutput?.indexOf('[policy]')).toBeLessThan(pack.commandOutput!.indexOf('[verify]'));
    const bounded = buildDiagnosticPack([gate], { maxCommandOutputChars: 75 });
    expect(bounded.commandOutput?.length).toBeLessThanOrEqual(75);
    expect(bounded.commandOutput).toContain('command output truncated');
  });

  it('rejects wrong-file same-symbol and arbitrary qualifiers but retains concrete file-scoped symbols and hunks', () => {
    const patch = [
      'diff --git a/src/a.rs b/src/a.rs', '--- a/src/a.rs', '+++ b/src/a.rs',
      '@@ -10,2 +10,2 @@ fn same() {', '+pub fn same() {}',
      'diff --git a/src/b.rs b/src/b.rs', '--- a/src/b.rs', '+++ b/src/b.rs',
      '@@ -40,2 +40,2 @@ fn other() {', '+pub fn other() {}',
    ].join('\n');
    const diff = extractChangedDiffInfo(patch);
    const finding = (id: string, filePath: string, causedByChange: string, line?: number): GateFinding =>
      ({ id, severity: 'major', category: 'regression', message: id, filePath, causedByChange, ...(line ? { line } : {}) });
    const results = filterCausalReauditFindings([
      finding('frozen', 'src/wrong.rs', 'nonsense'),
      finding('same-wrong-file', 'src/b.rs', 'same'),
      finding('arbitrary-qualifier', 'src/a.rs', 'src/a.rs::nonsense'),
      finding('same-qualified-wrong-file', 'src/b.rs', 'src/a.rs::same'),
      finding('same-right-file', 'src/a.rs', 'src/a.rs::same'),
      finding('concrete-hunk', 'src/b.rs', 'src/b.rs#L41', 41),
      finding('outside-hunk', 'src/b.rs', 'src/b.rs', 400),
      finding('wrong-hunk', 'src/a.rs', 'src/a.rs:41', 41),
    ], new Set(['frozen']), diff.changedFiles, diff.changedSymbols, diff.changedLinesByFile);
    expect(results.retainedFindings.map((f) => f.id)).toEqual(['frozen', 'same-right-file', 'concrete-hunk']);
    expect(results.droppedUnlinkedFindings.map((f) => f.id)).toEqual([
      'same-wrong-file', 'arbitrary-qualifier', 'same-qualified-wrong-file', 'outside-hunk', 'wrong-hunk',
    ]);
    expect(filterCausalReauditFindings([finding('ambiguous', 'src/a.rs', 'same')], new Set(), diff.changedFiles, diff.changedSymbols)
      .droppedUnlinkedFindings.map((f) => f.id)).toEqual(['ambiguous']);
  });

  it('shares command execution and expands unit lint without changing strict workspace lint', async () => {
    const commands: string[] = [];
    const sandbox = { confined: true, exec: async (request: { command: string }) => {
      commands.push(request.command);
      return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
    } };
    const base = { cwd: '/work', sandbox, targetLanguage: 'rust', kind: 'lint' as const, tier: 2 as const };
    await createCommandGate({ ...base, name: 'unit', command: 'cargo clippy -p {unit} -- -D warnings', unitPackageName: 'core' }).run({ treeOid: 'tree' });
    await createCommandGate({ ...base, name: 'workspace', command: 'cargo clippy --workspace -- -D warnings' }).run({ treeOid: 'tree' });
    expect(commands).toEqual(['cargo clippy -p core -- -D warnings', 'cargo clippy --workspace -- -D warnings']);
  });
});
