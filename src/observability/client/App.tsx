import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SourceOverview } from '../../contracts.ts';
import type { NonExecutingPhase, SessionLiveness } from '../../policy/observations.ts';
import type { FlowGroup, FlowNode, RunInvalidation, State, Sum, Usage } from '../model.ts';
import type { Snapshot } from '../projection.ts';
import { count, coverage, duration, measured, money, plural } from '../scene/format.ts';
import { buildLoreModel, type LoreMode, type LoreModel } from '../scene/lore.ts';
import { defaultOpen } from '../scene/scene.ts';
import { context, sessionState, summarizeSteps } from './context.ts';
import { Details } from './details.ts';
import { FlowGraph } from './FlowGraph.tsx';
import type { GraphHandle, Look, LoreLook } from './graph-types.ts';
import { Inspector, type PickKind, type Subject } from './Inspector.tsx';
import { Ledger } from './Ledger.tsx';
import { LoreGraph } from './LoreGraph.tsx';
import { dashboardSnapshot, parseInvalidation, refetch } from './revision.ts';
import { TimelineView, type TimelineHandle } from './TimelineView.tsx';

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

export function isSourceOverview(value: unknown): value is SourceOverview {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && 'files' in value && !!value.files && typeof value.files === 'object'
    && 'entryPoints' in value && Array.isArray(value.entryPoints)
    && 'declarations' in value && !!value.declarations && typeof value.declarations === 'object'
    && 'modules' in value && Array.isArray(value.modules)
    && 'cycles' in value && Array.isArray(value.cycles)
    && 'seams' in value && Array.isArray(value.seams)
    && 'unresolved' in value && Array.isArray(value.unresolved);
}

