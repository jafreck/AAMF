import type { GateFinding, SandboxExecResult } from '../../src/spec/index.js';

export function oracleFinding(id: string, repairPath: string, message: string): GateFinding {
  return { id, severity: 'critical', category: 'oracle-mismatch', message, repairPaths: [repairPath] };
}

export function oracleFailure(findings: readonly GateFinding[]): SandboxExecResult {
  return {
    exitCode: 1,
    stdout: `AAMF_ORACLE_FINDINGS_V1 ${JSON.stringify({ findings })}\n`,
    stderr: '',
    durationMs: 1,
    timedOut: false,
  };
}
