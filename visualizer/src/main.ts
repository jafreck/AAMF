/**
 * Entry point for the bundled AAMF Migration Visualizer browser application.
 *
 * Bootstraps from the embedded `#aamf-config` JSON script block, wires DOM
 * interactions, connects SSE/polling live updates, and performs initial render.
 *
 * @module visualizer/main
 */

import { byId } from './dom.js';
import { wireVisualizerEvents } from './events.js';
import { renderInspector } from './inspector.js';
import { connectLiveUpdates, setConnectionStatus, startLiveClocks } from './live.js';
import { createInitialState } from './state.js';
import type { VisualizerConfig, VisualizerState } from './types.js';
import { renderHeaderAndRail, renderWorkspaces } from './views.js';

export function bootstrapVisualizer(): VisualizerState | null {
  if (typeof document === 'undefined') return null;
  const configEl = byId('aamf-config');
  if (!configEl) return null;
  const config = JSON.parse(configEl.textContent || '{}') as VisualizerConfig;
  const state = createInitialState(config, Boolean(byId('dag-svg')));

  wireVisualizerEvents(state);
  setConnectionStatus(state, state.connectionState);
  connectLiveUpdates(state);
  startLiveClocks(state);

  renderHeaderAndRail(state);
  renderWorkspaces(state, true);
  renderInspector(state);
  return state;
}

bootstrapVisualizer();
