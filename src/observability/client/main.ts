import type { FlowGroup, FlowNode, RunInvalidation, State, Sum, Usage } from '../model.ts';
import { count, coverage, duration, measured, money, plural } from '../scene/format.ts';
import type { Engine } from '../scene/layout.ts';
import { defaultOpen, rebind, scene, signature, type Scene } from '../scene/scene.ts';
import { context, sessionState } from './context.ts';
import { Details } from './details.ts';
import { h } from './dom.ts';
import { engine } from './engine.ts';
import { Graph, type Look } from './graph.ts';
import { Inspector, type Subject } from './inspector.ts';
import { Ledger } from './ledger.ts';
import { dashboardSnapshot, offlineSnapshot, parseInvalidation, refetch } from './revision.ts';
import { Timeline } from './timeline.ts';

type View = 'graph' | 'timeline' | 'ledger';
type Mode = 'unit' | 'task';
type Bulk = 'auto' | 'all' | 'none';
type Filter = State | 'retried';

const views: [View, string][] = [['graph', 'Graph'], ['timeline', 'Timeline'], ['ledger', 'Ledger']];
const modes: [Mode, string][] = [['unit', 'Units'], ['task', 'Tasks']];
const filters: Filter[] = ['running', 'failed', 'interrupted', 'waiting', 'done', 'retried'];
const unmeasured: Sum = { total: null, samples: 0 };
const idle: Usage = { calls: 0, input: unmeasured, output: unmeasured, cacheRead: unmeasured, cacheWrite: unmeasured, cost: unmeasured };

function seg<T extends string>(items: [T, string][], title: string, on: (value: T) => void) {
  const buttons = new Map<T, HTMLButtonElement>();
  const root = h('div', { class: 'seg', role: 'group', 'aria-label': title });
  for (const [value, label] of items) {
    const button = h('button', { onclick: () => { on(value); } }, label);
    buttons.set(value, button);
    root.append(button);
  }
  return {
    root,
    set(value: T) {
      for (const [key, button] of buttons) {
        button.classList.toggle('on', key === value);
        button.setAttribute('aria-pressed', String(key === value));
      }
    },
  };
}

