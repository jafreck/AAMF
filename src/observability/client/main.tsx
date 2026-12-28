import '@xyflow/react/dist/style.css';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { isDashboardSnapshot, isSourceOverview } from './validation.ts';

function start() {
  const container = document.getElementById('app');
  const embedded = document.getElementById('snapshot');
  if (!container || !embedded?.textContent) throw new Error('Missing dashboard mount point');
  const initialRun: unknown = JSON.parse(embedded.textContent);
  if (!isDashboardSnapshot(initialRun)) throw new Error('Invalid embedded dashboard snapshot');
  const embeddedLore = document.getElementById('lore');
  const initialLore: unknown = embeddedLore?.textContent ? JSON.parse(embeddedLore.textContent) : null;
  if (initialLore !== null && !isSourceOverview(initialLore)) {
    throw new Error('Invalid embedded Lore overview');
  }
  const live = document.body.dataset.live === 'true'
    && (location.protocol === 'http:' || location.protocol === 'https:');
  createRoot(container).render(<App initialRun={initialRun} initialLore={initialLore} live={live} />);
}

start();
