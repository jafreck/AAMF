import client from './client.generated.ts';
import type { ExportShape } from '../policy/observations.ts';
import { openRunReader, type RunMarker } from '../state/read-model.ts';
import { offline, type OfflinePage } from './export.ts';
import { projectQueries, type Snapshot } from './projection.ts';
import { style } from './style.ts';

const encoded = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c');

function htmlPage(live: boolean, embedded: string) {
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AAMF · Migration</title>
<style>${style}</style>
<body data-live="${live}"><div id="app"><noscript>This page needs JavaScript to draw the migration.</noscript></div>
${embedded}
<script>${client}</script></body></html>`;
}

export function page(snapshot: Snapshot, live = false) {
  return htmlPage(live, `<script type="application/json" id="snapshot">${encoded(snapshot)}</script>`);
}

export function offlinePage(marker: RunMarker, pages: readonly OfflinePage[], shape: ExportShape) {
  const manifest = `<script type="application/json" id="snapshot">${encoded({ marker, pages: pages.length, shape })}</script>`;
  const embedded = pages.map((page, index) =>
    `<script type="application/json" data-export-page="${index}">${encoded(page)}</script>`);
  return htmlPage(false, [manifest, ...embedded].join('\n'));
}

export function html(file: string) {
  const reader = openRunReader(file);
  return offline({
    start: () => reader.snapshot(queries => ({ marker: queries.marker, value: projectQueries(queries) })),
    marker: () => reader.marker(),
  }, (snapshot, pages, shape) => offlinePage(snapshot.marker, pages, shape)).html;
}
