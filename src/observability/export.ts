import { assertExportRevision, exportPageBytes, exportPageRecords, exportPages, exportRecords, exportShape,
  type ExportRecord, type ExportShape } from '../policy/observations.ts';
import type { RunMarker } from '../state/read-model.ts';

export { exportRecords } from '../policy/observations.ts';
export type { ExportRecord } from '../policy/observations.ts';
export interface OfflinePage { marker: RunMarker; records: ExportRecord[] }

export interface OfflineReader<T> {
  start(): { marker: RunMarker; value: T };
  marker(): RunMarker;
}

export function offline<T extends object>(reader: OfflineReader<T>,
  render: (value: T, pages: readonly OfflinePage[], shape: ExportShape) => string) {
  const start = reader.start();
  const marker = Object.freeze({ ...start.marker });
  const value = start.value;
  const shape = exportShape(value);
  const groups = exportPages(exportRecords(value), exportPageRecords, exportPageBytes);
  const pages = groups.map(records => {
    assertExportRevision(marker, reader.marker());
    return { marker, records };
  });
  if (!pages.length) {
    assertExportRevision(marker, reader.marker());
    pages.push({ marker, records: [] });
  }
  const html = render(value, pages, shape);
  if (Buffer.byteLength(html, 'utf8') > exportPageBytes) throw new Error('Offline export exceeds the page byte limit');
  assertExportRevision(marker, reader.marker());
  return { marker, pages, shape, html };
}
