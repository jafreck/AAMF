import '@xyflow/react/dist/style.css';
import { createRoot } from 'react-dom/client';
import { isClusterGraph } from '../model.ts';
import { App, isDashboardSnapshot } from './App.tsx';

function start() {
  const container = document.getElementById('app');
  const embedded = document.getElementById('snapshot');
  if (!container || !embedded?.textContent) throw new Error('Missing dashboard mount point');
  const initialRun: unknown = JSON.parse(embedded.textContent);
  if (!isDashboardSnapshot(initialRun)) throw new Error('Invalid embedded dashboard snapshot');
  const embeddedLore = document.getElementById('lore');
  const initialLore: unknown = embeddedLore?.textContent ? JSON.parse(embeddedLore.textContent) : null;
  if (initialLore !== null && !isClusterGraph(initialLore)) {
    throw new Error('Invalid embedded Lore cluster graph');
  }
  const live = document.body.dataset.live === 'true'
    && (location.protocol === 'http:' || location.protocol === 'https:');
  createRoot(container).render(<App initialRun={initialRun} initialLore={initialLore} live={live} />);
}

start();
