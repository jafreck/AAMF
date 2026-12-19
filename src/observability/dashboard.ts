import { inspect, type Snapshot } from './projection.ts';

// Serialized into both pages. Keep this function self-contained and render
// database values only as text, never as markup, URLs or executable script.
function dashboard() {
  const el = (id: string) => document.getElementById(id)!;
  const search = el('search') as HTMLInputElement;
  const panel = el('panel');
  const dialog = el('detail') as HTMLDialogElement;
  let run: Snapshot = JSON.parse(el('snapshot').textContent!);
  let unitId = '';

  function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
    const item = document.createElement(tag);
    item.textContent = text;
    return item;
  }
  function button(text: string, action: () => void) {
    const item = node('button', text);
    item.onclick = action;
    return item;
  }
  function show(title: string, value: unknown) {
    el('title').textContent = `${title} · revision ${run.revision}`;
    el('record').textContent = JSON.stringify(value, null, 2);
    dialog.showModal();
  }
  function text(value: unknown): string {
    if (value === null) return '—';
    if (Array.isArray(value)) return value.join(', ') || '—';
    if (typeof value === 'object') {
      const { total, samples } = value as { total: number | null; samples: number };
      return `${text(total)} (${samples})`;
    }
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  function table(title: string, rows: Record<string, unknown>[], details = (row: Record<string, unknown>): unknown => row) {
    const query = search.value.toLowerCase();
    const visible = query ? rows.filter(r => JSON.stringify(r).toLowerCase().includes(query)) : rows;
    panel.append(node('h2', `${title} · ${visible.length}`));
    if (!visible.length) return;
    const columns = Object.keys(visible[0]);
    const container = node('div');
    container.className = 'scroll';
    const grid = node('table');
    const header = grid.createTHead().insertRow();
    for (const key of ['Inspect', ...columns]) header.append(node('th', key));
    const body = grid.createTBody();
    for (const record of visible) {
      const row = body.insertRow();
      row.insertCell().append(button('View', () => show(title, details(record))));
      for (const key of columns) {
        const value = record[key];
        const cell = row.insertCell();
        cell.textContent = ['applicable', 'passed', 'hasError'].includes(key) ? (value ? 'yes' : 'no') : text(value);
        if ((key === 'passed' && !value) || (key === 'hasError' && value) || value === 'failed') cell.className = 'bad';
      }
    }
    container.append(grid);
    panel.append(container);
  }
  function graph() {
    if (!run.plan) {
      panel.append(node('p', 'No applicable plan.'));
      return;
    }
    const units = run.plan.units;
    const selected = units.find(u => u.id === unitId) ?? units[0];
    const list = node('div');
    list.className = 'graph';
    const choose = (id: string) => { unitId = id; render(); };
    for (const unit of units) {
      const card = node('article');
      const select = button(unit.id, () => choose(unit.id));
      select.setAttribute('aria-pressed', String(selected === unit));
      card.append(select, node('p', `${unit.mode} · ${unit.tasks.length} tasks · ${unit.published ? 'published #' + unit.published : 'no unit tip'}`));
      if (unit.integrated) card.append(node('p', `Integrated #${text(unit.integrated)}`));
      if (unit.retained) card.append(node('p', `Retained #${text(unit.retained)}`));
      if (!unit.dependsOn.length) card.append(node('small', 'No prerequisites'));
      for (const id of unit.dependsOn) card.append(button(`← ${id}`, () => choose(id)));
      list.append(card);
    }
    panel.append(node('h2', 'Unit graph · arrows point to prerequisites'), list);
    table(`${selected.id} · ${selected.root}`, selected.tasks);
    table('Stream tips', run.tips);
    table('Versioned dependencies', run.dependencies);
    table('Composition inputs', run.compositions);
  }
  const views = {
    Plan: graph,
    Activity() {
      table('Sessions', run.sessions, session => ({ session,
        attempts: run.attempts.filter(a => a.session === session.id), usage: run.bySession.find(u => u.key === session.id) }));
      table('Attempts', run.attempts, attempt => ({ attempt,
        work: run.work.find(w => w.id === attempt.work),
        dependencies: run.dependencies.filter(d => d.work === attempt.work),
        assignments: run.assignments.filter(a => a.attempt === attempt.id),
        invocations: run.invocations.filter(i => i.attempt === attempt.id),
        verifications: run.verifications.filter(v => v.attempt === attempt.id),
        gates: run.gates.filter(g => g.attempt === attempt.id),
        findings: run.findings.filter(f => f.attempt === attempt.id),
        decision: run.decisions.find(d => d.attempt === attempt.id),
      }));
      table('Assignments', run.assignments);
      table('Work', run.work);
    },
    Usage() {
      panel.append(node('p', 'Reported totals (calls with measurements). Missing usage is not zero. Cache reads and writes are input subsets.'));
      table('All sessions', [run.usage]);
      table('By model', run.byModel);
      table('By role', run.byRole);
      table('By session', run.bySession);
      table('Invocations', run.invocations);
    },
    Assurance() {
      panel.append(node('p', 'Witnessed includes any applicable acceptance for this plan; atHead requires the exact integration acceptance.'));
      table('Current obligations', run.assurance);
      table('Verification trees · subject vs actual', run.verifications);
      table('Gates', run.gates);
      table('Witnesses', run.witnesses);
      table('All obligations', run.obligations);
    },
    Convergence() {
      table('Oracle and verification attempts', run.convergence);
      table('Findings', run.findings);
      table('Finding disposition', run.repairs);
      table('Repair packages', run.packages);
      table('Independent confirmations', run.confirmations);
      table('Boundaries', run.boundaries);
      table('Invalidations', run.invalidations);
      table('Retained units', run.retained);
      table('Retained tasks', run.retainedTasks);
    },
    History() {
      table('Exports', run.exports);
      table('Decisions', run.decisions);
      table('Stream effects', run.effects);
      table('Boundary members', run.members);
      table('Plans', run.plans);
      table('Sources', run.sources);
      table('Objects', run.objects);
    },
  };
  let active: keyof typeof views = 'Plan';
  function render() {
    el('identity').textContent = `Run ${run.id} · generation ${run.generation} · revision ${run.revision} · owner ${run.owner ?? 'none'}`;
    el('head').textContent = run.head ? `Head #${text(run.head.id)} · ${text(run.head.oid)} · tree ${text(run.head.tree)}` : 'No integration head';
    el('summary').textContent = `${run.sessions.length} sessions · ${run.attempts.length} attempts · ${run.usage.calls} calls · ${run.assurance.filter(a => a.atHead).length}/${run.assurance.length} obligations witnessed at head`;
    for (const tab of el('tabs').children) tab.setAttribute('aria-pressed', String(tab.textContent === active));
    panel.replaceChildren();
    views[active]();
  }
  for (const key of Object.keys(views) as (keyof typeof views)[]) {
    el('tabs').append(button(key, () => { active = key; search.value = ''; render(); }));
  }
  el('save').onclick = () => {
    const link = node('a');
    link.download = `aamf-${run.revision}.json`;
    link.href = URL.createObjectURL(new Blob([JSON.stringify(run, null, 2)], { type: 'application/json' }));
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  search.oninput = render;
  render();
  if (document.body.dataset.live === 'true' && location.protocol === 'http:') {
    const stream = new EventSource('/events');
    stream.onmessage = event => {
      run = JSON.parse(event.data);
      el('status').textContent = 'Live';
      render();
    };
    stream.onerror = () => { el('status').textContent = 'Disconnected · retrying'; };
  }
}

export function page(snapshot: Snapshot, live = false) {
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AAMF · Operator console</title>
<style>
*{box-sizing:border-box}body{background:#f3f5f4;color:#163631;margin:0;font:15px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}
header{background:#10352f;color:white;padding:24px 4vw}h1{font-size:24px;margin:0}h2{font-size:17px;margin:24px 0 8px}
#status{float:right;color:#a7efca}#identity,#head,small{font-size:13px}#head{font-family:monospace}
main{padding:20px 4vw}nav,.controls{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}
button,input{border:1px solid #c3d4ce;background:white;color:#134639;border-radius:6px;padding:7px 12px;font:inherit}
button{cursor:pointer;font-weight:600}button:hover,button[aria-pressed=true]{background:#17664f;color:white}
input{flex:1;min-width:140px}.graph{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px}
article,.scroll,dialog{background:white;border:1px solid #d2ded9;border-radius:9px}article{padding:14px}
article p{font-size:13px}.scroll{overflow:auto;max-height:60vh}table{font-size:14px;text-align:left;border-spacing:0;width:100%}
td,th{border-bottom:1px solid #e7eeeb;padding:6px 12px;white-space:nowrap;max-width:30ch;overflow:hidden;text-overflow:ellipsis}
th{position:sticky;top:0;background:#e3eee9}tr:hover{background:#f1f8f5}.bad{color:#a1230b;font-weight:bold}
dialog{width:min(90vw,900px);color:inherit}dialog::backdrop{background:#10352f80}pre{white-space:pre-wrap}
</style>
<body data-live="${live}"><header><strong id="status">${live ? 'Connecting' : 'Offline snapshot'}</strong>
<h1>AAMF · Operator console</h1><p id="identity"></p><div id="head"></div><div id="summary"></div></header>
<main><nav id="tabs"></nav><div class="controls"><input id="search" type="search" placeholder="Filter tables in this view" aria-label="Filter tables">
<button id="save">Save JSON</button>${live ? '<a href="/report.md">Markdown report</a>' : ''}</div>
<small>Times in Unix milliseconds · — not recorded · View opens the complete record at this revision</small>
<section id="panel"></section></main>
<dialog id="detail"><form method="dialog"><button>Close</button></form><h2 id="title"></h2><pre id="record"></pre></dialog>
<script type="application/json" id="snapshot">${JSON.stringify(snapshot).replaceAll('<', '\\u003c')}</script>
<script>(${dashboard.toString()})()</script></body></html>`;
}

export function html(file: string) {
  return page(inspect(file));
}
