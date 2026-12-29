export interface OracleScenario {
  id: string;
  category: string;
  unit: string;
  kind: string;
}
export interface OracleCoverageEntry {
  category: string;
  implemented: boolean;
  cases: string[];
  units: string[];
}
export interface OracleManifest {
  version: number;
  kind: string;
  reference: { project: string; version: string; commit: string; runtimeVersion: string | null };
  provenance: { kind: string; controlRuns: number; deterministic: boolean };
  fixtures: Record<string, { bytes: number; sha256: string }>;
  coverage: OracleCoverageEntry[];
  units: Record<string, { cases: string[] }>;
  cases: { id: string; category: string; unit: string; kind: string; expected: string }[];
}
export const COVERAGE_CATEGORIES: readonly string[];
export const CURATED_UPSTREAM_UU_FIXTURES: readonly string[];
export const SCENARIO_CATALOG: readonly OracleScenario[];
export function buildSyntheticFixtures(): Record<string, Buffer>;
export function validateManifest(manifest: unknown): OracleManifest;
