export const DEFAULT_INSPECTOR_WIDTH = 380;
export const MIN_INSPECTOR_WIDTH = 280;
export const MIN_MAIN_PANE_WIDTH = 240;
export const MAX_INSPECTOR_RATIO = 0.7;
export const INSPECTOR_STEP_PX = 24;

export function maxInspectorWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return DEFAULT_INSPECTOR_WIDTH;
  }
  const available = Math.floor(viewportWidth - MIN_MAIN_PANE_WIDTH);
  const ratioCap = Math.round(viewportWidth * MAX_INSPECTOR_RATIO);
  const bounded = Math.min(available, ratioCap);
  if (bounded >= MIN_INSPECTOR_WIDTH) return bounded;
  return Math.max(0, Math.min(Math.floor(viewportWidth), MIN_INSPECTOR_WIDTH));
}

export function clampInspectorWidth(width: number, viewportWidth: number): number {
  const maxWidth = maxInspectorWidth(viewportWidth);
  const minWidth = Math.min(MIN_INSPECTOR_WIDTH, maxWidth);
  if (!Number.isFinite(width)) return Math.min(DEFAULT_INSPECTOR_WIDTH, maxWidth);
  return Math.round(Math.min(maxWidth, Math.max(minWidth, width)));
}

export function resizeInspectorFromLeft(
  startWidth: number,
  startX: number,
  currentX: number,
  viewportWidth: number,
): number {
  return clampInspectorWidth(startWidth + (startX - currentX), viewportWidth);
}
