/**
 * Refined dark-slate operator design system CSS for the AAMF Migration Visualizer.
 *
 * @module observability/visualizer-ui/styles
 */

import { BASE_STYLES } from './styles/base.js';
import { CONVERGENCE_STYLES } from './styles/convergence.js';
import { CONVERGENCE_WAVE_STYLES } from './styles/convergence-waves.js';
import { GRAPH_STYLES } from './styles/graph.js';
import { INSPECTOR_STYLES } from './styles/inspector.js';
import { VIEWS_STYLES } from './styles/views.js';

/**
 * Return the self-contained stylesheet embedded in the visualizer HTML document.
 */
export function renderVisualizerStyles(): string {
  return [
    BASE_STYLES,
    GRAPH_STYLES,
    CONVERGENCE_STYLES,
    CONVERGENCE_WAVE_STYLES,
    VIEWS_STYLES,
    INSPECTOR_STYLES,
  ].join('\n');
}
