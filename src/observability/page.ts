import type { SourceOverview } from '../contracts.ts';
import client, { css as clientCss } from './client.generated.ts';
import type { DashboardSnapshot } from './model.ts';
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

export function renderDashboardPage(
  snapshot: DashboardSnapshot,
  lore: SourceOverview | null,
  live = true,
): string {
  const loreTag = lore ? `\n<script type="application/json" id="lore">${encoded(lore)}</script>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AAMF · ${escapeHtml(snapshot.run?.name ?? 'Migration')}</title>
<style>${clientCss}${dashboardCss}</style></head>
<body data-live="${live}"><div id="app"><noscript>Enable JavaScript to view the AAMF dashboard.</noscript></div>
<script type="application/json" id="snapshot">${encoded(snapshot)}</script>${loreTag}
<script>${client}</script></body></html>`;
}
