import type { SourceOverview } from '../contracts.ts';
import client, { css as clientCss } from './client.generated.ts';
import type { ControlStateResponse, DashboardSnapshot } from './model.ts';
import { style as dashboardCss } from './style.ts';

const encoded = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c');

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export interface PageBootstrapControl extends ControlStateResponse {
  readonly token: string;
}

export function renderDashboardPage(
  snapshot: DashboardSnapshot,
  lore: SourceOverview | null,
  control?: PageBootstrapControl,
): string {
  const titleName = snapshot.run?.name ?? control?.config?.name ?? 'Migration';
  const loreTag = lore ? `\n<script type="application/json" id="lore">${encoded(lore)}</script>` : '';
  const controlTag = control ? `\n<script type="application/json" id="control">${encoded(control)}</script>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RAA · ${escapeHtml(titleName)}</title>
<style>${clientCss}${dashboardCss}</style></head>
<body><div id="app"><noscript>Enable JavaScript to view the RAA dashboard.</noscript></div>
<script type="application/json" id="snapshot">${encoded(snapshot)}</script>${loreTag}${controlTag}
<script>${client}</script></body></html>`;
}
