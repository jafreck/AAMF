import client from './client.generated.ts';
import { inspect, type Snapshot } from './projection.ts';
import { style } from './style.ts';

// Two pages share one document: the live server (data-live="true", which adds
// /events and /api/attempts) and the static report. The snapshot is embedded as
// JSON and rendered by the bundled client; it holds no free-form private text.
export function page(snapshot: Snapshot, live = false) {
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AAMF · Migration</title>
<style>${style}</style>
<body data-live="${live}"><div id="app"><noscript>This page needs JavaScript to draw the migration.</noscript></div>
<script type="application/json" id="snapshot">${JSON.stringify(snapshot).replaceAll('<', '\\u003c')}</script>
<script>${client}</script></body></html>`;
}

export function html(file: string) {
  return page(inspect(file));
}