function start() {
  const app = document.getElementById('app')!;
  const embedded = document.getElementById('snapshot')!;
  const pages = Array.from(document.querySelectorAll('script[data-export-page]'), page => JSON.parse(page.textContent!));
  const value: unknown = JSON.parse(embedded.textContent!);
  const initial = pages.length ? offlineSnapshot(value, pages) : value;
  if (!dashboardSnapshot(initial)) throw new Error('Invalid dashboard snapshot');
  let run = initial;
  const live = document.body.dataset.live === 'true' && location.protocol === 'http:';
  const details = new Details(live);
  let ctx = context(run, live);

  const state = {
    view: 'graph' as View,
    mode: 'unit' as Mode,
    bulk: 'auto' as Bulk,
    overrides: new Map<string, boolean>(),
    query: '',
    filters: new Set<Filter>(),
    selected: null as string | null,
    connection: live ? 'Connecting' : 'Offline snapshot',
  };
  let sc: Scene | null = null;
  let sceneKey = '';
  let focus: { center?: string; fit?: string[]; all?: boolean } = { all: true };

  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get('view') === 'timeline' || hash.get('view') === 'ledger') state.view = hash.get('view') as View;
  if (hash.get('mode') === 'task') state.mode = 'task';
  const wanted = hash.get('sel');
  if (wanted && kind(wanted)) state.selected = wanted;

  const graph = new Graph({
    pick: id => { select(id); },
    clear: () => { select(null); },
    toggle: id => { drill(id); },
  });
  const timeline = new Timeline({ pick: id => { select(id); } });
  const ledger = new Ledger();
  const inspector = new Inspector({ pick: id => { select(id, true); }, close: () => { select(null); } }, () => details);

  const identity = h('div', { class: 'ident' });
  const connection = h('span', { class: 'live' });
  const totals = h('div', { class: 'totals' });
  const strip = h('nav', { class: 'strip', 'aria-label': 'Stages' });
  const viewSeg = seg(views, 'View', value => { state.view = value; focus = { all: true }; sync(); update(); });
  const modeSeg = seg(modes, 'Graph level', value => { state.mode = value; state.bulk = 'auto'; state.overrides.clear(); graph.reset(); focus = { all: true }; sync(); update(); });
  const search = h('input', { type: 'search', class: 'search', placeholder: 'Search steps  ( / )', 'aria-label': 'Search steps',
    oninput: () => { state.query = search.value.trim().toLowerCase(); update(); } });
  const chips = h('div', { class: 'filters', role: 'group', 'aria-label': 'Filter by state' });
  const matches = h('span', { class: 'muted matches' });
  const expand = h('button', { class: 'btn', title: 'Open every unit', onclick: () => { state.bulk = 'all'; state.overrides.clear(); focus = { all: true }; update(); } }, 'Expand all');
  const collapse = h('button', { class: 'btn', title: 'Collapse every unit', onclick: () => { state.bulk = 'none'; state.overrides.clear(); focus = { all: true }; update(); } }, 'Collapse all');
  const fit = h('button', { class: 'btn', title: 'Fit everything (0)', onclick: () => { if (state.view === 'timeline') timeline.fit(); else graph.fit(); } }, 'Fit');
  const zoomIn = h('button', { class: 'btn icon', title: 'Zoom in (+)', 'aria-label': 'Zoom in', onclick: () => { if (state.view === 'timeline') timeline.zoom(1.5); else graph.zoom(1.25); } }, '+');
  const zoomOut = h('button', { class: 'btn icon', title: 'Zoom out (−)', 'aria-label': 'Zoom out', onclick: () => { if (state.view === 'timeline') timeline.zoom(1 / 1.5); else graph.zoom(0.8); } }, '−');
  const graphTools = h('div', { class: 'tools graph-only' }, modeSeg.root, expand, collapse);
  const viewTools = h('div', { class: 'tools nav-only' }, fit, zoomOut, zoomIn);
  const filterBar = h('div', { class: 'tools filter-bar' }, search, chips, matches);
  const toolbar = h('div', { class: 'toolbar' }, viewSeg.root, graphTools, filterBar, viewTools);

  const legend = h('div', { class: 'legend', 'aria-hidden': 'true' },
    ...(['done', 'running', 'failed', 'interrupted', 'ready', 'waiting'] as State[]).map(s => h('span', {}, h('i', { class: `sd s-${s}` }), s === 'running' ? 'work running' : s)),
    h('span', {}, h('b', { class: 'b-retry' }, '↻'), 'retries'),
    h('span', {}, h('b', { class: 'b-fan' }, '⑂'), 'repair fan-out'),
    h('span', { class: 'hint' }, 'running is work state · process liveness is shown above · drag or scroll to pan · ctrl/⌘+scroll to zoom · double-click a unit to open it'));
  const area = h('div', { class: 'area' }, graph.root, timeline.root, ledger.root, legend);
  const save = h('button', { class: 'btn', title: 'Download this snapshot as JSON', onclick: () => {
    const link = h('a', { download: `aamf-${run.revision}.json`, href: URL.createObjectURL(new Blob([JSON.stringify(run, null, 2)], { type: 'application/json' })) });
    link.click();
    setTimeout(() => { URL.revokeObjectURL(link.href); }, 1000);
  } }, 'Save JSON');
  app.replaceChildren(h('header', { class: 'top' },
    h('div', { class: 'brand' }, h('strong', {}, 'AAMF'), identity, connection, h('span', { class: 'grow' }), live ? h('a', { class: 'btn', href: '/report.md' }, 'Report') : null, save),
    totals, strip),
    toolbar, h('div', { class: 'main' }, area, inspector.root));

  function sync() {
    viewSeg.set(state.view);
    modeSeg.set(state.mode);
    area.dataset.view = state.view;
    graph.root.hidden = state.view !== 'graph';
    timeline.root.hidden = state.view !== 'timeline';
    ledger.root.hidden = state.view !== 'ledger';
    legend.hidden = state.view !== 'graph';
    graphTools.hidden = state.view !== 'graph';
    viewTools.hidden = state.view === 'ledger';
    filterBar.hidden = state.view === 'ledger';
    expand.hidden = collapse.hidden = state.mode !== 'task';
    const next = new URLSearchParams({ view: state.view, mode: state.mode });
    if (state.selected) next.set('sel', state.selected);
    history.replaceState(null, '', `#${next.toString()}`);
  }

  function kind(id: string): Subject['kind'] | null {
    if (ctx.groups.has(id)) return 'group';
    if (ctx.nodes.has(id)) return 'node';
    return id.startsWith('session:') && ctx.sessions.has(id.slice(8)) ? 'session' : null;
  }

  function select(id: string | null, reveal = false) {
    state.selected = id;
    if (id && reveal) {
      const node = ctx.nodes.get(id);
      if (node && state.view === 'graph') {
        if (state.mode === 'unit') { state.mode = 'task'; state.bulk = 'auto'; state.overrides.clear(); graph.reset(); }
        if (!isOpen(node.group)) state.overrides.set(node.group, true);
      }
      focus = { center: id };
    }
    sync();
    update();
  }

  function drill(id: string) {
    if (!ctx.groups.has(id)) return;
    if (state.mode === 'unit') {
      state.mode = 'task';
      state.bulk = 'auto';
      state.overrides.clear();
      graph.reset();
      state.overrides.set(id, true);
      focus = { fit: [id] };
      sync();
    } else {
      state.overrides.set(id, !isOpen(id));
      focus = { fit: [id] };
    }
    update();
  }

  let automatic = { flow: run.flow, open: defaultOpen(run.flow) };
  function isOpen(id: string) {
    if (state.mode === 'unit') return false;
    const override = state.overrides.get(id);
    if (override !== undefined) return override;
    if (automatic.flow !== run.flow) automatic = { flow: run.flow, open: defaultOpen(run.flow) };
    return state.bulk === 'all' ? true : state.bulk === 'none' ? false : automatic.open.has(id);
  }

  function subject(id: string | null): Subject | null {
    if (!id) return null;
    const type = kind(id);
    if (type === 'node') {
      const n = ctx.nodes.get(id)!;
      const g = ctx.groups.get(n.group);
      return { id, kind: 'node', title: n.label, subtitle: `${n.kind}${g ? ` · ${g.label}` : ''}`, state: n.state, outcome: n.outcome,
        attempts: n.attempts, retries: n.retries, findings: n.findings, usage: n.usage, started: n.started, ended: n.ended };
    }
    if (type === 'group') {
      const g = ctx.groups.get(id)!;
      const title = { setup: 'Setup · stages 0–2', unit: `Unit ${g.label}`, stage: `Stage ${g.stage} · ${g.label}` }[g.kind];
      return { id, kind: 'group', title,
        subtitle: g.caption, state: g.state, outcome: null, attempts: g.attempts, retries: g.retries, findings: g.findings,
        usage: g.usage, started: g.started, ended: g.ended };
    }
    if (type === 'session') {
      const s = ctx.sessions.get(id.slice(8))!;
      const own = run.attempts.filter(a => a.session === s.id);
      const began = run.invalidations.filter(i => i.session === s.id).map(i => i.generation);
      return { id, kind: 'session', title: `Session ${run.sessions.indexOf(s) + 1}`,
        subtitle: [s.id.slice(0, 8), began.length ? `started generation ${began.join(', ')}` : ''].filter(Boolean).join(' · '),
        state: sessionState(ctx, s), outcome: s.outcome, attempts: own.map(a => a.id),
        retries: own.length - new Set(own.map(a => a.work)).size,
        findings: own.reduce((sum, a) => sum + (ctx.findings.get(a.id)?.length ?? 0), 0),
        usage: run.bySession.find(u => u.key === s.id) ?? idle, started: s.started, ended: s.ended };
    }
    return null;
  }

  function matcher() {
    const q = state.query;
    const active = state.filters;
    const on = Boolean(q) || active.size > 0;
    const stateHit = (item: { state: string; retries: number }) => !active.size
      || [...active].some(f => f === 'retried' ? item.retries > 0 : item.state === f);
    const textHit = (...parts: string[]) => !q || parts.some(p => p.toLowerCase().includes(q));
    const node = (n: FlowNode) => stateHit(n) && textHit(n.label, n.id, n.caption, n.outcome ?? '');
    const hit = new Set<string>();
    let nodes = 0;
    for (const n of run.flow.nodes) if (node(n)) { nodes++; hit.add(n.group); }
    const group = (g: FlowGroup) => hit.has(g.id) || (stateHit(g) && textHit(g.label, g.id, g.caption) && (Boolean(q) || !run.flow.nodes.some(n => n.group === g.id)));
    return { on, node, group, nodes };
  }

  function look(m: ReturnType<typeof matcher>): Look {
    return {
      selected: state.selected,
      toggles: state.mode === 'task',
      dim: item => m.on && !('group' in item ? m.node(item) : m.group(item)),
    };
  }

  function header() {
    const began = run.invalidations.find(i => i.generation === run.generation)?.session;
    identity.replaceChildren(`Run ${run.id.slice(0, 8)} · `,
      began ? h('button', { class: 'link', title: 'Show the session that started this generation', onclick: () => {
        state.view = 'timeline';
        select(`session:${began}`, true);
      } }, `generation ${run.generation}`) : `generation ${run.generation}`,
      ` · revision ${run.revision}`);
    const running = run.flow.nodes.some(n => n.state === 'running');
    connection.className = `live ${live ? 'idle' : 'off'}`;
    const liveness = run.liveness === 'unknown' ? 'liveness unknown' : run.liveness === 'stopped' ? 'stopped' : 'no session';
    connection.textContent = live ? `${state.connection}${state.connection === 'Live' ? ` · ${liveness}` : ''}` : state.connection;
    const u = run.usage;
    let first = Infinity;
    for (const a of run.attempts) first = Math.min(first, a.started);
    const elapsed = run.attempts.length ? (running ? ctx.now : ctx.latest) - first : null;
    const retries = run.attempts.length - new Set(run.attempts.map(a => a.work)).size;
    const stat = (label: string, value: string, note = '') => h('div', { class: 'tot' }, h('small', {}, label), h('strong', {}, value), note && h('small', {}, note));
    const total = (label: string, value: string, note = '') =>
      stat(label, value, [note, run.generation > 1 ? 'all generations' : ''].filter(Boolean).join(' · '));
    totals.replaceChildren(
      total('Elapsed', duration(elapsed)),
      total('Cost', measured(u.cost, money), coverage(u.calls, u.cost)),
      total('Tokens in / out', `${measured(u.input, count)} / ${measured(u.output, count)}`, coverage(u.calls, u.input, u.output)),
      total('Agent calls', String(u.calls)),
      total('Attempts', String(run.attempts.length), retries ? plural(retries, 'retry', 'retries') : ''),
      stat('Obligations', `${run.assurance.filter(a => a.atHead).length}/${run.assurance.length}`, 'witnessed at head'),
    );
    strip.replaceChildren(...run.flow.stages.map(s => h('button', {
      class: `stg s-${s.state}${s.target !== null && state.selected === s.target ? ' sel' : ''}`,
      title: `${s.label}: ${s.state}`,
      onclick: () => {
        if (s.target !== null) select(s.target, true);
        else { state.view = 'graph'; focus = { all: true }; sync(); update(); }
      },
    }, h('i', { class: `sd s-${s.state}` }), h('span', { class: 'sn' }, `${s.stage} ${s.label}`),
    h('small', {}, [s.attempts.length ? plural(s.attempts.length, 'attempt') : null, s.retries ? `↻${s.retries}` : null, s.usage.cost.total === null ? null : money(s.usage.cost.total)].filter(Boolean).join(' · ')))));
  }

  let chipKey = '';
  function chipBar() {
    const counts = Map.groupBy(run.flow.nodes, n => n.state);
    const retried = run.flow.nodes.filter(n => n.retries > 0).length;
    const key = filters.map(f => `${f}${f === 'retried' ? retried : counts.get(f)?.length ?? 0}${state.filters.has(f)}`).join();
    if (key === chipKey) return;
    chipKey = key;
    chips.replaceChildren(...filters.filter(f => f === 'retried' ? retried : counts.get(f)?.length || state.filters.has(f)).map(f => h('button', {
      class: `chip fl s-${f}${state.filters.has(f) ? ' on' : ''}`, 'aria-pressed': String(state.filters.has(f)),
      onclick: () => { if (state.filters.has(f)) state.filters.delete(f); else state.filters.add(f); chipKey = ''; update(); },
    }, f === 'retried' ? `↻ retried ${retried}` : `${f} ${counts.get(f)?.length ?? 0}`)));
  }

  function update() {
    ctx = context(run, live);
    details.bind({ runId: run.id, revision: run.revision });
    if (state.selected && !kind(state.selected)) state.selected = null;
    header();
    chipBar();
    const m = matcher();
    matches.textContent = m.on ? plural(m.nodes, 'match', 'matches') : '';
    const l = look(m);
    inspector.show(ctx, subject(state.selected));
    if (state.view === 'graph') {
      graphView(l);
      return;
    }
    if (state.view === 'timeline') {
      timeline.show(ctx, l);
      if (focus.center) timeline.center(focus.center);
    } else {
      ledger.show(run);
    }
    focus = {};
  }

  let layouts: Engine | null = null;
  let pending: { key: string; token: number } | null = null;
  let token = 0;
  function graphView(l: Look) {
    const flow = run.flow;
    const open = new Set(flow.groups.filter(g => isOpen(g.id)).map(g => g.id));
    const key = signature(flow, open);
    if (sc && key === sceneKey) {
      if (pending) {
        token++;
        pending = null;
        graph.busy(false);
      }
      sc = rebind(sc, flow);
      graph.show(sc, ctx, l);
      if (focus.fit) graph.fit(focus.fit);
      else if (focus.center) graph.center(focus.center);
      else if (focus.all) graph.fit();
      focus = {};
      return;
    }
    if (pending?.key === key) return;
    const mine = ++token;
    pending = { key, token: mine };
    graph.busy(true);
    const previous = sc ?? undefined;
    const layout = layouts ??= engine();
    Promise.resolve().then(() => scene(flow, open, layout, previous)).then(next => {
      if (mine !== token) return;
      pending = null;
      graph.busy(false);
      sc = next;
      sceneKey = key;
      if (state.view === 'graph') update();
    }, (error: unknown) => {
      if (mine !== token) return;
      pending = null;
      graph.fail(error instanceof Error ? error.message : String(error));
    });
  }

  window.addEventListener('keydown', event => {
    const target = event.target as HTMLElement;
    const typing = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA';
    if (event.key === '/' && !typing) { event.preventDefault(); search.focus(); }
    else if (event.key === 'Escape') {
      if (typing) target.blur();
      else if (state.selected) select(null);
    }
  });

  sync();
  update();
  if (live) {
    const stream = new EventSource('/events');
    let request = 0;
    stream.onmessage = event => {
      let invalidation: RunInvalidation;
      try { invalidation = parseInvalidation(JSON.parse(event.data)); }
      catch { state.connection = 'Disconnected · invalid update'; header(); return; }
      if (invalidation.availability !== 'ready') {
        state.connection = `Unavailable · ${invalidation.availability}`;
        header();
        return;
      }
      state.connection = 'Live';
      const current = ++request;
      void refetch(async () => {
        const response = await fetch('/api/snapshot', { cache: 'no-store' });
        if (!response.ok) throw new Error(String(response.status));
        const next: unknown = await response.json();
        if (!dashboardSnapshot(next)) throw new Error('Invalid dashboard snapshot');
        return next;
      }, run, invalidation).then(next => {
        if (current !== request) return;
        if (next) run = next;
        update();
      }, () => {
        if (current !== request) return;
        state.connection = 'Disconnected · snapshot unavailable';
        header();
      });
    };
    stream.onerror = () => { state.connection = 'Disconnected · retrying'; header(); };
  }
}

start();
