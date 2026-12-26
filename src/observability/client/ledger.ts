import type { Snapshot } from '../projection.ts';
import { h } from './dom.ts';

type Rows = readonly object[];
interface Table { title: string; rows: Rows; details?: (row: Record<string, unknown>) => unknown }

const pageSize = 200;
const flags = new Set(['applicable', 'passed', 'skipped', 'hasError', 'hasBaseline', 'witnessed', 'atHead']);

function text(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (Array.isArray(value)) return value.join(', ') || '—';
  if (typeof value === 'object' && 'total' in value && 'samples' in value && typeof value.samples === 'number') {
    const { total, samples } = value;
    return `${text(total)} (${samples})`;
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

const cell = (key: string, value: unknown) => flags.has(key) ? (value ? 'yes' : 'no') : text(value);
const bad = (key: string, value: unknown) => (key === 'passed' && !value) || (key === 'hasError' && Boolean(value)) || value === 'failed';

function tables(run: Snapshot): Record<string, Table[]> {
  return {
    Activity: [
      { title: 'Sessions', rows: run.sessions, details: s => ({ session: s, attempts: run.attempts.filter(a => a.session === s.id), usage: run.bySession.find(u => u.key === s.id) }) },
      { title: 'Attempts', rows: run.attempts, details: a => ({ attempt: a,
        work: run.work.find(x => x.id === a.work),
        dependencies: run.dependencies.filter(d => d.work === a.work),
        assignments: run.assignments.filter(x => x.attempt === a.id),
        invocations: run.invocations.filter(x => x.attempt === a.id),
        verifications: run.verifications.filter(v => v.attempt === a.id),
        gates: run.gates.filter(g => g.attempt === a.id),
        findings: run.findings.filter(f => f.attempt === a.id),
        decision: run.decisions.find(d => d.attempt === a.id) }) },
      { title: 'Assignments', rows: run.assignments },
      { title: 'Work', rows: run.work },
    ],
    Usage: [
      { title: 'All sessions', rows: [run.usage] },
      { title: 'Usage coverage', rows: [{ ...run.coverage, simulatedCalls: run.simulatedCalls, unknownCostCount: run.unknownCostInvocations.length }] },
      { title: 'Invocations with unknown cost', rows: run.unknownCostInvocations },
      { title: 'By routed model', rows: run.byModel },
      { title: 'By observed model', rows: run.byObservedModel },
      { title: 'By role', rows: run.byRole },
      { title: 'By session', rows: run.bySession },
      { title: 'Invocations', rows: run.invocations },
    ],
    Assurance: [
      { title: 'Current obligations', rows: run.assurance },
      { title: 'Assurance settlements', rows: run.settlements },
      { title: 'Verification trees · subject vs actual', rows: run.verifications },
      { title: 'Gates', rows: run.gates },
      { title: 'Witnesses', rows: run.witnesses },
      { title: 'All obligations', rows: run.obligations },
    ],
    Convergence: [
      { title: 'Oracle and verification attempts', rows: run.convergence },
      { title: 'Findings', rows: run.findings },
      { title: 'Finding disposition', rows: run.repairs },
      { title: 'Repair packages', rows: run.packages },
      { title: 'Independent confirmations', rows: run.confirmations },
      { title: 'Boundaries', rows: run.boundaries },
      { title: 'Invalidations', rows: run.invalidations },
      { title: 'Retained units', rows: run.retained },
      { title: 'Retained tasks', rows: run.retainedTasks },
    ],
    History: [
      { title: 'Exports', rows: run.exports },
      { title: 'Decisions', rows: run.decisions },
      { title: 'Stream effects', rows: run.effects },
      { title: 'Boundary members', rows: run.members },
      { title: 'Plans', rows: run.plans },
      { title: 'Sources', rows: run.sources },
      { title: 'Objects', rows: run.objects },
      { title: 'Stream tips', rows: run.tips },
      { title: 'Versioned dependencies', rows: run.dependencies },
      { title: 'Composition inputs', rows: run.compositions },
    ],
  };
}

export class Ledger {
  readonly root: HTMLElement;
  private run!: Snapshot;
  private tab = 'Activity';
  private query = '';
  private shown = new Map<string, number>();
  private tabs: HTMLElement;
  private search: HTMLInputElement;
  private panel: HTMLElement;
  private dialog: HTMLDialogElement;
  private title: HTMLElement;
  private record: HTMLElement;

  constructor() {
    this.tabs = h('nav', { class: 'ledger-tabs' });
    this.search = h('input', { type: 'search', placeholder: 'Filter tables in this tab', 'aria-label': 'Filter tables', class: 'ledger-search',
      oninput: () => { this.query = this.search.value.toLowerCase(); this.shown.clear(); this.render(); } });
    this.panel = h('div', { class: 'ledger-panel' });
    this.title = h('h2', {});
    this.record = h('pre', {});
    this.dialog = h('dialog', { class: 'record' },
      h('form', { method: 'dialog' }, h('button', { class: 'btn' }, 'Close')), this.title, this.record);
    this.root = h('div', { class: 'ledger' },
      h('div', { class: 'ledger-bar' }, this.tabs, this.search),
      h('p', { class: 'muted ledger-note' }, 'Times in Unix milliseconds · — not recorded · View opens the complete record at this revision. Free-form text is not part of this snapshot.'),
      this.panel, this.dialog);
  }

  show(run: Snapshot) {
    this.run = run;
    this.render();
  }

  private render() {
    const sets = tables(this.run);
    this.tabs.replaceChildren(...Object.keys(sets).map(key => h('button', {
      class: key === this.tab ? 'on' : '', 'aria-pressed': String(key === this.tab),
      onclick: () => { this.tab = key; this.search.value = ''; this.query = ''; this.shown.clear(); this.render(); },
    }, key)));
    const top = this.panel.scrollTop;
    this.panel.replaceChildren(...sets[this.tab].map(t => this.table(t)));
    this.panel.scrollTop = top;
  }

  private table(t: Table) {
    const all = t.rows as readonly Record<string, unknown>[];
    const rows = this.query ? all.filter(r => JSON.stringify(r).toLowerCase().includes(this.query)) : all;
    const limit = this.shown.get(t.title) ?? pageSize;
    const out = h('section', { class: 'lt' }, h('h3', {}, `${t.title} · ${rows.length}${rows.length === all.length ? '' : ` of ${all.length}`}`));
    if (!rows.length) return out;
    const columns = Object.keys(rows[0]);
    const grid = h('table', {});
    grid.append(h('thead', {}, h('tr', {}, h('th', {}, ''), ...columns.map(c => h('th', {}, c)))));
    grid.append(h('tbody', {}, ...rows.slice(0, limit).map(record => h('tr', {},
      h('td', {}, h('button', { class: 'view', onclick: () => { this.open(t.title, t.details ? t.details(record) : record); } }, 'View')),
      ...columns.map(key => h('td', { class: bad(key, record[key]) ? 'bad' : '', title: cell(key, record[key]) }, cell(key, record[key])))))));
    out.append(h('div', { class: 'scroll' }, grid));
    if (rows.length > limit) {
      out.append(h('button', { class: 'btn more', onclick: () => { this.shown.set(t.title, limit + pageSize); this.render(); } }, `Show ${Math.min(pageSize, rows.length - limit)} more of ${rows.length - limit}`));
    }
    return out;
  }

  private open(title: string, value: unknown) {
    this.title.textContent = `${title} · revision ${this.run.revision}`;
    this.record.textContent = JSON.stringify(value, null, 2);
    this.dialog.showModal();
  }
}
