import { describe, expect, it } from 'vitest';
import {
  clampInspectorWidth,
  DEFAULT_INSPECTOR_WIDTH,
  maxInspectorWidth,
  MIN_INSPECTOR_WIDTH,
  resizeInspectorFromLeft,
} from '../../../src/observability/client/inspector-layout.ts';

describe('observability inspector layout', () => {
  it('clamps inspector width within viewport bounds and respects main pane reserve', () => {
    expect(maxInspectorWidth(1400)).toBe(980);
    expect(maxInspectorWidth(700)).toBe(460);
    expect(maxInspectorWidth(200)).toBe(200);
    expect(maxInspectorWidth(0)).toBe(DEFAULT_INSPECTOR_WIDTH);

    expect(clampInspectorWidth(120, 1400)).toBe(MIN_INSPECTOR_WIDTH);
    expect(clampInspectorWidth(1200, 1400)).toBe(980);
    expect(clampInspectorWidth(520, 1400)).toBe(520);
    expect(clampInspectorWidth(400, 200)).toBe(200);
    expect(clampInspectorWidth(Number.NaN, 1400)).toBe(DEFAULT_INSPECTOR_WIDTH);
  });

  it('widens inspector when dragging left and narrows when dragging right', () => {
    expect(resizeInspectorFromLeft(380, 900, 780, 1400)).toBe(500);
    expect(resizeInspectorFromLeft(380, 900, 960, 1400)).toBe(320);
    expect(resizeInspectorFromLeft(380, 900, 1200, 1400)).toBe(MIN_INSPECTOR_WIDTH);
    expect(resizeInspectorFromLeft(380, 900, 50, 1400)).toBe(980);
  });
});
