import type { Snapshot } from '../projection.ts';
import { h } from './dom.ts';

type Rows = readonly object[];
interface Table { title: string; rows: Rows; details?: (row: Record<string, unknown>) => unknown }

const pageSize = 200;
const flags = new Set(['passed', 'skipped', 'needsReverify']);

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
const bad = (key: string, value: unknown) => (key === 'passed' && !value) || (key === 'error' && Boolean(value)) || value === 'failed' || value === 'rejected';

function tables(run: Snapshot): Record<string, Table[]> {
  return {
    Activity: [
      {
        title: 'Sessions',
        rows: run.sessions.map(s => ({
          id: s.id, started: s.started, ended: s.ended, outcome: s.outcome,
          interruptedAt: s.interruptedAt, profile: s.profile, planning: s.planning,
          retryTarget: s.retryTarget, retryModel: s.retryModel,
        })),
        details: s => ({
          session: s,
          steps: run.steps.filter(step => step.session === s.id),
          usage: run.bySession.find(u => u.key === s.id),
        }),
      },
      { title: 'Unit states', rows: run.unitStates },
      { title: 'Task states', rows: run.taskStates },
      {
        title: 'Steps',
        rows: run.steps,
        details: step => ({
          step,
          invocations: run.invocations.filter(i => i.stepId === step.id),
          gateRuns: run.gateRuns.filter(g => g.stepId === step.id),
          findings: run.findings.filter(f => f.originStepId === step.id || f.resolvedStepId === step.id),
          outOfScopeEdits: run.outOfScopeEdits.filter(e => e.stepId === step.id),
        }),
      },
    ],
    Usage: [
      { title: 'All sessions', rows: [run.usage] },
      { title: 'Live usage', rows: [run.liveUsage] },
      { title: 'Usage coverage', rows: [{ ...run.coverage, simulatedCalls: run.simulatedCalls }] },
      { title: 'By model', rows: run.byModel },
      { title: 'By role', rows: run.byRole },
      { title: 'By session', rows: run.bySession },
      {
        title: 'Invocations',
        rows: run.invocations.map(i => ({
          id: i.id, stepId: i.stepId, role: i.role, job: i.job, model: i.model,
          inputTokens: i.inputTokens, outputTokens: i.outputTokens, cacheRead: i.cacheRead,
          cacheWrite: i.cacheWrite, cost: i.cost, error: i.error, startedAt: i.startedAt, endedAt: i.endedAt,
        })),
        details: row => run.invocations.find(i => i.id === row.id) ?? row,
      },
    ],
    Verification: [
      {
        title: 'Gate runs',
        rows: run.gateRuns.map(g => ({
          id: g.id, stepId: g.stepId, scope: g.scope, unitId: g.unitId, gateName: g.gateName,
          severity: g.severity, passed: g.passed, skipped: g.skipped, exitCode: g.exitCode,
          durationMs: g.durationMs, waiver: g.waiver,
        })),
        details: row => run.gateRuns.find(g => g.id === row.id) ?? row,
      },
      {
        title: 'Findings',
        rows: run.findings.map(f => ({
          id: f.id, unitId: f.unitId, taskId: f.taskId, originStepId: f.originStepId,
          code: f.code, severity: f.severity, category: f.category, repairGroup: f.repairGroup,
          status: f.status, deferredToStage: f.deferredToStage, paths: f.paths, message: f.message,
        })),
        details: row => run.findings.find(f => f.id === row.id) ?? row,
      },
      { title: 'Out-of-scope edits', rows: run.outOfScopeEdits },
    ],
    History: [
      { title: 'Checkpoints', rows: run.checkpoints },
      { title: 'All checkpoints', rows: run.allCheckpoints },
      { title: 'Exports and transitions', rows: run.exports },
      {
        title: 'Plans',
        rows: run.plans.map(p => ({
          revision: p.revision, generation: p.generation, planId: p.planId,
          parentRevision: p.parentRevision, status: p.status, reason: p.reason,
          triggerUnit: p.triggerUnit, units: p.plan.units.length, createdAt: p.createdAt,
        })),
        details: row => run.plans.find(p => p.revision === row.revision) ?? row,
      },
      { title: 'Source', rows: run.source ? [run.source] : [] },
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
    this.search = h('input', {
      type: 'search', placeholder: 'Filter tables in this tab', 'aria-label': 'Filter tables', class: 'ledger-search',
      oninput: () => { this.query = this.search.value.toLowerCase(); this.shown.clear(); this.render(); },
    });
    this.panel = h('div', { class: 'ledger-panel' });
    this.title = h('h2', {});
    this.record = h('pre', {});
    this.dialog = h('dialog', { class: 'record' },
      h('form', { method: 'dialog' }, h('button', { class: 'btn' }, 'Close')), this.title, this.record);
    this.root = h('div', { class: 'ledger' },
      h('div', { class: 'ledger-bar' }, this.tabs, this.search),
      h('p', { class: 'muted ledger-note' }, 'Times in Unix milliseconds · — not recorded · View opens the complete record at this revision.'),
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
