export const STAGE_NODE_IDS = {
  stage0: 'stage0-index-baseline',
  stage1: 'stage1-architect-propose',
  stage2: 'stage2-scaffold-freeze',
  stage3: 'stage3-ready-dag',
  stage4: 'stage4-oracle-convergence',
  stage5: 'stage5-audit-finalize',
} as const;

export type StageKey = keyof typeof STAGE_NODE_IDS;
export const STAGE_KEYS = Object.keys(STAGE_NODE_IDS) as StageKey[];

/** Cuts and verified are internal boundaries of Stages 3 and 5, respectively. */
export function retainedStages(target: string): StageKey[] {
  const count = target === 'init' ? 1 : target === 'plan' ? 2
    : target === 'oracle' || target === 'verified' ? 5 : target === 'final' ? 6 : 3;
  return STAGE_KEYS.slice(0, count);
}
