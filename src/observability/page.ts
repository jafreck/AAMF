import client from './client.generated.ts';
import type { Snapshot } from './projection.ts';
import { style } from './style.ts';

const encoded = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c');

export function page(snapshot: Snapshot) {
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AAMF · Migration</title>
<style>${style}</style>
<body><div id="app"><noscript>This page needs JavaScript to draw the migration.</noscript></div>
<script type="application/json" id="snapshot">${encoded(snapshot)}</script>
<script>${client}</script></body></html>`;
}
