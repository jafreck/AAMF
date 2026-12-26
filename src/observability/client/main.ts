import type { NonExecutingPhase, SessionLiveness } from '../../policy/observations.ts';
import type { SourceOverview } from '../../contracts.ts';
import type { FlowGroup, FlowNode, RunInvalidation, State, Sum, Usage } from '../model.ts';
import { count, coverage, duration, measured, money, plural } from '../scene/format.ts';
import type { Engine } from '../scene/layout.ts';
import {
  buildLoreModel, loreIndexScene, loreIndexSignature, loreMappingScene, loreMappingSignature, lorePlanFromFacts, rebindLoreIndex,
  type LoreIndexScene, type LoreMappingScene, type LoreMode, type LoreModel,
} from '../scene/lore.ts';
import { defaultOpen, rebind, scene, signature, type Scene } from '../scene/scene.ts';
import { context, sessionState, summarizeSteps } from './context.ts';
import { Details } from './details.ts';
import { h } from './dom.ts';
import { engine } from './engine.ts';
import { Graph, type Look } from './graph.ts';
import { Inspector, type Subject } from './inspector.ts';
import { Ledger } from './ledger.ts';
import { LoreGraph, type LoreLook } from './lore-graph.ts';
import { dashboardSnapshot, offlineSnapshot, parseInvalidation, refetch } from './revision.ts';
import { Timeline } from './timeline.ts';

type View = 'graph' | 'timeline' | 'ledger' | 'lore';
type Mode = 'unit' | 'task';
type Bulk = 'auto' | 'all' | 'none';
type Filter = State | 'retried';
type LoreFilter = 'cycles' | 'entry' | 'unresolved' | 'call' | 'type' | 'splits' | 'breaks' | 'cross';

const views: [View, string][] = [['graph', 'Graph'], ['lore', 'Lore'], ['timeline', 'Timeline'], ['ledger', 'Ledger']];
const modes: [Mode, string][] = [['unit', 'Units'], ['task', 'Tasks']];
const loreModes: [LoreMode, string][] = [['index', 'Index'], ['mapping', 'Mapping']];
const filters: Filter[] = ['running', 'failed', 'interrupted', 'waiting', 'done', 'retried'];
const loreIndexFilters: [LoreFilter, string][] = [
  ['cycles', 'cycles'], ['entry', 'entry points'], ['unresolved', 'unresolved'], ['call', 'call'], ['type', 'type'],
];
const loreMappingFilters: [LoreFilter, string][] = [
  ['splits', 'splits'], ['breaks', 'seam breaks'], ['cross', 'cross-unit'],
];
const unmeasured: Sum = { total: null, samples: 0 };
const idle: Usage = { calls: 0, input: unmeasured, output: unmeasured, cacheRead: unmeasured, cacheWrite: unmeasured, cost: unmeasured };
const phaseDisplay: Record<NonExecutingPhase, { label: string; placement: 'leading' | 'trailing' }> = {
  starting: { label: 'starting session', placement: 'leading' },
  indexing: { label: 'indexing source', placement: 'leading' },
  baseline: { label: 'capturing baseline', placement: 'leading' },
  recovery: { label: 'recovering state', placement: 'leading' },
  adopting: { label: 'adopting change', placement: 'trailing' },
  finishing: { label: 'finishing session', placement: 'trailing' },
};

function liveBadgeClass(live: boolean, connected: boolean, liveness: SessionLiveness | undefined): string {
  if (!live) return 'live off';
  if (!connected) return 'live';
  if (liveness === 'running') return 'live run';
  if (liveness === 'stopped') return 'live idle';
  return 'live';
}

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

