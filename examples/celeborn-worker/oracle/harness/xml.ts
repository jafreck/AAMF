import { SaxesParser } from '../generated/vendor.mjs';

export function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function parseXmlRecords(xmlText: string, recordTag: string): Array<Record<string, string>> | null {
  const parser = new SaxesParser({ xmlns: false });
  const target = recordTag.toLowerCase();
  const records: Array<Record<string, string>> = [];
  const stack: string[] = [];
  let currentRecord: Record<string, string> | null = null;
  let currentField: string | null = null;
  let currentText = '';
  let failed = false;

  parser.on('error', () => {
    failed = true;
  });
  parser.on('opentag', tag => {
    const name = tag.name.toLowerCase();
    stack.push(name);
    if (name === target) {
      currentRecord = {};
    } else if (currentRecord && stack.length >= 2 && stack[stack.length - 2] === target) {
      currentField = name;
      currentText = '';
    }
  });
  parser.on('text', text => {
    if (currentField !== null) currentText += text;
  });
  parser.on('closetag', tag => {
    const name = tag.name.toLowerCase();
    if (currentRecord && currentField === name) {
      currentRecord[currentField] = currentText;
      currentField = null;
      currentText = '';
    } else if (name === target && currentRecord) {
      records.push(currentRecord);
      currentRecord = null;
    }
    stack.pop();
  });

  try {
    parser.write(xmlText).close();
  } catch {
    return null;
  }
  return failed ? null : records;
}

export function parseXmlTagValues(xmlText: string, parentTag: string, childTag: string): string[] {
  const records = parseXmlRecords(xmlText, parentTag);
  if (!records) return [];
  const key = childTag.toLowerCase();
  const values: string[] = [];
  for (const record of records) {
    if (record[key] !== undefined) values.push(record[key]);
  }
  return values;
}
