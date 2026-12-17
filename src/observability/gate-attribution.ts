export interface AttributableGate {
  readonly id: string;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly gateName: string;
}

const EARLY_STAGE_SCOPES = ['stage0', 'stage1', 'stage2', 'stage3'] as const;

function taggedStage(value: string): number | undefined {
  const match = /^stage([0-5])(?=[:_-]|$)/.exec(value);
  return match ? Number(match[1]) : undefined;
}

/** Explicit IDs win over generic workspace/stage scopes; Stage 5 retains historical Stage 4 waiver compatibility. */
export function inferGateStage(gate: AttributableGate): number {
  const idStage = taggedStage(gate.id);
  if (gate.id.startsWith('stage4:')) return 4;
  if (gate.id.startsWith('stage5:')) return 5;
  if (gate.scopeKind === 'workspace') return 4;
  if (gate.scopeKind === 'stage') {
    if (gate.scopeId === 'oracle') return 4;
    if (gate.scopeId === 'stage4' || gate.scopeId === 'verified' || gate.scopeId === 'final' || gate.scopeId.startsWith('final-')) return 5;
    const scopeStage = taggedStage(gate.scopeId);
    if (scopeStage !== undefined) return scopeStage;
    if (idStage !== undefined && idStage <= 3) return idStage;
    const nameStage = taggedStage(gate.gateName);
    return nameStage !== undefined && nameStage <= 3 ? nameStage : 5;
  }
  if (gate.scopeKind === 'task' || gate.scopeKind === 'unit' || gate.scopeId === 'stage3') return 3;
  return taggedStage(gate.scopeId) ?? idStage ?? taggedStage(gate.gateName) ?? 3;
}

export function gateBelongsToStage(gate: AttributableGate, stage: number): boolean {
  return inferGateStage(gate) === stage;
}

/** SQLite expression for exactly the same attribution as the read-only JS projections. */
export function gateStageSql(): string {
  const explicit = (stage: number): string => `id LIKE 'stage${stage}:%' AND substr(id, 1, 7) = 'stage${stage}:'`;
  const early = EARLY_STAGE_SCOPES.map((s) => `'${s}'`).join(', ');
  const tag = (field: string): string =>
    `CASE WHEN substr(${field}, 1, 6) IN ('stage0', 'stage1', 'stage2', 'stage3', 'stage4', 'stage5') AND (length(${field}) = 6 OR substr(${field}, 7, 1) IN (':', '_', '-')) THEN CAST(substr(${field}, 6, 1) AS INTEGER) ELSE NULL END`;
  return `CASE
    WHEN ${explicit(5)} THEN 5 WHEN ${explicit(4)} THEN 4
    WHEN scope_kind = 'workspace' THEN 4
    WHEN scope_kind = 'stage' THEN CASE
      WHEN scope_id = 'oracle' THEN 4
      WHEN scope_id IN ('stage4', 'verified', 'final', 'stage5') OR substr(scope_id, 1, 6) = 'final-' THEN 5
      WHEN scope_id IN (${early}) THEN CAST(substr(scope_id, 6, 1) AS INTEGER)
      WHEN ${tag('scope_id')} IS NOT NULL THEN ${tag('scope_id')}
      WHEN ${tag('id')} BETWEEN 0 AND 3 THEN ${tag('id')}
      WHEN ${tag('gate_name')} BETWEEN 0 AND 3 THEN ${tag('gate_name')}
      ELSE 5 END
    WHEN scope_kind IN ('task', 'unit') OR scope_id = 'stage3' THEN 3
    ELSE COALESCE(${tag('scope_id')}, ${tag('id')}, ${tag('gate_name')}, 3) END`;
}