function Segmented<T extends string>({ items, title, value, onChange }: {
  items: readonly [T, string][];
  title: string;
  value: T;
  onChange: (next: T) => void;
}) {
  return (
    <div className="seg" role="group" aria-label={title}>
      {items.map(([key, label]) => (
        <button
          key={key}
          className={key === value ? 'on' : undefined}
          aria-pressed={key === value}
          onClick={() => { onChange(key); }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export interface AppProps {
  initialRun: Snapshot;
  live: boolean;
  initialLore: SourceOverview | null;
}

export function App({ initialRun, live, initialLore }: AppProps) {
  const initialHash = useMemo(() => new URLSearchParams(location.hash.slice(1)), []);
  const [run, setRun] = useState<Snapshot>(initialRun);
  const [loreData, setLoreData] = useState<SourceOverview | null>(initialLore);
  const [loreStatus, setLoreStatus] = useState<'idle' | 'loading' | 'ready' | 'empty' | 'error'>(
    initialLore ? 'ready' : live ? 'idle' : 'empty',
  );
  const [loreError, setLoreError] = useState('');
  const [view, setView] = useState<View>(() => {
    const wanted = initialHash.get('view');
    return wanted === 'timeline' || wanted === 'ledger' || wanted === 'lore' ? wanted : 'graph';
  });
  const [mode, setMode] = useState<Mode>(() => initialHash.get('mode') === 'task' ? 'task' : 'unit');
  const [loreMode, setLoreMode] = useState<LoreMode>(() => initialHash.get('lore') === 'mapping' ? 'mapping' : 'index');
  const [loreTasks, setLoreTasks] = useState(false);
  const [bulk, setBulk] = useState<Bulk>('auto');
  const [overrides, setOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [query, setQuery] = useState('');
  const [activeFilters, setActiveFilters] = useState<ReadonlySet<Filter>>(() => new Set());
  const [activeLoreFilters, setActiveLoreFilters] = useState<ReadonlySet<LoreFilter>>(() => new Set());
  const [selected, setSelected] = useState<string | null>(() => initialHash.get('sel'));
  const [connection, setConnection] = useState(live ? 'Connecting' : 'Offline snapshot');
  const [tickNow, setTickNow] = useState(() => Date.now());
  const [focus, setFocus] = useState<{ center?: string; fit?: string[]; all?: boolean }>({ all: true });

  const searchRef = useRef<HTMLInputElement>(null);
  const flowRef = useRef<GraphHandle>(null);
  const loreRef = useRef<GraphHandle>(null);
  const timelineRef = useRef<TimelineHandle>(null);
  const detailsRef = useRef<Details | null>(null);
  if (!detailsRef.current) detailsRef.current = new Details(live);
  const details = detailsRef.current;
  const runRef = useRef(run);
  runRef.current = run;

  const ctx = useMemo(() => context(run, live), [run, live]);
  details.bind({ runId: run.id, revision: run.revision });

  const loreModel = useMemo<LoreModel | null>(() => (loreData ? buildLoreModel(loreData, run.plan) : null), [loreData, run.plan]);
  const automaticOpen = useMemo(() => defaultOpen(run.flow), [run.flow]);

  const isOpen = useCallback((id: string) => {
    if (mode === 'unit') return false;
    const override = overrides.get(id);
    if (override !== undefined) return override;
    return bulk === 'all' ? true : bulk === 'none' ? false : automaticOpen.has(id);
  }, [mode, overrides, bulk, automaticOpen]);

  const openSet = useMemo(
    () => new Set(run.flow.groups.filter(g => isOpen(g.id)).map(g => g.id)),
    [run.flow.groups, isOpen],
  );

  const ensureLore = useCallback(() => {
    if (!live || loreStatus === 'loading' || loreStatus === 'ready') return;
    setLoreStatus('loading');
    setLoreError('');
    void fetch('/api/lore', { cache: 'no-store' }).then(async response => {
      if (!response.ok) throw new Error(String(response.status));
      const payload: unknown = await response.json();
      const value = payload && typeof payload === 'object' && 'lore' in payload ? payload.lore : null;
      if (value === null) {
        setLoreData(null);
        setLoreStatus('empty');
      } else if (isSourceOverview(value)) {
        setLoreData(value);
        setLoreStatus('ready');
      } else {
        throw new Error('Invalid Lore payload');
      }
    }, (error: unknown) => {
      setLoreStatus('error');
      setLoreError(error instanceof Error ? error.message : String(error));
    });
  }, [live, loreStatus]);

  useEffect(() => {
    if (view === 'lore' && loreStatus === 'idle') ensureLore();
  }, [view, loreStatus, ensureLore]);

  useEffect(() => {
    const next = new URLSearchParams({ view, mode, lore: loreMode });
    if (selected) next.set('sel', selected);
    history.replaceState(null, '', `#${next.toString()}`);
  }, [view, mode, loreMode, selected]);

  useEffect(() => {
    if (!live) return;
    const ticker = setInterval(() => { setTickNow(Date.now()); }, 1000);
    const stream = new EventSource('/events');
    let request = 0;
    stream.onmessage = event => {
      const current = ++request;
      let invalidation: RunInvalidation;
      try { invalidation = parseInvalidation(JSON.parse(event.data)); }
      catch { setConnection('Disconnected · invalid update'); return; }
      if (invalidation.availability !== 'ready') {
        setConnection(`Unavailable · ${invalidation.availability}`);
        return;
      }
      setConnection('Live');
      void refetch(async () => {
        const response = await fetch('/api/snapshot', { cache: 'no-store' });
        if (!response.ok) throw new Error(String(response.status));
        const next: unknown = await response.json();
        if (!dashboardSnapshot(next)) throw new Error('Invalid dashboard snapshot');
        return next;
      }, runRef.current, invalidation).then(next => {
        if (current !== request) return;
        if (next) setRun(next);
      }, () => {
        if (current !== request) return;
        setConnection('Disconnected · snapshot unavailable');
      });
    };
    stream.onerror = () => { setConnection('Disconnected · retrying'); };
    return () => {
      clearInterval(ticker);
      stream.close();
    };
  }, [live]);

  const subjectKind = useCallback((id: string): Subject['kind'] | null => {
    if (id.startsWith('lore:file:') && (loreData || loreStatus === 'idle' || loreStatus === 'loading')) return 'lore-file';
    if (id.startsWith('lore:mod:') && (loreData || loreStatus === 'idle' || loreStatus === 'loading')) return 'lore-module';
    if (ctx.groups.has(id)) return 'group';
    if (ctx.nodes.has(id)) return 'node';
    return id.startsWith('session:') && ctx.sessions.has(id.slice(8)) ? 'session' : null;
  }, [ctx, loreData, loreStatus]);

  useEffect(() => {
    if (selected && !subjectKind(selected)) setSelected(null);
  }, [selected, subjectKind]);

  const select = useCallback((id: string | null, reveal = false) => {
    setSelected(id);
    if (id && reveal) {
      if (id.startsWith('lore:')) {
        setView('lore');
        ensureLore();
      } else if (view === 'lore') {
        if (id.startsWith('unit:')) {
          setLoreMode('mapping');
        } else if (id.startsWith('task:')) {
          setLoreMode('mapping');
          setLoreTasks(true);
        } else if (!id.startsWith('session:')) {
          setView('graph');
        }
      } else {
        const node = ctx.nodes.get(id);
        if (node && view === 'graph') {
          if (mode === 'unit') {
            setMode('task');
            setBulk('auto');
            setOverrides(new Map([[node.group, true]]));
            flowRef.current?.reset();
          } else if (!isOpen(node.group)) {
            setOverrides(prev => {
              const next = new Map(prev);
              next.set(node.group, true);
              return next;
            });
          }
        }
      }
      if (view === 'timeline') timelineRef.current?.center(id);
      setFocus({ center: id });
    }
  }, [ctx, ensureLore, view, mode, isOpen]);

  const handleToggle = useCallback((id: string) => {
    if (!ctx.groups.has(id)) return;
    if (mode === 'unit') {
      setMode('task');
      setBulk('auto');
      setOverrides(new Map([[id, true]]));
      flowRef.current?.reset();
    } else {
      setOverrides(prev => {
        const next = new Map(prev);
        next.set(id, !isOpen(id));
        return next;
      });
    }
    setFocus({ fit: [id] });
  }, [ctx.groups, mode, isOpen]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const typing = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA';
      if (event.key === '/' && !typing) {
        event.preventDefault();
        searchRef.current?.focus();
      } else if (event.key === 'Escape') {
        if (typing) target?.blur();
        else if (selected) select(null);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => { window.removeEventListener('keydown', onKeyDown); };
  }, [selected, select]);

  const subject = useMemo<Subject | null>(() => {
    if (!selected) return null;
    const type = subjectKind(selected);
    if (type === 'node') {
      const n = ctx.nodes.get(selected)!;
      const g = ctx.groups.get(n.group);
      return {
        id: selected, kind: 'node', title: n.label, subtitle: `${n.kind}${g ? ` · ${g.label}` : ''}`,
        state: n.state, outcome: n.outcome, attempts: n.attempts, retries: n.retries, findings: n.findings,
        usage: n.usage, started: n.started, ended: n.ended,
      };
    }
    if (type === 'group') {
      const g = ctx.groups.get(selected)!;
      const title = { setup: 'Setup · stages 0–2', unit: `Unit ${g.label}`, stage: `Stage ${g.stage} · ${g.label}` }[g.kind];
      return {
        id: selected, kind: 'group', title, subtitle: g.caption, state: g.state, outcome: null,
        attempts: g.attempts, retries: g.retries, findings: g.findings, usage: g.usage, started: g.started, ended: g.ended,
      };
    }
    if (type === 'session') {
      const s = ctx.sessions.get(selected.slice(8))!;
      const own = run.attempts.filter(a => a.session === s.id);
      const began = run.invalidations.filter(i => i.session === s.id).map(i => i.generation);
      return {
        id: selected, kind: 'session', title: `Session ${run.sessions.indexOf(s) + 1}`,
        subtitle: [s.id.slice(0, 8), began.length ? `started generation ${began.join(', ')}` : ''].filter(Boolean).join(' · '),
        state: sessionState(ctx, s), outcome: s.outcome, attempts: own.map(a => a.id),
        retries: summarizeSteps(ctx, own.map(a => a.id)).retries,
        findings: own.reduce((sum, a) => sum + (ctx.findings.get(a.id)?.length ?? 0), 0),
        usage: run.bySession.find(u => u.key === s.id) ?? idle, started: s.started, ended: s.ended,
      };
    }
    if (type === 'lore-file' && loreData) {
      const file = selected.slice('lore:file:'.length);
      const slash = file.lastIndexOf('/');
      return {
        id: selected, kind: 'lore-file', title: slash < 0 ? file : file.slice(slash + 1), subtitle: file,
        state: 'ready', outcome: null, attempts: [], retries: 0, findings: 0, usage: idle, started: null, ended: null,
      };
    }
    if (type === 'lore-module' && loreData) {
      const key = selected.slice('lore:mod:'.length);
      return {
        id: selected, kind: 'lore-module', title: key === 'unassigned' ? 'Unassigned files' : `Module ${key}`,
        subtitle: 'Lore module', state: 'ready', outcome: null, attempts: [], retries: 0, findings: 0,
        usage: idle, started: null, ended: null,
      };
    }
    return null;
  }, [selected, subjectKind, ctx, run, loreData]);

  const lowered = query.trim().toLowerCase();
  const matcher = useMemo(() => {
    const on = Boolean(lowered) || activeFilters.size > 0;
    const stateHit = (item: { state: string; retries: number }) => !activeFilters.size
      || [...activeFilters].some(f => f === 'retried' ? item.retries > 0 : item.state === f);
    const textHit = (...parts: string[]) => !lowered || parts.some(p => p.toLowerCase().includes(lowered));
    const node = (n: FlowNode) => stateHit(n) && textHit(n.label, n.id, n.caption, n.outcome ?? '');
    const hit = new Set<string>();
    let nodes = 0;
    for (const n of run.flow.nodes) {
      if (node(n)) {
        nodes++;
        hit.add(n.group);
      }
    }
    const group = (g: FlowGroup) => hit.has(g.id) || (stateHit(g) && textHit(g.label, g.id, g.caption) && (Boolean(lowered) || !run.flow.nodes.some(n => n.group === g.id)));
    return { on, node, group, nodes };
  }, [lowered, activeFilters, run.flow.nodes]);

  const flowLook = useMemo<Look>(() => ({
    selected,
    toggles: mode === 'task',
    dim: item => matcher.on && !('group' in item ? matcher.node(item) : matcher.group(item)),
  }), [selected, mode, matcher]);

  const loreSearchIndex = useMemo(() => {
    if (!loreModel) return null;
    const mappingByFile = new Map(loreModel.mappings.map(m => [m.file, m]));
    const unitById = new Map(loreModel.units.map(u => [u.id, u]));
    const modLabelByFile = new Map<string, string>();
    for (const mod of loreModel.modules) for (const file of mod.files) modLabelByFile.set(file, mod.label);
    const symbolParts = new Map<string, string[]>();
    for (const edge of loreModel.edges) {
      const names = edge.seams.map(s => s.name);
      const fromList = symbolParts.get(edge.fromFile);
      if (fromList) fromList.push(...names);
      else symbolParts.set(edge.fromFile, [...names]);
      const toList = symbolParts.get(edge.toFile);
      if (toList) toList.push(...names);
      else symbolParts.set(edge.toFile, [...names]);
    }
    const fileText = new Map<string, string>();
    for (const file of loreModel.files) {
      const mapping = mappingByFile.get(file.file);
      const owned = mapping?.ownerships.flatMap(o => o.symbolNames).join(' ') ?? '';
      const syms = symbolParts.get(file.file)?.join(' ') ?? '';
      fileText.set(file.file, `${file.file} ${file.unitIds.join(' ')} ${modLabelByFile.get(file.file) ?? ''} ${syms} ${owned}`.toLowerCase());
    }
    return { mappingByFile, unitById, fileText };
  }, [loreModel]);

  const loreLook = useMemo<LoreLook>(() => {
    const hasFilter = Boolean(lowered) || activeLoreFilters.size > 0;
    const isSplit = (mapping: LoreModel['mappings'][number] | undefined) =>
      Boolean(mapping && (mapping.ownerships.length > 0 || mapping.unitIds.length > 1));
    return {
      selected,
      dimFile: file => {
        if (!hasFilter || !loreSearchIndex) return false;
        const mapping = loreSearchIndex.mappingByFile.get(file.file);
        if (lowered && !(loreSearchIndex.fileText.get(file.file) ?? '').includes(lowered)) return true;
        if (activeLoreFilters.has('cycles') && !file.inCycle) return true;
        if (activeLoreFilters.has('entry') && !file.entryPoint) return true;
        if (activeLoreFilters.has('unresolved') && !file.unresolved) return true;
        if (activeLoreFilters.has('splits') && !isSplit(mapping)) return true;
        if (activeLoreFilters.has('breaks') && !mapping?.brokenSeams) return true;
        if (activeLoreFilters.has('cross') && !mapping?.crossUnitSeams) return true;
        return false;
      },
      dimUnit: unitId => {
        if (!hasFilter || !loreSearchIndex) return false;
        const unit = loreSearchIndex.unitById.get(unitId);
        if (!unit) return false;
        if (lowered && !`${unit.id} ${unit.root} ${unit.sources.join(' ')}`.toLowerCase().includes(lowered)) return true;
        if (activeLoreFilters.has('breaks') && !unit.brokenCount) return true;
        if (activeLoreFilters.has('cross') && !(unit.crossUnitIn || unit.crossUnitOut)) return true;
        if (activeLoreFilters.has('splits') && !unit.sources.some(file => isSplit(loreSearchIndex.mappingByFile.get(file)))) return true;
        return false;
      },
      dimTask: (task, unitId) => {
        if (!hasFilter || !loreSearchIndex) return false;
        if (lowered && !`${task.id} ${unitId} ${task.paths.join(' ')} ${task.sources.join(' ')}`.toLowerCase().includes(lowered)) return true;
        if (activeLoreFilters.has('splits') && !task.sources.some(file => isSplit(loreSearchIndex.mappingByFile.get(file)))) return true;
        if (activeLoreFilters.has('breaks') && !loreSearchIndex.unitById.get(unitId)?.brokenCount) return true;
        if (activeLoreFilters.has('cross')) {
          const unit = loreSearchIndex.unitById.get(unitId);
          if (!unit || !(unit.crossUnitIn || unit.crossUnitOut)) return true;
        }
        return false;
      },
      edgeVisible: (kinds, cycle, broken) => {
        if (activeLoreFilters.has('cycles') && !cycle) return false;
        const wantCall = activeLoreFilters.has('call');
        const wantType = activeLoreFilters.has('type');
        if ((wantCall || wantType) && !kinds.some(k => (wantCall && k === 'call') || (wantType && k === 'type'))) return false;
        if (activeLoreFilters.has('breaks') && !broken) return false;
        return true;
      },
      mappingWireVisible: kind => {
        if (activeLoreFilters.has('breaks') && kind !== 'seam-break') return false;
        if (activeLoreFilters.has('splits') && kind !== 'split') return false;
        return true;
      },
    };
  }, [selected, lowered, activeLoreFilters, loreSearchIndex]);

  const runningNow = run.liveness === 'running';
  const liveStatus = runningNow ? run.live : null;
  const activeStage = (liveStatus?.phase === 'executing' ? liveStatus.stage : null)
    ?? run.flow.stages.find(s => s.state === 'running')?.stage ?? null;
  const activeStageInfo = activeStage !== null ? run.flow.stages.find(s => s.stage === activeStage) ?? null : null;
  const activePhase = liveStatus && liveStatus.phase !== 'executing' ? phaseDisplay[liveStatus.phase] : null;
  const activity = activePhase?.label ?? (activeStageInfo ? `stage ${activeStageInfo.stage} ${activeStageInfo.label}` : null);
  const livenessLabel = run.liveness === 'running' ? (activity ? `running · ${activity}` : 'running')
    : run.liveness === 'unknown' ? 'liveness unknown' : run.liveness === 'stopped' ? 'stopped' : 'no session';
  const isLiveConnected = live && connection === 'Live';
  const beganGen = run.invalidations.find(i => i.generation === run.generation)?.session;

  let firstStart = Infinity;
  for (const a of run.attempts) firstStart = Math.min(firstStart, a.started);
  const startAt = Number.isFinite(firstStart) ? firstStart : (runningNow ? run.sessions.at(-1)?.started ?? null : null);
  const workRunning = runningNow || run.flow.nodes.some(n => n.state === 'running');
  const elapsedMs = startAt !== null ? (workRunning ? (isLiveConnected && runningNow ? Math.max(ctx.latest, tickNow) : ctx.now) : ctx.latest) - startAt : null;
  const stepTotals = useMemo(() => summarizeSteps(ctx, run.attempts.map(a => a.id)), [ctx, run.attempts]);
  const attemptNote = [
    stepTotals.retries ? plural(stepTotals.retries, 'retry', 'retries') : '',
    stepTotals.deterministic ? `${stepTotals.deterministic} det.` : '',
  ].filter(Boolean).join(' · ');
  const genNote = run.generation > 1 ? 'all generations' : '';
  const stateCounts = useMemo(() => Map.groupBy(run.flow.nodes, n => n.state), [run.flow.nodes]);
  const retriedCount = useMemo(() => run.flow.nodes.filter(n => n.retries > 0).length, [run.flow.nodes]);

  const loreEmptyMessage = !loreModel
    ? loreStatus === 'error'
      ? `Could not load lore.db: ${loreError}`
      : loreStatus === 'loading' ? null : 'No retained lore.db found for this run. It is written when source indexing completes.'
    : loreMode === 'mapping' && !loreModel.hasPlan
      ? 'No accepted plan yet. Target-unit mappings appear once stage 1 and stage 2 complete.'
      : null;

  const clearFocus = useCallback(() => { setFocus({}); }, []);

  function saveJson() {
    const link = document.createElement('a');
    link.download = `aamf-${run.revision}.json`;
    link.href = URL.createObjectURL(new Blob([JSON.stringify(run, null, 2)], { type: 'application/json' }));
    link.click();
    setTimeout(() => { URL.revokeObjectURL(link.href); }, 1000);
  }

  function renderStageButtons() {
    return run.flow.stages.map(s => {
      const stageRunning = runningNow && (s.state === 'running' || (activePhase === null && activeStage === s.stage));
      const displayState: State = stageRunning ? 'running' : s.state;
      const stageCounts = summarizeSteps(ctx, s.attempts);
      const parts = [
        stageRunning ? <span key="run" className="st-run">running</span> : null,
        stageCounts.attempts ? plural(stageCounts.attempts, 'attempt') : null,
        stageCounts.deterministic ? `${stageCounts.deterministic} det.` : null,
        stageCounts.retries ? `↻${stageCounts.retries}` : null,
        s.usage.cost.total === null ? null : money(s.usage.cost.total),
      ].filter(part => part !== null);
      return (
        <button
          key={s.stage}
          className={`stg s-${displayState}${s.target !== null && selected === s.target ? ' sel' : ''}`}
          aria-current={stageRunning ? 'step' : undefined}
          title={`${s.label}: ${displayState}`}
          onClick={() => {
            if (s.target !== null) select(s.target, true);
            else {
              setView('graph');
              setFocus({ all: true });
            }
          }}
        >
          <i className={`sd s-${displayState}`} />
          <span className="sn">{`${s.stage} ${s.label}`}</span>
          <small>
            {parts.map((part, i) => (
              <span key={i}>
                {i > 0 ? ' · ' : null}
                {part}
              </span>
            ))}
          </small>
        </button>
      );
    });
  }

  const phaseChip = activePhase ? (
    <span key="phase" className="stg s-running phase" aria-current="step">
      <i className="sd s-running" />
      <span className="sn">{activePhase.label}</span>
      <small className="st-run">running</small>
    </span>
  ) : null;

  const loreChipList = loreMode === 'index' ? loreIndexFilters : loreMappingFilters;
  const joinNote = (...parts: string[]) => parts.filter(Boolean).join(' · ');

  return (
    <>
      <header className="top">
        <div className="brand">
          <strong>AAMF</strong>
          <div className="ident">
            {`Run ${run.id.slice(0, 8)} · `}
            {beganGen ? (
              <button
                className="link"
                title="Show the session that started this generation"
                onClick={() => {
                  setView('timeline');
                  select(`session:${beganGen}`, true);
                }}
              >
                {`generation ${run.generation}`}
              </button>
            ) : `generation ${run.generation}`}
            {` · revision ${run.revision}`}
          </div>
          <span className={liveBadgeClass(live, isLiveConnected, run.liveness)}>
            {live ? `${connection}${connection === 'Live' ? ` · ${livenessLabel}` : ''}` : connection}
          </span>
          <span className="grow" />
          {live ? <a className="btn" href="/report.md">Report</a> : null}
          <button className="btn" title="Download this snapshot as JSON" onClick={saveJson}>Save JSON</button>
        </div>
        <div className="totals">
          <div className="tot">
            <small>Elapsed</small>
            <strong>{duration(elapsedMs)}</strong>
            {genNote ? <small>{genNote}</small> : null}
          </div>
          <div className="tot">
            <small>Cost</small>
            <strong>{measured(run.usage.cost, money)}</strong>
            {joinNote(coverage(run.usage.calls, run.usage.cost), genNote) ? <small>{joinNote(coverage(run.usage.calls, run.usage.cost), genNote)}</small> : null}
          </div>
          <div className="tot">
            <small>Tokens in / out</small>
            <strong>{`${measured(run.usage.input, count)} / ${measured(run.usage.output, count)}`}</strong>
            {joinNote(coverage(run.usage.calls, run.usage.input, run.usage.output), genNote)
              ? <small>{joinNote(coverage(run.usage.calls, run.usage.input, run.usage.output), genNote)}</small>
              : null}
          </div>
          <div className="tot">
            <small>Agent calls</small>
            <strong>{String(run.usage.calls)}</strong>
            {genNote ? <small>{genNote}</small> : null}
          </div>
          <div className="tot">
            <small>Attempts</small>
            <strong>{String(stepTotals.attempts)}</strong>
            {joinNote(attemptNote, genNote) ? <small>{joinNote(attemptNote, genNote)}</small> : null}
          </div>
          <div className="tot">
            <small>Obligations</small>
            <strong>{`${run.assurance.filter(a => a.atHead).length}/${run.assurance.length}`}</strong>
            <small>witnessed at head</small>
          </div>
        </div>
        <nav className="strip" aria-label="Stages">
          {phaseChip && activePhase?.placement === 'leading' ? phaseChip : null}
          {renderStageButtons()}
          {phaseChip && activePhase?.placement === 'trailing' ? phaseChip : null}
        </nav>
      </header>

      <div className="toolbar">
        <Segmented
          items={views}
          title="View"
          value={view}
          onChange={next => {
            setView(next);
            if (next === 'lore' && (loreStatus === 'empty' || loreStatus === 'error')) setLoreStatus('idle');
            setFocus({ all: true });
          }}
        />
        {view === 'graph' && (
          <div className="tools graph-only">
            <Segmented
              items={modes}
              title="Graph level"
              value={mode}
              onChange={next => {
                setMode(next);
                setBulk('auto');
                setOverrides(new Map());
                flowRef.current?.reset();
                setFocus({ all: true });
              }}
            />
            {mode === 'task' && (
              <>
                <button className="btn" title="Open every unit" onClick={() => { setBulk('all'); setOverrides(new Map()); setFocus({ all: true }); }}>Expand all</button>
                <button className="btn" title="Collapse every unit" onClick={() => { setBulk('none'); setOverrides(new Map()); setFocus({ all: true }); }}>Collapse all</button>
              </>
            )}
          </div>
        )}
        {view === 'lore' && (
          <div className="tools lore-only">
            <Segmented
              items={loreModes}
              title="Lore view"
              value={loreMode}
              onChange={next => {
                setLoreMode(next);
                setActiveLoreFilters(new Set());
                loreRef.current?.reset();
                setFocus({ all: true });
              }}
            />
            {loreMode === 'mapping' && (
              <button
                className={`btn${loreTasks ? ' on' : ''}`}
                title="Toggle task breakdown in Mapping view"
                onClick={() => {
                  setLoreTasks(prev => !prev);
                  loreRef.current?.reset();
                  setFocus({ all: true });
                }}
              >
                {loreTasks ? 'Hide tasks' : 'Show tasks'}
              </button>
            )}
          </div>
        )}
        {view !== 'ledger' && (
          <div className="tools filter-bar">
            <input
              ref={searchRef}
              type="search"
              className="search"
              placeholder={view === 'lore' ? 'Search files, modules, units  ( / )' : 'Search steps  ( / )'}
              aria-label="Search steps"
              value={query}
              onChange={event => { setQuery(event.target.value); }}
            />
            <div className="filters" role="group" aria-label="Filter by state">
              {view === 'lore'
                ? loreChipList.map(([id, label]) => (
                  <button
                    key={id}
                    className={`chip fl${id === 'cycles' || id === 'splits' ? ' s-interrupted' : id === 'breaks' ? ' s-failed' : id === 'entry' ? ' s-running' : ''}${activeLoreFilters.has(id) ? ' on' : ''}`}
                    aria-pressed={activeLoreFilters.has(id)}
                    onClick={() => {
                      setActiveLoreFilters(prev => {
                        const next = new Set(prev);
                        if (next.has(id)) next.delete(id);
                        else next.add(id);
                        return next;
                      });
                    }}
                  >
                    {label}
                  </button>
                ))
                : filters.filter(f => f === 'retried' ? retriedCount > 0 : (stateCounts.get(f)?.length ?? 0) > 0 || activeFilters.has(f)).map(f => (
                  <button
                    key={f}
                    className={`chip fl s-${f}${activeFilters.has(f) ? ' on' : ''}`}
                    aria-pressed={activeFilters.has(f)}
                    onClick={() => {
                      setActiveFilters(prev => {
                        const next = new Set(prev);
                        if (next.has(f)) next.delete(f);
                        else next.add(f);
                        return next;
                      });
                    }}
                  >
                    {f === 'retried' ? `↻ retried ${retriedCount}` : `${f} ${stateCounts.get(f)?.length ?? 0}`}
                  </button>
                ))}
            </div>
            <span className="muted matches">{view === 'lore' ? '' : matcher.on ? plural(matcher.nodes, 'match', 'matches') : ''}</span>
          </div>
        )}
        {view !== 'ledger' && (
          <div className="tools nav-only">
            <button
              className="btn"
              title="Fit everything (0)"
              onClick={() => {
                if (view === 'timeline') timelineRef.current?.fit();
                else if (view === 'lore') loreRef.current?.fit();
                else flowRef.current?.fit();
              }}
            >
              Fit
            </button>
            <button
              className="btn icon"
              title="Zoom out (−)"
              aria-label="Zoom out"
              onClick={() => {
                if (view === 'timeline') timelineRef.current?.zoom(1 / 1.5);
                else if (view === 'lore') loreRef.current?.zoom(0.8);
                else flowRef.current?.zoom(0.8);
              }}
            >
              −
            </button>
            <button
              className="btn icon"
              title="Zoom in (+)"
              aria-label="Zoom in"
              onClick={() => {
                if (view === 'timeline') timelineRef.current?.zoom(1.5);
                else if (view === 'lore') loreRef.current?.zoom(1.25);
                else flowRef.current?.zoom(1.25);
              }}
            >
              +
            </button>
          </div>
        )}
      </div>

      <div className="main">
        <div className="area" data-view={view}>
          <FlowGraph
            ref={flowRef}
            ctx={ctx}
            open={openSet}
            look={flowLook}
            hidden={view !== 'graph'}
            onPick={id => { select(id); }}
            onClear={() => { select(null); }}
            onToggle={handleToggle}
            focus={view === 'graph' ? focus : {}}
            onFocusHandled={clearFocus}
          />
          <LoreGraph
            ref={loreRef}
            model={loreModel}
            mode={loreMode}
            showTasks={loreTasks}
            look={loreLook}
            emptyMessage={loreEmptyMessage}
            loading={loreStatus === 'loading'}
            hidden={view !== 'lore'}
            onPick={id => { select(id); }}
            onClear={() => { select(null); }}
            focus={view === 'lore' ? focus : {}}
            onFocusHandled={clearFocus}
          />
          <TimelineView
            ref={timelineRef}
            ctx={ctx}
            look={flowLook}
            hidden={view !== 'timeline'}
            onPick={id => { select(id); }}
          />
          <Ledger run={run} hidden={view !== 'ledger'} />
          {view === 'graph' && (
            <div className="legend" aria-hidden="true">
              {(['done', 'running', 'failed', 'interrupted', 'ready', 'waiting'] as State[]).map(s => (
                <span key={s}>
                  <i className={`sd s-${s}`} />
                  {s === 'running' ? 'work running' : s}
                </span>
              ))}
              <span><i className="sd det" />deterministic step</span>
              <span><b className="b-retry">↻</b>retries</span>
              <span><b className="b-fan">⑂</b>repair fan-out</span>
              <span className="hint">running is work state · process liveness is shown above · drag to pan · scroll or pinch to zoom · double-click a unit to open it</span>
            </div>
          )}
          {view === 'lore' && (
            <div className="legend" aria-hidden="true">
              <span><i className="sd s-interrupted" />cycle / split</span>
              <span><i className="sd s-failed" />seam break</span>
              <span><i className="sd s-running" />entry point</span>
              <span className="hint">
                {loreMode === 'mapping'
                  ? 'drag to pan · scroll or pinch to zoom · dashed amber = split · dashed red = seam break'
                  : 'drag to pan · scroll or pinch to zoom · solid = call · dashed = type'}
              </span>
            </div>
          )}
        </div>
        <Inspector
          ctx={ctx}
          subject={subject}
          loreModel={loreModel}
          details={details}
          onPick={(id: string, _kind: PickKind) => { select(id, true); }}
          onClose={() => { select(null); }}
        />
      </div>
    </>
  );
}
