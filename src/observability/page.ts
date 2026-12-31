import { createHash } from 'node:crypto';
import type { DashboardLoreGraph } from '../contracts.ts';
import client, { css as clientCss } from './client.generated.ts';
import type { ControlBootstrap, DashboardSnapshot } from './model.ts';
import { style as dashboardCss } from './style.ts';

export const clientBundleJs = client;
export const clientBundleEtag = `"${createHash('sha256').update(client).digest('hex').slice(0, 16)}"`;

const encoded = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c');

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderDashboardPage(
  snapshot: DashboardSnapshot,
  lore: DashboardLoreGraph | null,
  control?: ControlBootstrap,
): string {
  const titleName = snapshot.run?.name ?? control?.config?.name ?? 'Migration';
  const loreTag = lore ? `\n<script type="application/json" id="lore">${encoded(lore)}</script>` : '';
  const controlTag = control ? `\n<script type="application/json" id="control">${encoded(control)}</script>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RewriteAlmostAnything · ${escapeHtml(titleName)}</title>
<style>${clientCss}${dashboardCss}</style></head>
<body><div id="app"><noscript>Enable JavaScript to view the RAA dashboard.</noscript></div>
<script type="application/json" id="snapshot">${encoded(snapshot)}</script>${loreTag}${controlTag}
<script src="/app.js"></script></body></html>`;
}
