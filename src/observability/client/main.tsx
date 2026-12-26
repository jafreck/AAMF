import '@xyflow/react/dist/style.css';
import { createRoot } from 'react-dom/client';
import type { SourceOverview } from '../../contracts.ts';
import { App, isSourceOverview } from './App.tsx';
import { dashboardSnapshot, offlineSnapshot } from './revision.ts';

function start() {
  const container = document.getElementById('app');
  const embedded = document.getElementById('snapshot');
  if (!container || !embedded?.textContent) throw new Error('Missing dashboard mount point');
  const pages = Array.from(document.querySelectorAll('script[data-export-page]'), page => JSON.parse(page.textContent ?? 'null'));
  const value: unknown = JSON.parse(embedded.textContent);
  const initial = pages.length ? offlineSnapshot(value, pages) : value;
  if (!dashboardSnapshot(initial)) throw new Error('Invalid dashboard snapshot');
  const live = document.body.dataset.live === 'true' && location.protocol === 'http:';
  const embeddedLore = document.getElementById('lore');
  let initialLore: SourceOverview | null = null;
  if (embeddedLore?.textContent) {
    const parsed: unknown = JSON.parse(embeddedLore.textContent);
    if (isSourceOverview(parsed)) initialLore = parsed;
  }
  createRoot(container).render(<App initialRun={initial} live={live} initialLore={initialLore} />);
}

start();
