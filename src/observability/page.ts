import client from './client.generated.ts';
import { openRunReader } from '../state/read-model.ts';
import { offline } from './export.ts';
import { projectQueries, type Snapshot } from './projection.ts';
import { style } from './style.ts';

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
  const reader = openRunReader(file);
  return offline({
    start: () => reader.snapshot(queries => ({ marker: queries.marker, value: projectQueries(queries) })),
    marker: () => reader.marker(),
  }, snapshot => page(snapshot)).html;
}
