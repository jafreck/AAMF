// Minimal DOM helpers. Ledger values reach the page only as text nodes or escaped
// SVG text, never as markup, URLs or executable script.

type Kid = Node | string | number | null | undefined | false;
type Prop = string | number | boolean | null | undefined | ((event: Event) => void);

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K, props: Record<string, Prop> = {}, ...kids: Kid[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (typeof value === 'function') element.addEventListener(key.slice(2), value);
    else if (key === 'class') element.className = String(value);
    else element.setAttribute(key, value === true ? '' : String(value));
  }
  for (const kid of kids) if (kid !== null && kid !== undefined && kid !== false) element.append(typeof kid === 'number' ? String(kid) : kid);
  return element;
}

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (value: string) => value.replace(/[&<>"']/g, c => entities[c]);

export function clip(text: string, max: number) {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

export function clear(element: Element) {
  element.replaceChildren();
}