function isSourceOverview(value: unknown): value is SourceOverview {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && 'files' in value && !!value.files && typeof value.files === 'object'
    && 'entryPoints' in value && Array.isArray(value.entryPoints)
    && 'declarations' in value && !!value.declarations && typeof value.declarations === 'object'
    && 'modules' in value && Array.isArray(value.modules)
    && 'cycles' in value && Array.isArray(value.cycles)
    && 'seams' in value && Array.isArray(value.seams)
    && 'unresolved' in value && Array.isArray(value.unresolved);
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
  const embeddedLore = document.getElementById('lore');
  let loreData: SourceOverview | null = null;
  let loreStatus: 'idle' | 'loading' | 'ready' | 'empty' | 'error' = live ? 'idle' : 'empty';
  let loreError = '';
  if (embeddedLore?.textContent) {
    const parsed: unknown = JSON.parse(embeddedLore.textContent);
    if (isSourceOverview(parsed)) {
      loreData = parsed;
      loreStatus = 'ready';
    }
  }
  const liveLore = live;
  const details = new Details(live);
  let ctx = context(run, live);

  const state = {
    view: 'graph' as View,
    mode: 'unit' as Mode,
    loreMode: 'index' as LoreMode,
    loreTasks: false,
    bulk: 'auto' as Bulk,
    overrides: new Map<string, boolean>(),
    query: '',
    filters: new Set<Filter>(),
    loreFilters: new Set<LoreFilter>(),
    selected: null as string | null,
    connection: live ? 'Connecting' : 'Offline snapshot',
  };
  let sc: Scene | null = null;
  let sceneKey = '';
  let loreModelCache: { lore: SourceOverview | null; revision: number; model: LoreModel } | null = null;
  let loreIndexCache: { key: string; scene: LoreIndexScene } | null = null;
  let loreMappingCache: { model: LoreModel; showTasks: boolean; scene: LoreMappingScene } | null = null;
  let focus: { center?: string; fit?: string[]; all?: boolean } = { all: true };

  function currentLoreModel(): LoreModel | null {
    if (!loreData) return null;
    if (loreModelCache && loreModelCache.lore === loreData && loreModelCache.revision === run.revision) {
      return loreModelCache.model;
    }
    const lorePlan = lorePlanFromFacts(run.activePlan, run.checkpoints, run.unitStates, run.taskStates);
    const model = buildLoreModel(loreData, lorePlan);
    loreModelCache = { lore: loreData, revision: run.revision, model };
    return model;
  }

  function ensureLore() {
    if (!liveLore || loreStatus === 'loading' || loreStatus === 'ready') return;
    loreStatus = 'loading';
    loreError = '';
    void fetch('/api/lore', { cache: 'no-store' }).then(async response => {
      if (!response.ok) throw new Error(String(response.status));
      const payload: unknown = await response.json();
      const value = payload && typeof payload === 'object' && 'lore' in payload ? payload.lore : null;
      if (value === null) {
        loreData = null;
        loreStatus = 'empty';
      } else if (isSourceOverview(value)) {
        loreData = value;
        loreStatus = 'ready';
      } else {
        throw new Error('Invalid Lore payload');
      }
      update();
    }, (error: unknown) => {
      loreStatus = 'error';
      loreError = error instanceof Error ? error.message : String(error);
      update();
    });
  }

  const hash = new URLSearchParams(location.hash.slice(1));
  const wantedView = hash.get('view');
  if (wantedView === 'timeline' || wantedView === 'ledger' || wantedView === 'lore') state.view = wantedView;
  if (hash.get('mode') === 'task') state.mode = 'task';
  if (hash.get('lore') === 'mapping') state.loreMode = 'mapping';
  const wanted = hash.get('sel');
  if (wanted && kind(wanted)) state.selected = wanted;

  const graph = new Graph({
    pick: id => { select(id); },
    clear: () => { select(null); },
    toggle: id => { drill(id); },
  });
  const loreGraph = new LoreGraph({
    pick: id => { select(id); },
    clear: () => { select(null); },
  });
  const timeline = new Timeline({ pick: id => { select(id); } });
  const ledger = new Ledger();
  const inspector = new Inspector({ pick: id => { select(id, true); }, close: () => { select(null); } }, () => details);

  const identity = h('div', { class: 'ident' });
  const connection = h('span', { class: 'live' });
  const totals = h('div', { class: 'totals' });
  const strip = h('nav', { class: 'strip', 'aria-label': 'Stages' });
  const viewSeg = seg(views, 'View', value => {
    state.view = value;
    if (value === 'lore' && (loreStatus === 'empty' || loreStatus === 'error')) loreStatus = 'idle';
    focus = { all: true };
    sync();
    update();
  });
  const modeSeg = seg(modes, 'Graph level', value => { state.mode = value; state.bulk = 'auto'; state.overrides.clear(); graph.reset(); focus = { all: true }; sync(); update(); });
  const loreModeSeg = seg(loreModes, 'Lore view', value => { state.loreMode = value; state.loreFilters.clear(); chipKey = ''; loreGraph.reset(); focus = { all: true }; sync(); update(); });
  const loreTaskToggle = h('button', { class: 'btn', title: 'Toggle task breakdown in Mapping view', onclick: () => { state.loreTasks = !state.loreTasks; loreGraph.reset(); focus = { all: true }; update(); } }, 'Show tasks');
  const search = h('input', { type: 'search', class: 'search', placeholder: 'Search steps  ( / )', 'aria-label': 'Search steps',
    oninput: () => { state.query = search.value.trim().toLowerCase(); update(); } });
  const chips = h('div', { class: 'filters', role: 'group', 'aria-label': 'Filter by state' });
  const matches = h('span', { class: 'muted matches' });
  const expand = h('button', { class: 'btn', title: 'Open every unit', onclick: () => { state.bulk = 'all'; state.overrides.clear(); focus = { all: true }; update(); } }, 'Expand all');
  const collapse = h('button', { class: 'btn', title: 'Collapse every unit', onclick: () => { state.bulk = 'none'; state.overrides.clear(); focus = { all: true }; update(); } }, 'Collapse all');
  const fit = h('button', { class: 'btn', title: 'Fit everything (0)', onclick: () => {
    if (state.view === 'timeline') timeline.fit();
    else if (state.view === 'lore') loreGraph.fit();
    else graph.fit();
  } }, 'Fit');
  const zoomIn = h('button', { class: 'btn icon', title: 'Zoom in (+)', 'aria-label': 'Zoom in', onclick: () => {
    if (state.view === 'timeline') timeline.zoom(1.5);
    else if (state.view === 'lore') loreGraph.zoom(1.25);
    else graph.zoom(1.25);
  } }, '+');
  const zoomOut = h('button', { class: 'btn icon', title: 'Zoom out (−)', 'aria-label': 'Zoom out', onclick: () => {
    if (state.view === 'timeline') timeline.zoom(1 / 1.5);
    else if (state.view === 'lore') loreGraph.zoom(0.8);
    else graph.zoom(0.8);
  } }, '−');
  const graphTools = h('div', { class: 'tools graph-only' }, modeSeg.root, expand, collapse);
  const loreTools = h('div', { class: 'tools lore-only' }, loreModeSeg.root, loreTaskToggle);
  const viewTools = h('div', { class: 'tools nav-only' }, fit, zoomOut, zoomIn);
  const filterBar = h('div', { class: 'tools filter-bar' }, search, chips, matches);
  const toolbar = h('div', { class: 'toolbar' }, viewSeg.root, graphTools, loreTools, filterBar, viewTools);

  const legend = h('div', { class: 'legend', 'aria-hidden': 'true' },
    ...(['done', 'running', 'failed', 'interrupted', 'ready', 'waiting'] as State[]).map(s => h('span', {}, h('i', { class: `sd s-${s}` }), s === 'running' ? 'work running' : s)),
    h('span', {}, h('i', { class: 'sd det' }), 'deterministic step'),
    h('span', {}, h('b', { class: 'b-retry' }, '↻'), 'retries'),
    h('span', {}, h('b', { class: 'b-fan' }, '⑂'), 'repair fan-out'),
    h('span', { class: 'hint' }, 'running is work state · process liveness is shown above · drag to pan · scroll or pinch to zoom · double-click a unit to open it'));
  const loreLegendHint = h('span', { class: 'hint' }, 'drag to pan · scroll or pinch to zoom · solid = call · dashed = type');
  const loreLegend = h('div', { class: 'legend', 'aria-hidden': 'true' },
    h('span', {}, h('i', { class: 'sd s-interrupted' }), 'cycle / split'),
    h('span', {}, h('i', { class: 'sd s-failed' }), 'seam break'),
    h('span', {}, h('i', { class: 'sd s-running' }), 'entry point'),
    loreLegendHint);
  const area = h('div', { class: 'area' }, graph.root, loreGraph.root, timeline.root, ledger.root, legend, loreLegend);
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
    loreModeSeg.set(state.loreMode);
    area.dataset.view = state.view;
    graph.root.hidden = state.view !== 'graph';
    loreGraph.root.hidden = state.view !== 'lore';
    timeline.root.hidden = state.view !== 'timeline';
    ledger.root.hidden = state.view !== 'ledger';
    legend.hidden = state.view !== 'graph';
    loreLegend.hidden = state.view !== 'lore';
    loreLegendHint.textContent = state.loreMode === 'mapping'
      ? 'drag to pan · scroll or pinch to zoom · dashed amber = split · dashed red = seam break'
      : 'drag to pan · scroll or pinch to zoom · solid = call · dashed = type';
    graphTools.hidden = state.view !== 'graph';
    loreTools.hidden = state.view !== 'lore';
    loreTaskToggle.hidden = state.loreMode !== 'mapping';
    loreTaskToggle.classList.toggle('on', state.loreTasks);
    loreTaskToggle.textContent = state.loreTasks ? 'Hide tasks' : 'Show tasks';
    viewTools.hidden = state.view === 'ledger';
    filterBar.hidden = state.view === 'ledger';
    expand.hidden = collapse.hidden = state.mode !== 'task';
    search.placeholder = state.view === 'lore' ? 'Search files, modules, units  ( / )' : 'Search steps  ( / )';
    const next = new URLSearchParams({ view: state.view, mode: state.mode, lore: state.loreMode });
    if (state.selected) next.set('sel', state.selected);
    history.replaceState(null, '', `#${next.toString()}`);
  }

  function kind(id: string): Subject['kind'] | null {
    if (id.startsWith('lore:file:') && (loreData || loreStatus === 'idle' || loreStatus === 'loading')) return 'lore-file';
    if (id.startsWith('lore:mod:') && (loreData || loreStatus === 'idle' || loreStatus === 'loading')) return 'lore-module';
    if (ctx.groups.has(id)) return 'group';
    if (ctx.nodes.has(id)) return 'node';
    return id.startsWith('session:') && ctx.sessions.has(id.slice(8)) ? 'session' : null;
  }

  function select(id: string | null, reveal = false) {
    state.selected = id;
    if (id && reveal) {
      if (id.startsWith('lore:')) {
        state.view = 'lore';
        ensureLore();
      } else if (state.view === 'lore') {
        if (id.startsWith('unit:')) {
          state.loreMode = 'mapping';
        } else if (id.startsWith('task:')) {
          state.loreMode = 'mapping';
          state.loreTasks = true;
        } else if (!id.startsWith('session:')) {
          state.view = 'graph';
        }
      } else {
        const node = ctx.nodes.get(id);
        if (node && state.view === 'graph') {
          if (state.mode === 'unit') { state.mode = 'task'; state.bulk = 'auto'; state.overrides.clear(); graph.reset(); }
          if (!isOpen(node.group)) state.overrides.set(node.group, true);
        }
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
      const own = run.steps.filter(step => step.session === s.id);
      const began = run.exports.filter(e => e.kind !== 'export' && e.session === s.id).map(e => e.generation);
      return { id, kind: 'session', title: `Session ${run.sessions.indexOf(s) + 1}`,
        subtitle: [s.id.slice(0, 8), began.length ? `started generation ${began.join(', ')}` : ''].filter(Boolean).join(' · '),
        state: sessionState(ctx, s), outcome: s.outcome, attempts: own.map(step => step.id),
        retries: summarizeSteps(ctx, own.map(step => step.id)).retries,
        findings: own.reduce((sum, step) => sum + (ctx.findings.get(step.id)?.length ?? 0), 0),
        usage: run.bySession.find(u => u.key === s.id) ?? idle, started: s.started, ended: s.ended };
    }
    if (type === 'lore-file' && loreData) {
      const file = id.slice('lore:file:'.length);
      const slash = file.lastIndexOf('/');
      const title = slash < 0 ? file : file.slice(slash + 1);
      return { id, kind: 'lore-file', title, subtitle: file, state: 'ready', outcome: null,
        attempts: [], retries: 0, findings: 0, usage: idle, started: null, ended: null };
    }
    if (type === 'lore-module' && loreData) {
      const key = id.slice('lore:mod:'.length);
      const label = key === 'unassigned' ? 'Unassigned files' : `Module ${key}`;
      return { id, kind: 'lore-module', title: label, subtitle: 'Lore module', state: 'ready', outcome: null,
        attempts: [], retries: 0, findings: 0, usage: idle, started: null, ended: null };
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

  function activeStageInfo() {
    const running = run.liveness === 'running';
    const liveStatus = running ? run.live : null;
    const fromLive = liveStatus?.phase === 'executing' ? liveStatus.stage : null;
    const fromFlow = run.flow.stages.find(s => s.state === 'running')?.stage ?? null;
    const stage = fromLive ?? fromFlow;
    const stageInfo = stage !== null ? run.flow.stages.find(s => s.stage === stage) ?? null : null;
    const phase = liveStatus && liveStatus.phase !== 'executing' ? phaseDisplay[liveStatus.phase] : null;
    return { running, stage, stageInfo, phase };
  }

  let elapsedValue: HTMLElement | null = null;
  let runStart: number | null = null;

  function renderStrip(active: ReturnType<typeof activeStageInfo>) {
    const phaseChip = active.phase
      ? h('span', { class: 'stg s-running phase', 'aria-current': 'step' },
        h('i', { class: 'sd s-running' }),
        h('span', { class: 'sn' }, active.phase.label),
        h('small', { class: 'st-run' }, 'running'))
      : null;
    const stageButtons = run.flow.stages.map(s => {
      const stageRunning = active.running && (s.state === 'running' || (active.phase === null && active.stage === s.stage));
      const displayState: State = stageRunning ? 'running' : s.state;
      const stageCounts = summarizeSteps(ctx, s.attempts);
      const details = [
        stageRunning ? h('span', { class: 'st-run' }, 'running') : null,
        stageCounts.attempts ? plural(stageCounts.attempts, 'attempt') : null,
        stageCounts.deterministic ? `${stageCounts.deterministic} det.` : null,
        stageCounts.retries ? `↻${stageCounts.retries}` : null,
        s.usage.cost.total === null ? null : money(s.usage.cost.total),
      ].filter((part): part is string | HTMLElement => part !== null);
      const meta = h('small', {});
      details.forEach((part, index) => {
        if (index > 0) meta.append(' · ');
        meta.append(part);
      });
      return h('button', {
        class: `stg s-${displayState}${s.target !== null && state.selected === s.target ? ' sel' : ''}`,
        'aria-current': stageRunning ? 'step' : undefined,
        title: `${s.label}: ${displayState}`,
        onclick: () => {
          if (s.target !== null) select(s.target, true);
          else { state.view = 'graph'; focus = { all: true }; sync(); update(); }
        },
      }, h('i', { class: `sd s-${displayState}` }), h('span', { class: 'sn' }, `${s.stage} ${s.label}`), meta);
    });
    const trailing = active.phase?.placement === 'trailing';
    strip.replaceChildren(
      ...(phaseChip && !trailing ? [phaseChip] : []),
      ...stageButtons,
      ...(phaseChip && trailing ? [phaseChip] : []),
    );
  }

  function header() {
    const began = run.exports.find(e => e.kind !== 'export' && e.generation === run.generation)?.session;
    identity.replaceChildren(`Run ${run.id.slice(0, 8)} · `,
      began ? h('button', { class: 'link', title: 'Show the session that started this generation', onclick: () => {
        state.view = 'timeline';
        select(`session:${began}`, true);
      } }, `generation ${run.generation}`) : `generation ${run.generation}`,
      ` · revision ${run.revision}`);
    const active = activeStageInfo();
    const isLiveConnected = live && state.connection === 'Live';
    connection.className = liveBadgeClass(live, isLiveConnected, run.liveness);
    const activity = active.phase?.label
      ?? (active.stageInfo ? `stage ${active.stageInfo.stage} ${active.stageInfo.label}` : null);
    const liveness = run.liveness === 'running'
      ? activity ? `running · ${activity}` : 'running'
      : run.liveness === 'unknown' ? 'liveness unknown' : run.liveness === 'stopped' ? 'stopped' : 'no session';
    connection.textContent = live ? `${state.connection}${state.connection === 'Live' ? ` · ${liveness}` : ''}` : state.connection;
    const u = run.usage;
    let first = Infinity;
    for (const step of run.steps) first = Math.min(first, step.startedAt);
    const sessionStart = active.running ? run.sessions.at(-1)?.started ?? null : null;
    const startAt = Number.isFinite(first) ? first : sessionStart;
    runStart = startAt;
    const workRunning = active.running || run.flow.nodes.some(n => n.state === 'running');
    const elapsed = startAt !== null ? (workRunning ? ctx.now : ctx.latest) - startAt : null;
    const stepTotals = summarizeSteps(ctx, run.steps.map(step => step.id));
    const attemptNote = [
      stepTotals.retries ? plural(stepTotals.retries, 'retry', 'retries') : '',
      stepTotals.deterministic ? `${stepTotals.deterministic} det.` : '',
    ].filter(Boolean).join(' · ');
    const stat = (label: string, value: string, note = '') => {
      const valueEl = h('strong', {}, value);
      return { root: h('div', { class: 'tot' }, h('small', {}, label), valueEl, note && h('small', {}, note)), value: valueEl };
    };
    const total = (label: string, value: string, note = '') =>
      stat(label, value, [note, run.generation > 1 ? 'all generations' : ''].filter(Boolean).join(' · '));
    const elapsedStat = total('Elapsed', duration(elapsed));
    elapsedValue = elapsedStat.value;
    const openFindings = run.findings.filter(f => f.status === 'open').length;
    const completedUnits = run.unitStates.filter(unit => unit.phase === 'done').length;
    const totalUnits = run.activePlan?.plan.units.length ?? run.unitStates.length;
    totals.replaceChildren(
      elapsedStat.root,
      total('Cost', measured(u.cost, money), coverage(u.calls, u.cost)).root,
      total('Tokens in / out', `${measured(u.input, count)} / ${measured(u.output, count)}`, coverage(u.calls, u.input, u.output)).root,
      total('Agent calls', String(u.calls)).root,
      total('Steps', String(stepTotals.attempts), attemptNote).root,
      stat('Units', `${completedUnits}/${totalUnits}`, openFindings ? `${openFindings} open findings` : `${run.outOfScopeEdits.length} spillovers`).root,
    );
    renderStrip(active);
  }

  let chipKey = '';
  function chipBar() {
    if (state.view === 'lore') {
      const list = state.loreMode === 'index' ? loreIndexFilters : loreMappingFilters;
      const key = `lore:${state.loreMode}:${list.map(([id]) => `${id}${state.loreFilters.has(id)}`).join()}`;
      if (key === chipKey) return;
      chipKey = key;
      chips.replaceChildren(...list.map(([id, label]) => h('button', {
        class: `chip fl${id === 'cycles' || id === 'splits' ? ' s-interrupted' : id === 'breaks' ? ' s-failed' : id === 'entry' ? ' s-running' : ''}${state.loreFilters.has(id) ? ' on' : ''}`,
        'aria-pressed': String(state.loreFilters.has(id)),
        onclick: () => { if (state.loreFilters.has(id)) state.loreFilters.delete(id); else state.loreFilters.add(id); chipKey = ''; update(); },
      }, label)));
      return;
    }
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
    matches.textContent = state.view === 'lore' ? '' : m.on ? plural(m.nodes, 'match', 'matches') : '';
    const l = look(m);
    const model = currentLoreModel();
    inspector.show(ctx, subject(state.selected), model);
    if (state.view === 'graph') {
      graphView(l);
      return;
    }
    if (state.view === 'lore') {
      loreView(model);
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

  function loreLook(model: LoreModel): LoreLook {
    const q = state.query;
    const active = state.loreFilters;
    const mappingByFile = new Map(model.mappings.map(m => [m.file, m]));
    const unitById = new Map(model.units.map(u => [u.id, u]));
    const modLabelByFile = new Map<string, string>();
    for (const mod of model.modules) for (const file of mod.files) modLabelByFile.set(file, mod.label);
    const symbolsByFile = new Map<string, string>();
    for (const edge of model.edges) {
      const names = edge.seams.map(s => s.name).join(' ');
      symbolsByFile.set(edge.fromFile, `${symbolsByFile.get(edge.fromFile) ?? ''} ${names}`);
      symbolsByFile.set(edge.toFile, `${symbolsByFile.get(edge.toFile) ?? ''} ${names}`);
    }
    const isSplit = (mapping: LoreModel['mappings'][number] | undefined) =>
      Boolean(mapping && (mapping.ownerships.length > 0 || mapping.unitIds.length > 1));
    const hasFilter = Boolean(q) || active.size > 0;
    const dimFile = (file: LoreModel['files'][number]) => {
      if (!hasFilter) return false;
      const modLabel = modLabelByFile.get(file.file) ?? '';
      const syms = symbolsByFile.get(file.file) ?? '';
      const mapping = mappingByFile.get(file.file);
      const ownedSyms = mapping?.ownerships.flatMap(o => o.symbolNames).join(' ') ?? '';
      if (q && !`${file.file} ${file.unitIds.join(' ')} ${modLabel} ${syms} ${ownedSyms}`.toLowerCase().includes(q)) return true;
      if (active.has('cycles') && !file.inCycle) return true;
      if (active.has('entry') && !file.entryPoint) return true;
      if (active.has('unresolved') && !file.unresolved) return true;
      if (active.has('splits') && !isSplit(mapping)) return true;
      if (active.has('breaks') && !mapping?.brokenSeams) return true;
      if (active.has('cross') && !mapping?.crossUnitSeams) return true;
      return false;
    };
    const dimUnit = (unitId: string) => {
      if (!hasFilter) return false;
      const unit = unitById.get(unitId);
      if (!unit) return false;
      if (q && !`${unit.id} ${unit.root} ${unit.sources.join(' ')}`.toLowerCase().includes(q)) return true;
      if (active.has('breaks') && !unit.brokenCount) return true;
      if (active.has('cross') && !(unit.crossUnitIn || unit.crossUnitOut)) return true;
      if (active.has('splits') && !unit.sources.some(file => isSplit(mappingByFile.get(file)))) return true;
      return false;
    };
    const dimTask = (task: LoreModel['units'][number]['tasks'][number], unitId: string) => {
      if (!hasFilter) return false;
      if (q && !`${task.id} ${unitId} ${task.paths.join(' ')} ${task.sources.join(' ')}`.toLowerCase().includes(q)) return true;
      if (active.has('splits') && !task.sources.some(file => isSplit(mappingByFile.get(file)))) return true;
      if (active.has('breaks') && !unitById.get(unitId)?.brokenCount) return true;
      if (active.has('cross')) {
        const unit = unitById.get(unitId);
        if (!unit || !(unit.crossUnitIn || unit.crossUnitOut)) return true;
      }
      return false;
    };
    const edgeVisible = (kinds: readonly string[], cycle: boolean, broken: boolean) => {
      if (active.has('cycles') && !cycle) return false;
      const wantCall = active.has('call');
      const wantType = active.has('type');
      if ((wantCall || wantType) && !kinds.some(k => (wantCall && k === 'call') || (wantType && k === 'type'))) return false;
      if (active.has('breaks') && !broken) return false;
      return true;
    };
    const mappingWireVisible = (kind: 'direct' | 'split' | 'seam-break' | 'task') => {
      if (active.has('breaks') && kind !== 'seam-break') return false;
      if (active.has('splits') && kind !== 'split') return false;
      return true;
    };
    return { selected: state.selected, dimFile, dimUnit, dimTask, edgeVisible, mappingWireVisible };
  }

  let lorePending: { key: string; token: number } | null = null;
  let loreToken = 0;
  function loreView(model: LoreModel | null) {
    if (!model) {
      if (loreStatus === 'idle') ensureLore();
      if (loreStatus === 'loading') loreGraph.busy(true);
      else if (loreStatus === 'error') loreGraph.empty(`Could not load lore.db: ${loreError}`);
      else loreGraph.empty('No retained lore.db found for this run. It is written when source indexing completes.');
      return;
    }
    if (state.loreMode === 'mapping' && !model.hasPlan) {
      loreGraph.empty('No accepted plan yet. Target-unit mappings appear once stage 1 and stage 2 complete.');
      return;
    }
    const look = loreLook(model);
    if (state.loreMode === 'mapping') {
      const key = loreMappingSignature(model, state.loreTasks);
      const mapping = loreMappingCache && loreMappingCache.model === model && loreMappingCache.showTasks === state.loreTasks
        ? loreMappingCache.scene
        : loreMappingScene(model, state.loreTasks);
      loreMappingCache = { model, showTasks: state.loreTasks, scene: mapping };
      loreGraph.showMapping(model, mapping, look, key);
      if (focus.center) loreGraph.center(focus.center);
      else if (focus.all) loreGraph.fit();
      focus = {};
      return;
    }
    const key = loreIndexSignature(model);
    if (loreIndexCache?.key === key) {
      if (lorePending) {
        loreToken++;
        lorePending = null;
        loreGraph.busy(false);
      }
      const rebound = rebindLoreIndex(loreIndexCache.scene, model);
      loreIndexCache = { key, scene: rebound };
      loreGraph.showIndex(model, rebound, look, key);
      if (focus.center) loreGraph.center(focus.center);
      else if (focus.all) loreGraph.fit();
      focus = {};
      return;
    }
    if (lorePending?.key === key) return;
    const mine = ++loreToken;
    lorePending = { key, token: mine };
    loreGraph.busy(true);
    const layout = layouts ??= engine();
    Promise.resolve().then(() => loreIndexScene(model, layout)).then(next => {
      if (mine !== loreToken) return;
      lorePending = null;
      loreGraph.busy(false);
      loreIndexCache = { key, scene: next };
      if (state.view === 'lore' && state.loreMode === 'index') update();
    }, (error: unknown) => {
      if (mine !== loreToken) return;
      lorePending = null;
      loreGraph.fail(error instanceof Error ? error.message : String(error));
    });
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
    const ticker = setInterval(() => {
      if (state.connection === 'Live' && run.liveness === 'running' && runStart !== null && elapsedValue) {
        elapsedValue.textContent = duration(Math.max(ctx.latest, Date.now()) - runStart);
      }
    }, 1000);
    window.addEventListener('pagehide', () => { clearInterval(ticker); }, { once: true });
    const stream = new EventSource('/events');
    let request = 0;
    stream.onmessage = event => {
      const current = ++request;
      let invalidation: RunInvalidation;
      try { invalidation = parseInvalidation(JSON.parse(event.data)); }
      catch { state.connection = 'Disconnected · invalid update'; header(); return; }
      if (invalidation.availability !== 'ready') {
        state.connection = `Unavailable · ${invalidation.availability}`;
        header();
        return;
      }
      state.connection = 'Live';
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
