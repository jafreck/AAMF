import '@xyflow/react/dist/style.css';
import { createRoot } from 'react-dom/client';
import type { SourceOverview } from '../../contracts.ts';
import type { DashboardSnapshot } from '../model.ts';
import { App } from './App.tsx';

function start() {
  const container = document.getElementById('app');
  const embedded = document.getElementById('snapshot');
  if (!container || !embedded?.textContent) throw new Error('Missing dashboard mount point');
  const initialRun = JSON.parse(embedded.textContent) as DashboardSnapshot;
  const embeddedLore = document.getElementById('lore');
  const initialLore = embeddedLore?.textContent ? JSON.parse(embeddedLore.textContent) as SourceOverview : null;
  const live = document.body.dataset.live === 'true' && location.protocol === 'http:';
  createRoot(container).render(<App initialRun={initialRun} initialLore={initialLore} live={live} />);
}

start();
