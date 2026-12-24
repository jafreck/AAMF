export interface View { x: number; y: number; k: number }
export interface Bounds { left: number; top: number; right: number; bottom: number }
export interface ZoomLimits { min: number; max: number }

export const defaultLimits: ZoomLimits = { min: 0.04, max: 1.6 };

export function mergeBounds(boxes: readonly Bounds[]): Bounds {
  const out = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  for (const b of boxes) {
    out.left = Math.min(out.left, b.left);
    out.top = Math.min(out.top, b.top);
    out.right = Math.max(out.right, b.right);
    out.bottom = Math.max(out.bottom, b.bottom);
  }
  return out;
}

export function visibleBounds(view: View, width: number, height: number): Bounds {
  return {
    left: -view.x / view.k,
    top: -view.y / view.k,
    right: (width - view.x) / view.k,
    bottom: (height - view.y) / view.k,
  };
}

export function fitRegion(box: Bounds, width: number, height: number, pad = 48, limits: ZoomLimits = defaultLimits): View {
  const spanW = Math.max(1, box.right - box.left);
  const spanH = Math.max(1, box.bottom - box.top);
  const k = Math.min(1, Math.max(limits.min, Math.min((width - 2 * pad) / spanW, (height - 2 * pad) / spanH)));
  return {
    k,
    x: (width - (box.right - box.left) * k) / 2 - box.left * k,
    y: (height - (box.bottom - box.top) * k) / 2 - box.top * k,
  };
}

export function centerRegion(box: Bounds, width: number, height: number, currentK: number, minK = 0.7, maxK = 1): View {
  const k = Math.min(Math.max(currentK, minK), maxK);
  const cx = (box.left + box.right) / 2;
  const cy = (box.top + box.bottom) / 2;
  return { k, x: width / 2 - cx * k, y: height / 2 - cy * k };
}

export function zoomAround(view: View, factor: number, cx: number, cy: number, limits: ZoomLimits = defaultLimits): View {
  const next = Math.min(limits.max, Math.max(limits.min, view.k * factor));
  return {
    k: next,
    x: cx - (cx - view.x) / view.k * next,
    y: cy - (cy - view.y) / view.k * next,
  };
}

export function normalizeWheelDelta(deltaY: number, deltaMode: number, pageHeight: number): number {
  const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? Math.max(1, pageHeight) : 1;
  return Math.max(-240, Math.min(240, deltaY * unit));
}

export function wheelZoomFactor(deltaY: number, deltaMode: number, pageHeight: number, pinch: boolean): number {
  const delta = normalizeWheelDelta(deltaY, deltaMode, pageHeight);
  if (!delta) return 1;
  return Math.exp(-delta * (pinch ? 0.012 : 0.004));
}

export function pinchTransform(
  view: View,
  prev: readonly [{ x: number; y: number }, { x: number; y: number }],
  next: readonly [{ x: number; y: number }, { x: number; y: number }],
  limits: ZoomLimits = defaultLimits,
): View {
  const prevDist = Math.hypot(prev[1].x - prev[0].x, prev[1].y - prev[0].y);
  const nextDist = Math.hypot(next[1].x - next[0].x, next[1].y - next[0].y);
  const prevCx = (prev[0].x + prev[1].x) / 2;
  const prevCy = (prev[0].y + prev[1].y) / 2;
  const nextCx = (next[0].x + next[1].x) / 2;
  const nextCy = (next[0].y + next[1].y) / 2;
  const panned: View = { x: view.x + (nextCx - prevCx), y: view.y + (nextCy - prevCy), k: view.k };
  if (prevDist < 1 || nextDist < 1) return panned;
  return zoomAround(panned, nextDist / prevDist, nextCx, nextCy, limits);
}
