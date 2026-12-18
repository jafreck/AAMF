import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { RunLedger } from '../../../src/workspace/index.js';
import { oracleFailure, oracleFinding } from '../../helpers/oracle-report.js';
import { createStage45Harness, makeResolverOk, SIMPLE_TWO_UNITS, writeTargetFile } from '../../helpers/stage4-5-harness.js';

const harness = createStage45Harness('stage4-repair-scopes');
afterAll(harness.cleanup);

it('runs disjoint repairs from one base with package-only context and publishes in order', async () => {
  const ws = await harness.setupWorkspace({ label: 'disjoint', units: SIMPLE_TWO_UNITS, stage4ParallelWidth: 2 });
  const a = 'crates/u1/src/impl_u1.rs';
  const b = 'crates/u2/src/impl_u2.rs';
  const starts: string[] = [];
  let releaseA!: () => void;
  const bStarted = new Promise<void>((resolve) => { releaseA = resolve; });
  const result = await ws.makeRuntime({
    resolver: async (req) => {
      const first = req.prompt.includes('alpha-only symptom');
      expect(req.prompt).toContain(first ? 'alpha-only symptom' : 'beta-only symptom');
      expect(req.prompt).not.toContain(first ? 'beta-only symptom' : 'alpha-only symptom');
      expect(req.prompt).toContain(first ? 'src/alpha.c' : 'src/beta.c');
      expect(req.prompt).not.toContain(first ? 'src/beta.c' : 'src/alpha.c');
      expect(req.prompt).toContain('focused reproduction');
      expect(req.prompt).not.toContain('run the full suite');
      const file = first ? a : b;
      starts.push(file);
      if (first) await bStarted;
      else releaseA();
      expect(await readFile(join(req.cwd, first ? b : a), 'utf8')).not.toContain('FIXED');
      await writeTargetFile(req.cwd, file, '// FIXED\n');
      return makeResolverOk('Repaired assigned behavior');
    },
  }, async (req) => {
    if (req.command !== 'verify-oracle') return undefined;
    const findings = (await Promise.all([
      [a, 'alpha-only symptom'],
      [b, 'beta-only symptom'],
    ].map(async ([path, message]) => (await readFile(join(req.cwd, path!), 'utf8')).includes('FIXED') ? undefined : oracleFinding(message!, path!, message!))))
      .filter((finding) => finding !== undefined);
    return findings.length ? oracleFailure(findings) : undefined;
  }).run({ until: 'oracle' });
  expect(result.stage4?.operatorOraclePassed).toBe(true);
  expect([...starts].sort()).toEqual([a, b]);
  const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
  try {
    const repairs = ledger.getCommittedReceipts().filter(({ receipt }) => receipt.kind === 'repair');
    expect(repairs.map(({ receipt }) => receipt.authoredDelta.modified)).toEqual([[a], [b]]);
    expect(repairs[1]?.receipt.expectedParentCommit).toBe(repairs[0]?.commitOid);
    const batch = ledger.listSpans({ stage: 4 }).find(({ kind }) => kind === 'stage4-wave');
    expect(batch?.meta).toMatchObject({ clusterCount: 2, promotedCount: 2 });
  } finally { ledger.close(); }
});

it('does not certify a warm pass until a full cold verification succeeds', async () => {
  const ws = await harness.setupWorkspace({ label: 'cold-certification', units: SIMPLE_TWO_UNITS });
  const path = 'crates/u1/src/impl_u1.rs';
  const invocations: string[] = [];
  const result = await ws.makeRuntime({
    resolver: async (req) => {
      invocations.push(req.prompt.includes('cold-only defect') ? 'cold' : 'initial');
      await writeTargetFile(req.cwd, path, invocations.length === 1 ? '// WARM_ONLY\n' : '// COLD_FIXED\n');
      return makeResolverOk('Repaired verification failure');
    },
  }, async (req) => {
    if (req.command !== 'verify-oracle') return undefined;
    const file = await readFile(join(req.cwd, path), 'utf8');
    if (file.includes('COLD_FIXED') || (file.includes('WARM_ONLY') && req.cwd.includes('-warm-'))) return undefined;
    return oracleFailure([oracleFinding('initial-or-cold', path, file.includes('WARM_ONLY') ? 'cold-only defect' : 'initial defect')]);
  }).run({ until: 'oracle' });
  expect(invocations).toEqual(['initial', 'cold']);
  expect(result.stage4?.operatorOraclePassed).toBe(true);
});

it('preserves disjoint scopes when deterministic verification starts red', async () => {
  const ws = await harness.setupWorkspace({ label: 'red-build-scoped', units: SIMPLE_TWO_UNITS, stage4ParallelWidth: 2 });
  const paths = ['crates/u1/src/impl_u1.rs', 'crates/u2/src/impl_u2.rs'];
  const seen: string[] = [];
  const result = await ws.makeRuntime({
    resolver: async (req) => {
      const assigned = paths.filter((path) => req.prompt.includes(`Write scope: \`${path}\``));
      expect(assigned).toHaveLength(1);
      seen.push(assigned[0]!);
      await writeTargetFile(req.cwd, assigned[0]!, '// FIXED\n');
      return makeResolverOk('Restored build for assigned path');
    },
  }, async (req) => {
    if (req.command !== 'mock-build' || !req.cwd.includes('stage4-oracle-')) return undefined;
    const findings = (await Promise.all(paths.map(async (path) =>
      (await readFile(join(req.cwd, path), 'utf8')).includes('FIXED') ? undefined : oracleFinding(path, path, `Build needs ${path}`))))
      .filter((finding) => finding !== undefined);
    return findings.length > 0
      ? { ...oracleFailure(findings), stdout: `AAMF_GATE_FINDINGS_V1 ${JSON.stringify({ findings })}\n` }
      : undefined;
  }).run({ until: 'oracle' });
  expect(result.stage4?.operatorOraclePassed).toBe(true);
  expect(seen.sort()).toEqual(paths);
  const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
  try {
    const receipts = ledger.getCommittedReceipts().filter(({ receipt }) => receipt.kind === 'repair');
    expect(receipts.map(({ receipt }) => receipt.authoredDelta.modified)).toEqual(paths.map((path) => [path]));
    expect(receipts.every(({ receipt }) => receipt.gateEvidence.length === 0)).toBe(true);
  } finally { ledger.close(); }
});
