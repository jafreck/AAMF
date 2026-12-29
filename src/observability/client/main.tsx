import '@xyflow/react/dist/style.css';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { isControlBootstrap, isDashboardSnapshot, isSourceOverview, type ControlBootstrap } from './validation.ts';

const defaultControl: ControlBootstrap = {
  config: null,
  status: { writable: false, managedActive: false, activeAction: null, lastError: null },
  token: '',
};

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
  const embeddedControl = document.getElementById('control');
  const parsedControl: unknown = embeddedControl?.textContent ? JSON.parse(embeddedControl.textContent) : null;
  const initialControl = isControlBootstrap(parsedControl) ? parsedControl : defaultControl;
  createRoot(container).render(
    <App initialRun={initialRun} initialLore={initialLore} initialControl={initialControl} />,
  );
}

start();
