import { assertExportRevision, exportPageBytes, exportPageRecords, exportPages } from '../policy/observations.ts';
import type { RunMarker } from '../state/read-model.ts';

export interface ExportRecord { key: string; value: unknown }
export interface OfflinePage { marker: RunMarker; records: ExportRecord[] }

export interface OfflineReader<T> {
  start(): { marker: RunMarker; value: T };
  marker(): RunMarker;
}

export function exportRecords(value: object): ExportRecord[] {
  const records: ExportRecord[] = [];
  for (const [key, item] of Object.entries(value)) {
    if (Array.isArray(item)) {
      for (const value of item) records.push({ key, value });
    } else if (key === 'flow' && item && typeof item === 'object') {
      for (const [name, rows] of Object.entries(item)) {
        if (Array.isArray(rows)) for (const value of rows) records.push({ key: `${key}.${name}`, value });
      }
    } else {
      records.push({ key, value: item });
    }
  }
  return records;
}

export function offline<T extends object>(reader: OfflineReader<T>, render: (value: T) => string) {
  const { marker, value } = reader.start();
  const groups = exportPages(exportRecords(value), exportPageRecords, exportPageBytes);
  const pages = groups.map(records => {
    assertExportRevision(marker, reader.marker());
    return { marker, records };
  });
  if (!pages.length) {
    assertExportRevision(marker, reader.marker());
    pages.push({ marker, records: [] });
  }
  const html = render(value);
  if (Buffer.byteLength(html, 'utf8') > exportPageBytes) throw new Error('Offline export exceeds the page byte limit');
  assertExportRevision(marker, reader.marker());
  return { marker, pages, html };
}
