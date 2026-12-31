import '@xyflow/react/dist/style.css';
import { createRoot } from 'react-dom/client';
import type { DashboardLoreGraph } from '../../contracts.ts';
import type { ControlBootstrap, DashboardSnapshot } from '../model.ts';
import { App } from './App.tsx';

const defaultControl: ControlBootstrap = {
  config: null,
  status: { writable: false, managedActive: false, activeAction: null, lastError: null },
  canReadCode: false,
  token: '',
};

function start() {
  const container = document.getElementById('app');
  const embedded = document.getElementById('snapshot');
  if (!container || !embedded?.textContent) throw new Error('Missing dashboard mount point');
  const initialRun: DashboardSnapshot = JSON.parse(embedded.textContent);
  const embeddedLore = document.getElementById('lore');
  const initialLore: DashboardLoreGraph | null = embeddedLore?.textContent ? JSON.parse(embeddedLore.textContent) : null;
  const embeddedControl = document.getElementById('control');
  const initialControl: ControlBootstrap = embeddedControl?.textContent
    ? JSON.parse(embeddedControl.textContent)
    : defaultControl;
  createRoot(container).render(
    <App initialRun={initialRun} initialLore={initialLore} initialControl={initialControl} />,
  );
}

start();
