import type { FlowGroup, FlowNode } from '../model.ts';
import type { LoreFileNode, LoreUnitSummary, PlacedMappingWire } from '../scene/lore.ts';

export interface Look {
  selected: string | null;
  dim(item: FlowNode | FlowGroup): boolean;
  toggles: boolean;
}

export interface LoreLook {
  selected: string | null;
  dimFile(file: LoreFileNode): boolean;
  dimUnit(unitId: string): boolean;
  dimTask(task: LoreUnitSummary['tasks'][number], unitId: string): boolean;
  edgeVisible(kinds: readonly string[], cycle: boolean, broken: boolean): boolean;
  mappingWireVisible(kind: PlacedMappingWire['kind']): boolean;
}

export interface GraphHandle {
  fit(ids?: readonly string[]): void;
  center(id: string): void;
  zoom(factor: number): void;
  reset(): void;
}
