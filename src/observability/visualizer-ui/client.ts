/**
 * Client-side interactive runtime script for the AAMF Migration Visualizer.
 *
 * Implements zero-flicker in-place SVG DOM patching, Unit -> Unit-Scoped Task
 * -> Full Compound ELK navigation, collapsible unit groups, corner minimap,
 * directional dependency highlighting, Unified Breadcrumb Inspector, Active Now
 * live workers drawer, Stage 0-2 & Stage 4 workspaces, Timeline view, and
 * History view — working seamlessly both live (SSE + /api/*) and offline.
 *
 * @module observability/visualizer-ui/client
 */

/**
 * Return the self-contained browser JavaScript embedded inside `<script>`.
 */
export function renderVisualizerClientScript(): string {
  return `
  (function () {
    const CONFIG = JSON.parse(document.getElementById('aamf-config').textContent || '{}');
    const $ = (id) => document.getElementById(id);
    const STORAGE_KEY_INSPECTOR_W = 'aamf.vis.inspectorWidth';

    const PALETTE = ['#38bdf8', '#10b981', '#a78bfa', '#f59e0b', '#fb7185', '#2dd4bf', '#818cf8', '#f97316'];

    let current = {
      snapshot: CONFIG.snapshot,
      taskLayout: CONFIG.taskLayout,
      unitLayout: CONFIG.unitLayout,
      topologyHash: CONFIG.topologyHash || '',
    };

    const initSnap = current.snapshot || {};
    let primaryView = 'graph';
    let focusedStage = deriveInitialFocusedStage(initSnap);
    let graphScope = deriveInitialGraphScope(current);
    let scopedUnitId = null;
    let scopedUnitLayout = null;
    const collapsedGroups = new Set();
    let collapseDoneUnits = false;

    let legendFilter = null;
    let unitFilter = '';
    let searchQuery = '';

    let selectedEntity = null; // { kind, id, title, crumbs }
    let inspectedDetail = null;
    let inspectorLedgerError = '';
    let inspectorTab = 'overview';
    let includePriorGenerations = false;
    let selectedInvocationId = null;
    let outputFormatted = true;
    let outputSearch = '';
    let outputFollowTail = true;
    let logsWarnErrorOnly = false;
    let activeNowOpen = false;

    let timelineData = null;
    let timelineLedgerError = '';
    let timelineGranularity = 'units';
    let timelineSort = 'start';

    let historyData = null;
    let historyLedgerError = '';
    let historySubTab = 'sessions';
    let invSearch = '';
    let invStageFilter = 'all';
    let invRoleFilter = 'all';
    let invStatusFilter = 'all';
    let invSort = 'newest';
    let obStatusFilter = 'open';

    let stage4ObUnitFilter = 'all';
    let stage4ObKindFilter = 'all';
    let minimapDismissed = false;
    let stageEarlyDetail = null;
    let stageEarlyLedgerError = '';
    let stageEarlyLoadedStage = null;
    let stageEarlyLoadedSig = '';
    let stageEarlyReqSeq = 0;

    let lastRenderedTopologyHash = $('dag-svg') ? current.topologyHash : '';
    let lastRenderedScope = $('dag-svg') ? (CONFIG.initialScope || graphScope) : '';
    let lastRenderedScopedUnitId = null;
    let scale = 1;
    let panX = 24;
    let panY = 24;
    let hasFittedOnce = false;
    let draggingCanvas = false;
    let dragStartX = 0;
    let dragStartY = 0;
    let dragMoved = false;
    let connectionState = CONFIG.liveEndpoint ? 'live' : 'static';
    let snapshotReceivedAtMs = Date.now();
    let inspectReqSeq = 0;
    let unitLayoutReqSeq = 0;
    let lastInspectedDetailJson = '';
    const openDetailsKeys = new Set();
    const closedDetailsKeys = new Set();
    let pollTimer = null;
    let pollInFlight = false;

    function esc(value) {
      return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    async function ledgerRequestError(res) {
      if (res.status !== 503) return '';
      const payload = await res.json();
      return typeof payload.error === 'string' ? payload.error : 'Run ledger is unavailable.';
    }

    function renderLedgerDetailError(message) {
      return '<div class="panel-card" role="alert"><div class="panel-card-head"><span>Run ledger unavailable</span></div><div class="card-meta">' + esc(message) + '</div></div>';
    }

    function trunc(text, max) {
      const s = String(text == null ? '' : text);
      return s.length <= max ? s : s.slice(0, Math.max(1, max - 1)) + '…';
    }

    function fmtDuration(ms) {
      const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
      const totalSec = Math.floor(safe / 1000);
      const h = Math.floor(totalSec / 3600);
      const m = Math.floor((totalSec % 3600) / 60);
      const s = totalSec % 60;
      if (h > 0) return h + 'h ' + m + 'm ' + s + 's';
      if (m > 0) return m + 'm ' + s + 's';
      return (safe / 1000).toFixed(1) + 's';
    }

    function fmtCompact(ms) {
      const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
      const totalSec = Math.floor(safe / 1000);
      const h = Math.floor(totalSec / 3600);
      const m = Math.floor((totalSec % 3600) / 60);
      const s = totalSec % 60;
      if (h > 0) return m > 0 ? h + 'h ' + m + 'm' : h + 'h';
      if (m > 0) return s > 0 ? m + 'm ' + s + 's' : m + 'm';
      return s + 's';
    }

    function fmtCost(usd) {
      const safe = Number.isFinite(usd) && usd > 0 ? usd : 0;
      const truncated = Math.floor((safe + 1e-9) * 100) / 100;
      return '$' + truncated.toFixed(2);
    }

    function fmtInvocationCost(inv) {
      return inv.pending || inv.status === 'running' || inv.status === 'unsettled' || inv.usageStatus === 'unavailable'
        ? '—' : fmtCost(inv.costUsd);
    }

    function fmtInvocationUsage(inv) {
      if (inv.status === 'running') return 'Usage pending';
      if (inv.status === 'unsettled') return 'Unsettled · no final invocation receipt';
      if (inv.usageStatus === 'unavailable') return 'Usage unavailable';
      return 'Usage: ' + (inv.usageStatus || 'unknown') + ' · ' + inv.inputTokens.toLocaleString()
        + ' recorded input (' + inv.cachedTokens.toLocaleString() + ' cache reads'
        + (inv.cacheWriteTokens != null ? ', ' + inv.cacheWriteTokens.toLocaleString() + ' cache writes' : '')
        + ') / ' + inv.outputTokens.toLocaleString() + ' output';
    }

    function fmtTimeShort(iso) {
      if (!iso) return '—';
      const d = new Date(iso);
      if (!Number.isFinite(d.getTime())) return String(iso);
      return d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
    }

    function fmtTimeCompact(iso) {
      if (!iso) return '—';
      const d = new Date(iso);
      if (!Number.isFinite(d.getTime())) return String(iso);
      const s = d.toISOString();
      return s.slice(5, 10) + ' ' + s.slice(11, 16) + 'Z';
    }

    function isOnline() {
      return Boolean(CONFIG.liveEndpoint || CONFIG.pollEndpoint);
    }

    function resolveClientRunStatus(snap) {
      if (snap && snap.runStatus) return snap.runStatus;
      if (!snap || snap.runId === 'waiting') return 'waiting';
      if (snap.runId === 'plan-preview') return 'plan-preview';
      if (Array.isArray(snap.safePoints) && snap.safePoints.some((sp) => sp.name === 'final' && sp.activeLine !== false)) {
        return 'completed';
      }
      return 'running';
    }

    function receiptDataKey(s) {
      return [s.invocations, s.costUsd, s.inputTokens, s.cachedTokens, s.cacheWriteTokens, s.outputTokens,
        JSON.stringify(s.usageCoverage), (s.activeAgents || []).map((a) => a.id || '').join(',')].join('|');
    }

    function snapshotDataKey(s) {
      if (!s) return '';
      const s4 = s.stage4 || {};
      const s5 = s.stage5 || {};
      const spLen = Array.isArray(s.safePoints) ? s.safePoints.length : 0;
      const s4ActiveLen = Array.isArray(s4.activeInvocations) ? s4.activeInvocations.length : (s4.activeInvocation ? 1 : 0);
      const s5ActiveLen = Array.isArray(s5.activeInvocations) ? s5.activeInvocations.length : (s5.activeInvocation ? 1 : 0);
      const lastRound = Array.isArray(s4.rounds) && s4.rounds.length > 0 ? s4.rounds[s4.rounds.length - 1] : null;
      const lastWaveSig = lastRound && lastRound.wave
        ? lastRound.wave.mergeStatus + ':' + lastRound.wave.runningCount + ':' + lastRound.wave.promotedCount + ':' + lastRound.wave.skippedCount + ':' + (lastRound.wave.workers || []).map((w) => w.status).join(',')
        : '';
      return [
        s.runStatus || '',
        s.ledgerDegradation ? s.ledgerDegradation.state + ':' + s.ledgerDegradation.message : '',
        s.currentStage != null ? s.currentStage : '',
        s.tasksCompleted || 0,
        s.tasksRunning || 0,
        s.tasksFailed || 0,
        s.unitsCertified || 0,
        s.unitsProvisional || 0,
        receiptDataKey(s),
        s.activeWorkers || 0,
        spLen,
        s4.currentRound != null ? s4.currentRound : '',
        s4.status || '',
        s4.updatedAt || '',
        s4ActiveLen,
        s5.currentRound != null ? s5.currentRound : '',
        s5.status || '',
        s5.updatedAt || '',
        s5ActiveLen,
        lastWaveSig,
      ].join('|');
    }

    function restoreDetailsState(root) {
      if (!root) return;
      root.querySelectorAll('details[data-details-key]').forEach((det) => {
        const key = det.getAttribute('data-details-key');
        if (!key) return;
        if (openDetailsKeys.has(key)) det.setAttribute('open', '');
        else if (closedDetailsKeys.has(key)) det.removeAttribute('open');
      });
    }

    document.addEventListener('toggle', (ev) => {
      const t = ev.target;
      if (!(t instanceof Element) || t.tagName !== 'DETAILS') return;
      const key = t.getAttribute('data-details-key');
      if (!key) return;
      if (t.hasAttribute('open')) {
        openDetailsKeys.add(key);
        closedDetailsKeys.delete(key);
      } else {
        openDetailsKeys.delete(key);
        closedDetailsKeys.add(key);
      }
    }, true);

    function deriveInitialFocusedStage(snap) {
      if (!snap || snap.runId === 'waiting') return 3;
      const st = Number(snap.currentStage != null ? snap.currentStage : 0);
      if (st >= 5 || snap.stage5) return 5;
      if (st >= 4 || snap.stage4) return 4;
      if (st >= 3) return 3;
      if ((current.unitLayout && current.unitLayout.nodes.length > 0) || (current.taskLayout && current.taskLayout.nodes.length > 0)) {
        return 3;
      }
      return Math.max(0, Math.min(5, st));
    }

    function deriveInitialGraphScope(payload) {
      if (payload.unitLayout && payload.unitLayout.nodes.length > 0) return 'units';
      if (payload.taskLayout && payload.taskLayout.nodes.length > 0) return 'tasks';
      return 'units';
    }

    function computeLiveActiveWallMs(snap) {
      const base = snap.activeWallTimeMs != null ? snap.activeWallTimeMs : (snap.wallTimeMs || 0);
      if (resolveClientRunStatus(snap) !== 'running') return base;
      return base + Math.max(0, Date.now() - snapshotReceivedAtMs);
    }

    function computeLiveStage4Elapsed(s4, runStatus) {
      if (!s4) return 0;
      const base = s4.activeElapsedMs != null ? s4.activeElapsedMs : (s4.elapsedMs || 0);
      if (runStatus !== 'running') return base;
      return base + Math.max(0, Date.now() - snapshotReceivedAtMs);
    }

    function getActiveGraphLayout() {
      if (graphScope === 'units') return current.unitLayout;
      if (graphScope === 'unit-tasks') {
        if (scopedUnitLayout) return scopedUnitLayout;
        return buildOfflineUnitScopedLayout(scopedUnitId);
      }
      return current.taskLayout;
    }

    function buildOfflineUnitScopedLayout(unitId) {
      const all = current.taskLayout || { nodes: [], edges: [], groups: [], width: 400, height: 200, stateCounts: {}, plannedStateCounts: {}, lifecycleCount: 0 };
      const nodes = all.nodes.filter((n) => n.unitId === unitId);
      const idSet = new Set(nodes.map((n) => n.id));
      const edges = all.edges.filter((e) => idSet.has(e.from) && idSet.has(e.to));
      const counts = { integrated: 0, running: 0, ready: 0, pending: 0, blocked: 0, failed: 0 };
      const planned = { integrated: 0, running: 0, ready: 0, pending: 0, blocked: 0, failed: 0 };
      let lifecycleCount = 0;
      let minX = Infinity, minY = Infinity, maxX = 0, maxY = 0;
      for (const n of nodes) {
        counts[n.state] = (counts[n.state] || 0) + 1;
        if (n.taskKind === 'spine' || n.taskKind === 'integrate') lifecycleCount += 1;
        else planned[n.state] = (planned[n.state] || 0) + 1;
        if (n.x < minX) minX = n.x;
        if (n.y < minY) minY = n.y;
        if (n.x + n.width > maxX) maxX = n.x + n.width;
        if (n.y + n.height > maxY) maxY = n.y + n.height;
      }
      if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 360; maxY = 160; }
      const pad = 28;
      const dx = minX - pad;
      const dy = minY - pad;
      const shiftedNodes = nodes.map((n) => ({
        ...n,
        x: n.x - dx,
        y: n.y - dy,
        dependsOn: (n.dependsOn || []).filter((d) => idSet.has(d)),
        dependents: (n.dependents || []).filter((d) => idSet.has(d)),
        externalDependsOn: (n.dependsOn || []).filter((d) => !idSet.has(d)),
        externalDependents: (n.dependents || []).filter((d) => !idSet.has(d)),
      }));
      const nodeMap = new Map(shiftedNodes.map((n) => [n.id, n]));
      const shiftedEdges = edges.map((e) => {
        const a = nodeMap.get(e.from);
        const b = nodeMap.get(e.to);
        const x1 = a ? a.x + a.width : e.x1 - dx;
        const y1 = a ? a.y + a.height / 2 : e.y1 - dy;
        const x2 = b ? b.x : e.x2 - dx;
        const y2 = b ? b.y + b.height / 2 : e.y2 - dy;
        const mx = (x1 + x2) / 2;
        return { ...e, x1, y1, x2, y2, path: 'M ' + x1 + ' ' + y1 + ' L ' + mx + ' ' + y1 + ' L ' + mx + ' ' + y2 + ' L ' + x2 + ' ' + y2 };
      });
      return {
        width: Math.max(360, maxX - minX + pad * 2),
        height: Math.max(160, maxY - minY + pad * 2),
        columnCount: 1,
        nodes: shiftedNodes,
        edges: shiftedEdges,
        groups: [],
        stateCounts: counts,
        plannedStateCounts: planned,
        lifecycleCount,
      };
    }

    // ─── Header, Banner & 5-Stage Pipeline Rail ─────────────────────────────

    function renderHeaderAndRail() {
      const s = current.snapshot;
      const runStatus = resolveClientRunStatus(s);
      const meta = (CONFIG.runStatusMeta && CONFIG.runStatusMeta[runStatus]) || {
        pillClass: 'pill-run-waiting', icon: '○', label: 'WAITING', titlePrefix: '', showBanner: false, bannerClass: '', bannerHeadline: '',
      };
      const isRunActive = runStatus === 'running';
      const pillLabel = isRunActive && s.runPid != null ? 'RUNNING · PID ' + s.runPid : meta.label;

      document.title = (meta.titlePrefix || '') + 'AAMF Migration Visualizer — ' + s.projectName;
      if ($('project-name')) $('project-name').textContent = s.projectName;

      const statusPill = $('run-status-pill');
      if (statusPill) {
        statusPill.className = 'pill ' + meta.pillClass;
        statusPill.dataset.runStatus = runStatus;
        statusPill.innerHTML = (isRunActive ? '<span class="live-dot"></span>' : '<span>' + esc(meta.icon) + '</span>')
          + '<span>' + esc(pillLabel) + '</span>';
      }

      const sesPill = $('session-gen-pill');
      if (sesPill) {
        const sesCount = s.sessionCount || (Array.isArray(s.sessions) ? s.sessions.length : 0);
        const gen = s.generation != null ? s.generation : 0;
        sesPill.textContent = (sesCount > 0 ? 'Session #' + sesCount : 'Run ' + trunc(s.runId, 12)) + ' · Gen ' + gen;
      }

      // Progress KPI
      const pct = s.tasksTotal > 0 ? Math.round((s.tasksCompleted / s.tasksTotal) * 100) : 0;
      const published = s.tasksPublished != null ? s.tasksPublished : Math.max(0, s.tasksCompleted - (s.tasksWipCompleted || 0));
      const wip = s.tasksWipCompleted || 0;
      const provText = s.unitsProvisional > 0 ? ' (' + s.unitsProvisional + ' prov)' : '';
      const progressEl = $('kpi-progress-pill');
      if (progressEl) {
        progressEl.title = published + ' published + ' + wip + ' in unit WIP · ' + s.unitsCertified + '/' + s.unitsTotal + ' certified' + provText;
        progressEl.innerHTML =
          '<span class="kpi-pill-label">Progress</span>'
          + '<span class="kpi-pill-val">' + s.tasksCompleted + '/' + s.tasksTotal + ' (' + pct + '%)</span>'
          + '<span class="kpi-pill-sub">· ' + s.unitsCertified + '/' + s.unitsTotal + ' cert' + esc(provText) + '</span>';
      }

      // Time KPI
      const activeMs = computeLiveActiveWallMs(s);
      const timeEl = $('kpi-time-pill');
      if (timeEl) {
        const tipParts = ['Active ' + fmtDuration(activeMs)];
        if (s.calendarSpanMs != null) tipParts.push('Calendar ' + fmtDuration(s.calendarSpanMs));
        if (s.pausedTimeMs != null && s.pausedTimeMs > 0) tipParts.push('Paused ' + fmtDuration(s.pausedTimeMs));
        if (s.totalComputeMs != null && s.totalComputeMs > 0) tipParts.push('Agent compute ' + fmtCompact(s.totalComputeMs));
        if (s.totalGateMs != null && s.totalGateMs > 0) tipParts.push('Gates ' + fmtCompact(s.totalGateMs));
        timeEl.title = tipParts.join(' · ');
        const valEl = $('kpi-active-time');
        if (valEl) valEl.textContent = fmtDuration(activeMs);
      }

      // Spend KPI
      const spendEl = $('kpi-spend-pill');
      if (spendEl) {
        const cachePct = Math.round((s.cacheHitRate || 0) * 100);
        const cov = s.usageCoverage;
        spendEl.title = cov.complete + ' complete, ' + cov.partial + ' partial, ' + cov.unavailable + ' unavailable, ' + cov.unknown + ' unknown'
          + ' · ' + s.inputTokens.toLocaleString() + ' recorded input (' + s.cachedTokens.toLocaleString() + ' cache reads, '
          + s.cacheWriteTokens.toLocaleString() + ' cache writes, ' + cachePct + '% prompt cache hit rate) · ' + s.outputTokens.toLocaleString() + ' output';
        spendEl.innerHTML =
          '<span class="kpi-pill-label">Estimated cost</span>'
          + '<span class="kpi-pill-val">' + esc(fmtCost(s.costUsd)) + '</span>'
          + '<span class="kpi-pill-sub">' + cov.complete + '/' + s.invocations + ' calls fully metered</span>';
      }

      // Active Agents Pill
      const agentsPill = $('active-agents-pill');
      const liveList = Array.isArray(s.activeAgents) ? s.activeAgents : [];
      const liveCount = liveList.length > 0 ? liveList.length : (s.activeWorkers || 0);
      if (agentsPill) {
        const cap = s.maxWorkers != null ? liveCount + ' / ' + s.maxWorkers : String(liveCount);
        agentsPill.classList.toggle('kpi-pill-active', isRunActive && liveCount > 0);
        agentsPill.classList.toggle('active', activeNowOpen);
        agentsPill.innerHTML =
          (isRunActive && liveCount > 0 ? '<span class="live-dot"></span>' : '<span>○</span>')
          + '<span class="kpi-pill-val">' + esc(cap) + '</span>'
          + '<span class="kpi-pill-sub">active</span>';
      }

      const ledgerBanner = $('ledger-degradation-banner');
      if (ledgerBanner) {
        const degradation = s.ledgerDegradation;
        ledgerBanner.classList.toggle('hidden', !degradation);
        const headline = ledgerBanner.querySelector('strong');
        if (headline) headline.textContent = degradation ? 'Run ledger ' + degradation.state : '';
        if ($('ledger-degradation-message')) $('ledger-degradation-message').textContent = degradation ? degradation.message : '';
      }

      // Run status banner
      const banner = $('run-status-banner');
      if (banner) {
        banner.className = 'run-status-banner' + (meta.showBanner ? ' visible ' + meta.bannerClass : '');
        if ($('run-banner-headline')) $('run-banner-headline').textContent = meta.bannerHeadline || '';
        if ($('run-banner-reason')) $('run-banner-reason').textContent = s.runStatusReason || '';
        if ($('run-banner-time')) $('run-banner-time').textContent = meta.showBanner ? 'Last activity: ' + fmtTimeShort(s.updatedAt) : '';
        const jumpBtn = $('jump-to-failure-btn');
        if (jumpBtn) jumpBtn.classList.toggle('hidden', runStatus !== 'failed');
      }

      // Primary view tabs
      document.querySelectorAll('.view-tab[data-view]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.view === primaryView);
      });

      renderStagesRail(s, runStatus);
      if (activeNowOpen) renderActiveNowDrawer();
    }

    function renderStagesRail(s, runStatus) {
      const strip = $('stages-strip');
      if (!strip) return;
      const stageList = Array.isArray(s.stages) && s.stages.length > 0 ? s.stages : CONFIG.defaultStages;
      strip.innerHTML = stageList.map((st, idx) => {
        let state = st.status;
        if (!state) {
          if (st.stage < s.currentStage || (runStatus === 'completed' && st.stage <= s.currentStage)) state = 'done';
          else if (st.stage === s.currentStage) state = runStatus === 'failed' ? 'failed' : runStatus === 'stopped' ? 'stopped' : 'active';
          else state = 'pending';
        }
        const clsMap = { done: 'stage-done', active: 'stage-active', failed: 'stage-failed', stopped: 'stage-stopped', pending: 'stage-pending' };
        const iconMap = { done: '✓', active: '●', failed: '✕', stopped: '■', pending: String(st.stage) };
        const isFocused = primaryView === 'graph' && focusedStage === st.stage;
        let sub = '';
        const convView = st.stage === 4 ? s.stage4 : st.stage === 5 ? s.stage5 : null;
        if (convView) {
          const rLbl = formatStage4StepperRoundLabel(convView);
          sub = rLbl + ' · ' + fmtCompact(computeLiveStage4Elapsed(convView, runStatus)) + ' · ' + fmtCost(convView.totalCostUsd);
        } else if (st.activeDurationMs > 0 || st.costUsd > 0) {
          const parts = [];
          if (st.activeDurationMs > 0) parts.push(fmtCompact(st.activeDurationMs));
          if (st.costUsd > 0) parts.push(fmtCost(st.costUsd));
          sub = parts.join(' · ');
        } else {
          sub = state === 'pending' ? 'pending' : state;
        }
        const arrow = idx < stageList.length - 1 ? '<span class="stage-arrow" aria-hidden="true">→</span>' : '';
        return '<button type="button" class="stage-step ' + (clsMap[state] || 'stage-pending') + '" data-stage="' + st.stage + '"' + (isFocused ? ' data-focused="true"' : '') + ' title="' + st.stage + ' ' + esc(st.title) + ' — ' + esc(sub) + '">'
          + '<span class="stage-dot">' + esc(iconMap[state] || String(st.stage)) + '</span>'
          + '<span class="stage-meta"><span class="stage-meta-top"><strong>' + st.stage + ' ' + esc(st.title) + '</strong></span>'
          + '<span class="stage-meta-sub">' + esc(sub) + '</span></span>'
          + '</button>' + arrow;
      }).join('');
    }

    // ─── Workspace Visibility Switching ─────────────────────────────────────

    function renderWorkspaces(forceFit, opts) {
      const o = opts || {};
      const liveTick = Boolean(o.liveTick);
      const dataChanged = o.dataChanged !== false;
      const s = current.snapshot;
      $('view-graph').classList.toggle('hidden', primaryView !== 'graph');
      $('view-timeline').classList.toggle('hidden', primaryView !== 'timeline');
      $('view-history').classList.toggle('hidden', primaryView !== 'history');

      if (primaryView === 'graph') {
        const showEarly = focusedStage < 3;
        const showConvergence = focusedStage === 4 || focusedStage === 5;
        const showStage3 = focusedStage === 3;
        $('stage-early-workspace').classList.toggle('hidden', !showEarly);
        $('stage3-workspace').classList.toggle('hidden', !showStage3);
        const s4Panel = $('stage4-panel');
        if (s4Panel) {
          s4Panel.classList.toggle('visible', showConvergence);
          if (showConvergence && (!liveTick || dataChanged)) renderStage4Workspace();
        }
        if (showEarly) renderEarlyStageWorkspace(focusedStage);
        if (showStage3) renderStage3Graph(forceFit);
      } else if (primaryView === 'timeline') {
        if (!liveTick || dataChanged || !timelineData) {
          void loadAndRenderTimeline();
        }
      } else if (primaryView === 'history') {
        if (!liveTick || dataChanged || !historyData) {
          void loadAndRenderHistory();
        }
      }
    }

    // ─── Stage 3 ELK Graph (Units / Unit-Scoped Tasks / Full Compound) ──────

    function renderLegendBar(layout) {
      const bar = $('legend-bar');
      if (!bar) return;
      const isUnits = graphScope === 'units';
      const order = isUnits ? CONFIG.unitOrder : CONFIG.taskOrder;
      const styles = isUnits ? CONFIG.unitStyles : CONFIG.taskStyles;
      const counts = isUnits ? (layout.stateCounts || {}) : (layout.plannedStateCounts || layout.stateCounts || {});
      const chips = order.map((st) => {
        const sty = styles[st];
        const count = counts[st] || 0;
        return '<button type="button" class="legend-chip' + (legendFilter === st ? ' active' : '') + '" data-legend-state="' + esc(st) + '" title="' + esc(sty.description) + '">'
          + '<span class="legend-swatch" style="background:' + sty.accent + ';border-color:' + sty.stroke + '">' + esc(sty.symbol) + '</span>'
          + '<span>' + esc(sty.label) + '</span>'
          + '<span class="legend-count">' + count + '</span>'
          + '</button>';
      }).join('');
      const milestoneNote = !isUnits && layout.lifecycleCount > 0
        ? '<span class="legend-milestone-note">(+' + layout.lifecycleCount + ' milestones)</span>'
        : '';
      bar.innerHTML = '<span class="legend-title">State Legend</span>' + chips + milestoneNote;
    }

    function renderGraphControls(layout) {
      document.querySelectorAll('.scope-btn[data-scope]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.scope === graphScope || (graphScope === 'unit-tasks' && btn.dataset.scope === 'units'));
      });
      const collapseDoneBtn = $('toggle-collapse-done');
      if (collapseDoneBtn) {
        collapseDoneBtn.classList.toggle('hidden', graphScope !== 'tasks');
        collapseDoneBtn.classList.toggle('active', collapseDoneUnits);
      }
      const unitFilterSel = $('unit-filter');
      if (unitFilterSel) {
        unitFilterSel.classList.toggle('hidden', graphScope === 'unit-tasks');
        const units = current.snapshot.units || [];
        const sig = units.map((u) => u.unitId).join(',');
        if (unitFilterSel.dataset.sig !== sig) {
          unitFilterSel.dataset.sig = sig;
          unitFilterSel.innerHTML = '<option value="">All units (' + units.length + ')</option>'
            + units.map((u) => '<option value="' + esc(u.unitId) + '">' + esc(u.name) + ' (' + esc(u.unitId) + ')</option>').join('');
          unitFilterSel.value = unitFilter;
        }
      }
      const crumbBar = $('unit-breadcrumb-bar');
      if (crumbBar) {
        if (graphScope === 'unit-tasks' && scopedUnitId) {
          crumbBar.classList.remove('hidden');
          const u = (current.snapshot.units || []).find((x) => x.unitId === scopedUnitId);
          const uPct = u && u.totalTasks > 0 ? Math.round((u.completedTasks / u.totalTasks) * 100) : 0;
          const totalUnits = (current.snapshot.units || []).length;
          crumbBar.innerHTML =
            '<div class="crumb-trail">'
            + '<button type="button" class="crumb-link" id="crumb-all-units">All Units (' + totalUnits + ')</button>'
            + '<span class="crumb-sep">›</span>'
            + '<span class="crumb-current" title="' + esc(u ? u.name : scopedUnitId) + '">' + esc(u ? u.name : scopedUnitId) + '</span>'
            + '<span class="card-meta">(' + (u ? u.completedTasks + '/' + u.totalTasks + ' · ' + uPct + '%' : (layout.nodes.length + ' nodes')) + ')</span>'
            + '</div>'
            + '<div class="toolbar-group">'
            + '<button type="button" class="ctrl-btn ctrl-btn-sm" id="crumb-inspect-unit">Inspect Unit</button>'
            + '<button type="button" class="ctrl-btn ctrl-btn-sm" id="crumb-full-tasks">All Tasks</button>'
            + '</div>';
        } else {
          crumbBar.classList.add('hidden');
        }
      }
      renderLegendBar(layout);
    }

    function buildClientEdgesSvg(edges, prefix, animateActive) {
      return edges.map((edge) => {
        const color = CONFIG.edgeColors[edge.state] || '#475569';
        const dash = edge.state === 'active' ? ' stroke-dasharray="6 4"' : edge.state === 'blocked' ? ' stroke-dasharray="4 4"' : '';
        const strokeW = edge.kind === 'unit' ? (edge.state === 'active' ? '2.6' : '2.1') : (edge.state === 'active' ? '2.0' : '1.5');
        const cls = animateActive && edge.state === 'active' ? 'dag-edge dag-edge-active' : 'dag-edge';
        return '<path class="' + cls + '" data-edge-from="' + esc(edge.from) + '" data-edge-to="' + esc(edge.to) + '" data-edge-kind="' + (edge.kind || 'task') + '" data-edge-state="' + edge.state + '" d="' + edge.path + '" fill="none" stroke="' + color + '" stroke-width="' + strokeW + '" stroke-linejoin="round" stroke-linecap="round"' + dash + ' marker-end="url(#' + prefix + '-arrow-' + edge.state + ')" />';
      }).join('\\n');
    }

    function computeTaskFooterText(node) {
      if (node.taskKind === 'spine') return 'SPINE · unit skeleton';
      if (node.taskKind === 'integrate') return 'INTEGRATE · unit finalize';
      const hasTel = (node.durationMs > 0) || (node.costUsd > 0) || (node.attempts > 0);
      if (hasTel) {
        const parts = [];
        if (node.durationMs > 0) parts.push(fmtCompact(node.durationMs));
        if (node.attempts > 0) parts.push(node.attempts + 'x');
        if (node.costUsd > 0) parts.push(fmtCost(node.costUsd));
        return parts.join(' · ');
      }
      const fb = [trunc(node.unitId, 14)];
      if (node.estimatedLines != null) fb.push('~' + node.estimatedLines + 'L');
      if (node.difficulty) fb.push(node.difficulty);
      return fb.join(' · ');
    }

    function computeUnitCardTexts(node) {
      const total = Math.max(0, node.totalTasks || 0);
      const completed = Math.min(total, Math.max(0, node.completedTasks || 0));
      const wipCount = Math.min(completed, Math.max(0, node.wipCompletedTasks || 0));
      const pubCount = node.publishedTasks != null ? Math.min(total, Math.max(0, node.publishedTasks)) : Math.max(0, completed - wipCount);
      const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
      const modeTag = node.executionMode === 'wide-unit' ? 'wide' : 'serial';
      const progressText = wipCount > 0
        ? completed + '/' + total + ' (' + pct + '%) · +' + wipCount + ' WIP'
        : completed + '/' + total + ' tasks (' + pct + '%) · ' + modeTag;
      const rightParts = [];
      if (node.activePhase && node.state === 'in-progress') rightParts.push('● ' + node.activePhase);
      else {
        if (node.activeWallMs > 0) rightParts.push(fmtCompact(node.activeWallMs));
        if (node.costUsd > 0) rightParts.push(fmtCost(node.costUsd));
      }
      return { total, completed, wipCount, pubCount, pct, modeTag, progressText, footerRight: rightParts.join(' · ') };
    }

    function buildClientGraphSvg(layout, scope, animateActive) {
      const isUnits = scope === 'units';
      const prefix = isUnits ? 'aamf-units' : 'aamf-tasks';
      const markers = Object.entries(CONFIG.edgeColors).map(([st, col]) =>
        '<marker id="' + prefix + '-arrow-' + st + '" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="' + col + '" /></marker>'
      ).join('');

      let groupsSvg = '';
      if (!isUnits && Array.isArray(layout.groups) && layout.groups.length > 0) {
        groupsSvg = '<g class="dag-groups">' + layout.groups.map((g) => {
          const sty = CONFIG.unitStyles[g.state] || CONFIG.unitStyles.pending;
          const modeTag = g.executionMode === 'wide-unit' ? 'wide' : 'serial';
          const maxChars = Math.max(16, Math.floor((g.width - 290) / 7.2));
          const title = esc(trunc(g.name + ' (' + g.unitId + ')', maxChars));
          const rp = [g.completedTasks + '/' + g.totalTasks];
          if (g.wipCompletedTasks > 0) rp.push('+' + g.wipCompletedTasks + ' WIP');
          rp.push(modeTag);
          if (g.activeWallMs > 0) rp.push(fmtCompact(g.activeWallMs));
          if (g.costUsd > 0) rp.push(fmtCost(g.costUsd));
          return '<g class="dag-group" data-group-unit="' + esc(g.unitId) + '" data-unit-state="' + g.state + '" data-full-height="' + g.height + '" data-header-height="' + g.headerHeight + '" transform="translate(' + g.x + ',' + g.y + ')">'
            + '<rect class="dag-group-bg" x="0" y="0" width="' + g.width + '" height="' + g.height + '" rx="12" ry="12" fill="#0d1527" fill-opacity="0.86" stroke="' + sty.stroke + '" stroke-opacity="0.45" stroke-width="1.4" />'
            + '<path class="dag-group-header-fill" d="M 12 0 H ' + (g.width - 12) + ' Q ' + g.width + ' 0 ' + g.width + ' 12 V ' + g.headerHeight + ' H 0 V 12 Q 0 0 12 0 Z" fill="' + sty.fill + '" fill-opacity="0.78" />'
            + '<line class="dag-group-divider" x1="0" y1="' + g.headerHeight + '" x2="' + g.width + '" y2="' + g.headerHeight + '" stroke="' + sty.stroke + '" stroke-opacity="0.28" stroke-width="1" />'
            + '<g class="dag-group-toggle" data-collapse-unit="' + esc(g.unitId) + '" role="button" tabindex="0">'
            + '<rect class="dag-group-toggle-bg" x="8" y="10" width="22" height="22" rx="6" fill="#090e1a" fill-opacity="0.65" stroke="' + sty.stroke + '" stroke-opacity="0.35" stroke-width="1" />'
            + '<text class="dag-group-chevron" x="19" y="25" text-anchor="middle" font-size="11" font-weight="700" fill="#cbd5e1">▾</text></g>'
            + '<rect class="dag-group-badge-bg" x="36" y="11" width="78" height="20" rx="10" fill="' + sty.badgeBg + '" />'
            + '<text class="dag-group-badge-text" x="75" y="24.5" text-anchor="middle" font-size="10.5" font-weight="600" fill="' + sty.badgeText + '">' + sty.symbol + ' ' + esc(sty.label) + '</text>'
            + '<text class="dag-group-title" x="122" y="25" font-size="12.5" font-weight="700" fill="#f1f5f9">' + title + '</text>'
            + '<text class="dag-group-meta" x="' + (g.width - 14) + '" y="25" text-anchor="end" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">' + esc(rp.join(' · ')) + '</text>'
            + '</g>';
        }).join('\\n') + '</g>';
      }

      const nodesSvg = layout.nodes.map((n) => {
        if (isUnits) {
          const sty = CONFIG.unitStyles[n.state] || CONFIG.unitStyles.pending;
          const info = computeUnitCardTexts(n);
          const barW = n.width - 28;
          const barY = n.height >= 92 ? 52 : 48;
          const pubW = info.total > 0 ? Math.round((barW * info.pubCount) / info.total) : 0;
          const wipW = info.total > 0 ? Math.min(barW - pubW, Math.round((barW * info.wipCount) / info.total)) : 0;
          const runW = info.total > 0 && n.activeAgentCount > 0
            ? Math.min(barW - pubW - wipW, Math.max(4, Math.round((barW * Math.min(n.activeAgentCount, info.total - info.completed)) / info.total)))
            : 0;
          const failW = n.state === 'failed' && pubW + wipW + runW < barW ? Math.min(barW - pubW - wipW - runW, 18) : 0;
          const debt = n.openDebtCount || 0;
          const debtTip = debt + ' open Stage 3 audit-debt finding' + (debt === 1 ? '' : 's') + ' tracked for Stage 4 verification/oracle closure';
          const debtBadge = debt > 0
            ? '<g class="dag-debt-badge"><title>' + esc(debtTip) + '</title><rect x="' + (n.width - 56) + '" y="30" width="46" height="15" rx="7.5" fill="#78350f" stroke="#fbbf24" stroke-width="0.7" /><text x="' + (n.width - 33) + '" y="40.5" text-anchor="middle" font-size="9" font-weight="700" fill="#fef3c7">▲ ' + debt + ' debt</text></g>'
            : '<g class="dag-debt-badge"></g>';
          const showTwo = n.height >= 92 && info.footerRight.length > 0;
          const bx = n.width - 92;
          return '<g class="dag-node' + (animateActive && n.state === 'in-progress' ? ' dag-node-running' : '') + '" data-node-id="' + esc(n.id) + '" data-unit-id="' + esc(n.unitId) + '" data-state="' + n.state + '" transform="translate(' + n.x + ',' + n.y + ')" role="button" tabindex="0">'
            + '<rect class="dag-node-bg" x="0" y="0" width="' + n.width + '" height="' + n.height + '" rx="10" ry="10" fill="' + sty.fill + '" stroke="' + sty.stroke + '" stroke-width="1.6" />'
            + '<path class="dag-node-accent" d="M 5.6 1.92 A 9.2 9.2 0 0 0 0.8 10 V ' + (n.height - 10) + ' A 9.2 9.2 0 0 0 5.6 ' + (n.height - 1.92).toFixed(2) + ' Z" fill="' + sty.accent + '" />'
            + '<rect class="dag-badge-bg" x="' + bx + '" y="8" width="82" height="19" rx="9.5" fill="' + sty.badgeBg + '" />'
            + '<text class="dag-badge-text" x="' + (bx + 41) + '" y="21" text-anchor="middle" font-size="10" font-weight="650" fill="' + sty.badgeText + '">' + sty.symbol + ' ' + esc(sty.label) + '</text>'
            + '<text class="dag-node-title" x="14" y="22.5" font-size="12" font-weight="650" fill="#f8fafc">' + esc(trunc(n.name, 18)) + '</text>'
            + '<text class="dag-node-sub" x="14" y="40" font-size="10.2" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">' + esc(trunc(n.targetPath || n.unitId, debt > 0 ? 20 : 28)) + '</text>'
            + debtBadge
            + '<rect x="14" y="' + barY + '" width="' + barW + '" height="7" rx="3.5" fill="#090e1a" stroke="#334155" stroke-width="0.7" />'
            + '<rect class="dag-bar-pub" x="14" y="' + barY + '" width="' + pubW + '" height="7" rx="3.5" fill="#10b981" />'
            + '<rect class="dag-bar-wip" x="' + (14 + pubW) + '" y="' + barY + '" width="' + wipW + '" height="7" rx="2" fill="#14b8a6" />'
            + '<rect class="dag-bar-run" x="' + (14 + pubW + wipW) + '" y="' + barY + '" width="' + runW + '" height="7" rx="2" fill="#3b82f6" />'
            + '<rect class="dag-bar-fail" x="' + (14 + pubW + wipW + runW) + '" y="' + barY + '" width="' + failW + '" height="7" rx="2" fill="#ef4444" />'
            + '<text class="dag-unit-progress-text" x="14" y="' + (barY + 20) + '" font-size="10.2" fill="#cbd5e1">' + esc(showTwo ? info.progressText : trunc(info.footerRight ? info.completed + '/' + info.total + ' (' + info.pct + '%) · ' + info.footerRight : info.progressText, 34)) + '</text>'
            + '<text class="dag-unit-footer-text" x="14" y="' + (n.height - 9) + '" font-size="10" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">' + esc(showTwo ? trunc(info.modeTag + ' · ' + info.footerRight, 32) : '') + '</text>'
            + '</g>';
        }
        const sty = CONFIG.taskStyles[n.state] || CONFIG.taskStyles.pending;
        const label = n.displayName || n.name || n.taskId;
        const pulse = animateActive && n.state === 'running' ? ' dag-node-running' : '';
        const kindCls = n.taskKind && n.taskKind !== 'task' ? ' dag-node-' + n.taskKind : '';
        const dash = n.state === 'blocked' ? ' stroke-dasharray="5 3"' : (n.taskKind === 'spine' || n.taskKind === 'integrate') ? ' stroke-dasharray="7 2.5"' : '';
        const bx = n.width - 84;
        const wip = n.wipCompleted
          ? '<g class="dag-wip-badge"><rect x="' + (n.width - 42) + '" y="' + (n.height - 22) + '" width="32" height="15" rx="7.5" fill="#134e4a" stroke="#2dd4bf" stroke-width="0.8" /><text x="' + (n.width - 26) + '" y="' + (n.height - 11.5) + '" text-anchor="middle" font-size="9" font-weight="700" fill="#ccfbf1">WIP</text></g>'
          : '<g class="dag-wip-badge"></g>';
        return '<g class="dag-node' + kindCls + pulse + '" data-node-id="' + esc(n.id) + '" data-unit-id="' + esc(n.unitId) + '" data-state="' + n.state + '" transform="translate(' + n.x + ',' + n.y + ')" role="button" tabindex="0">'
          + '<rect class="dag-node-bg" x="0" y="0" width="' + n.width + '" height="' + n.height + '" rx="10" ry="10" fill="' + sty.fill + '" stroke="' + sty.stroke + '" stroke-width="1.6"' + dash + ' />'
          + '<path class="dag-node-accent" d="M 5.6 1.92 A 9.2 9.2 0 0 0 0.8 10 V ' + (n.height - 10) + ' A 9.2 9.2 0 0 0 5.6 ' + (n.height - 1.92).toFixed(2) + ' Z" fill="' + sty.accent + '" />'
          + '<rect class="dag-badge-bg" x="' + bx + '" y="8" width="74" height="19" rx="9.5" fill="' + sty.badgeBg + '" />'
          + '<text class="dag-badge-text" x="' + (bx + 37) + '" y="21" text-anchor="middle" font-size="10" font-weight="650" fill="' + sty.badgeText + '">' + sty.symbol + ' ' + esc(sty.label) + '</text>'
          + '<text class="dag-node-title" x="14" y="22.5" font-size="12" font-weight="650" fill="#f8fafc">' + esc(trunc(label, 20)) + '</text>'
          + '<text class="dag-node-sub" x="14" y="40" font-size="10.2" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">' + esc(trunc(n.taskId, 28)) + '</text>'
          + '<text class="dag-task-footer-text" x="14" y="' + (n.height - 12) + '" font-size="10.2" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#cbd5e1">' + esc(trunc(computeTaskFooterText(n), n.wipCompleted ? 24 : 31)) + '</text>'
          + wip
          + '</g>';
      }).join('\\n');

      return '<svg class="dag-svg" id="dag-svg" xmlns="http://www.w3.org/2000/svg" width="' + layout.width + '" height="' + layout.height + '" viewBox="0 0 ' + layout.width + ' ' + layout.height + '">'
        + '<defs>' + markers + '</defs>'
        + groupsSvg
        + '<g class="dag-edges">' + buildClientEdgesSvg(layout.edges, prefix, animateActive) + '</g>'
        + '<g class="dag-nodes">' + nodesSvg + '</g>'
        + '</svg>';
    }

    function patchGraphSvgInPlace(layout, scope, animateActive) {
      const svg = $('dag-svg');
      if (!svg) return false;
      const isUnits = scope === 'units';
      const prefix = isUnits ? 'aamf-units' : 'aamf-tasks';
      const nodeMap = new Map(layout.nodes.map((n) => [n.id, n]));
      const nodeEls = svg.querySelectorAll('.dag-node[data-node-id]');
      if (nodeEls.length !== layout.nodes.length) return false;

      nodeEls.forEach((el) => {
        const n = nodeMap.get(el.dataset.nodeId);
        if (!n) return;
        const sty = (isUnits ? CONFIG.unitStyles[n.state] : CONFIG.taskStyles[n.state]) || CONFIG.taskStyles.pending;
        el.dataset.state = n.state;
        el.classList.toggle('dag-node-running', animateActive && (isUnits ? n.state === 'in-progress' : n.state === 'running'));
        const bg = el.querySelector('.dag-node-bg');
        if (bg) {
          bg.setAttribute('fill', sty.fill);
          bg.setAttribute('stroke', sty.stroke);
          if (n.state === 'blocked') bg.setAttribute('stroke-dasharray', '5 3');
          else if (n.taskKind === 'spine' || n.taskKind === 'integrate') bg.setAttribute('stroke-dasharray', '7 2.5');
          else bg.removeAttribute('stroke-dasharray');
        }
        const acc = el.querySelector('.dag-node-accent');
        if (acc) acc.setAttribute('fill', sty.accent);
        const bbg = el.querySelector('.dag-badge-bg');
        if (bbg) bbg.setAttribute('fill', sty.badgeBg);
        const btxt = el.querySelector('.dag-badge-text');
        if (btxt) { btxt.setAttribute('fill', sty.badgeText); btxt.textContent = sty.symbol + ' ' + sty.label; }

        if (isUnits) {
          const info = computeUnitCardTexts(n);
          const barW = n.width - 28;
          const pubW = info.total > 0 ? Math.round((barW * info.pubCount) / info.total) : 0;
          const wipW = info.total > 0 ? Math.min(barW - pubW, Math.round((barW * info.wipCount) / info.total)) : 0;
          const runW = info.total > 0 && n.activeAgentCount > 0
            ? Math.min(barW - pubW - wipW, Math.max(4, Math.round((barW * Math.min(n.activeAgentCount, info.total - info.completed)) / info.total)))
            : 0;
          const failW = n.state === 'failed' && pubW + wipW + runW < barW ? Math.min(barW - pubW - wipW - runW, 18) : 0;
          const pEl = el.querySelector('.dag-bar-pub'); if (pEl) pEl.setAttribute('width', String(pubW));
          const wEl = el.querySelector('.dag-bar-wip'); if (wEl) { wEl.setAttribute('x', String(14 + pubW)); wEl.setAttribute('width', String(wipW)); }
          const rEl = el.querySelector('.dag-bar-run'); if (rEl) { rEl.setAttribute('x', String(14 + pubW + wipW)); rEl.setAttribute('width', String(runW)); }
          const fEl = el.querySelector('.dag-bar-fail'); if (fEl) { fEl.setAttribute('x', String(14 + pubW + wipW + runW)); fEl.setAttribute('width', String(failW)); }
          const showTwo = n.height >= 92 && info.footerRight.length > 0;
          const ptEl = el.querySelector('.dag-unit-progress-text');
          if (ptEl) ptEl.textContent = showTwo ? info.progressText : trunc(info.footerRight ? info.completed + '/' + info.total + ' (' + info.pct + '%) · ' + info.footerRight : info.progressText, 34);
          const ftEl = el.querySelector('.dag-unit-footer-text');
          if (ftEl) ftEl.textContent = showTwo ? trunc(info.modeTag + ' · ' + info.footerRight, 32) : '';
          const debt = n.openDebtCount || 0;
          const debtEl = el.querySelector('.dag-debt-badge');
          if (debtEl) {
            const debtTip = debt + ' open Stage 3 audit-debt finding' + (debt === 1 ? '' : 's') + ' tracked for Stage 4 verification/oracle closure';
            debtEl.innerHTML = debt > 0
              ? '<title>' + esc(debtTip) + '</title><rect x="' + (n.width - 56) + '" y="30" width="46" height="15" rx="7.5" fill="#78350f" stroke="#fbbf24" stroke-width="0.7" /><text x="' + (n.width - 33) + '" y="40.5" text-anchor="middle" font-size="9" font-weight="700" fill="#fef3c7">▲ ' + debt + ' debt</text>'
              : '';
          }
          const subEl = el.querySelector('.dag-node-sub');
          if (subEl) subEl.textContent = trunc(n.targetPath || n.unitId, debt > 0 ? 20 : 28);
        } else {
          const ftEl = el.querySelector('.dag-task-footer-text');
          if (ftEl) ftEl.textContent = trunc(computeTaskFooterText(n), n.wipCompleted ? 24 : 31);
          const wipEl = el.querySelector('.dag-wip-badge');
          if (wipEl) {
            wipEl.innerHTML = n.wipCompleted
              ? '<rect x="' + (n.width - 42) + '" y="' + (n.height - 22) + '" width="32" height="15" rx="7.5" fill="#134e4a" stroke="#2dd4bf" stroke-width="0.8" /><text x="' + (n.width - 26) + '" y="' + (n.height - 11.5) + '" text-anchor="middle" font-size="9" font-weight="700" fill="#ccfbf1">WIP</text>'
              : '';
          }
        }
      });

      const edgeMap = new Map(layout.edges.map((e) => [e.from + '->' + e.to, e]));
      svg.querySelectorAll('.dag-edge[data-edge-from]').forEach((el) => {
        const edge = edgeMap.get(el.dataset.edgeFrom + '->' + el.dataset.edgeTo);
        if (!edge) return;
        const color = CONFIG.edgeColors[edge.state] || '#475569';
        const edgeKind = edge.kind || el.dataset.edgeKind || (isUnits ? 'unit' : 'task');
        const strokeW = edgeKind === 'unit'
          ? (edge.state === 'active' ? '2.6' : '2.1')
          : (edge.state === 'active' ? '2.0' : '1.5');
        el.dataset.edgeState = edge.state;
        el.setAttribute('stroke', color);
        el.setAttribute('stroke-width', strokeW);
        el.setAttribute('marker-end', 'url(#' + prefix + '-arrow-' + edge.state + ')');
        if (edge.state === 'active') el.setAttribute('stroke-dasharray', '6 4');
        else if (edge.state === 'blocked') el.setAttribute('stroke-dasharray', '4 4');
        else el.removeAttribute('stroke-dasharray');
        el.classList.toggle('dag-edge-active', animateActive && edge.state === 'active');
      });

      if (!isUnits && Array.isArray(layout.groups)) {
        const groupMap = new Map(layout.groups.map((g) => [g.unitId, g]));
        svg.querySelectorAll('.dag-group[data-group-unit]').forEach((el) => {
          const g = groupMap.get(el.dataset.groupUnit);
          if (!g) return;
          const sty = CONFIG.unitStyles[g.state] || CONFIG.unitStyles.pending;
          el.dataset.unitState = g.state;
          const bg = el.querySelector('.dag-group-bg'); if (bg) bg.setAttribute('stroke', sty.stroke);
          const hf = el.querySelector('.dag-group-header-fill'); if (hf) hf.setAttribute('fill', sty.fill);
          const div = el.querySelector('.dag-group-divider'); if (div) div.setAttribute('stroke', sty.stroke);
          const togRect = el.querySelector('.dag-group-toggle-bg, .dag-group-toggle rect'); if (togRect) togRect.setAttribute('stroke', sty.stroke);
          const bbg = el.querySelector('.dag-group-badge-bg'); if (bbg) bbg.setAttribute('fill', sty.badgeBg);
          const btxt = el.querySelector('.dag-group-badge-text'); if (btxt) { btxt.setAttribute('fill', sty.badgeText); btxt.textContent = sty.symbol + ' ' + sty.label; }
          const rp = [g.completedTasks + '/' + g.totalTasks];
          if (g.wipCompletedTasks > 0) rp.push('+' + g.wipCompletedTasks + ' WIP');
          rp.push(g.executionMode === 'wide-unit' ? 'wide' : 'serial');
          if (g.activeWallMs > 0) rp.push(fmtCompact(g.activeWallMs));
          if (g.costUsd > 0) rp.push(fmtCost(g.costUsd));
          const metaEl = el.querySelector('.dag-group-meta'); if (metaEl) metaEl.textContent = rp.join(' · ');
        });
      }
      return true;
    }

    function applyCollapsedGroupsToSvg() {
      const svg = $('dag-svg');
      if (!svg || graphScope !== 'tasks') return;
      const doneUnits = new Set(
        (current.snapshot.units || [])
          .filter((u) => u.status === 'certified' || u.status === 'provisional')
          .map((u) => u.unitId)
      );
      const effectiveCollapsed = new Set(collapsedGroups);
      if (collapseDoneUnits) doneUnits.forEach((id) => effectiveCollapsed.add(id));

      svg.querySelectorAll('.dag-group[data-group-unit]').forEach((gEl) => {
        const uid = gEl.dataset.groupUnit;
        const isCol = effectiveCollapsed.has(uid);
        gEl.classList.toggle('dag-group-collapsed', isCol);
        const bg = gEl.querySelector('.dag-group-bg');
        const div = gEl.querySelector('.dag-group-divider');
        const chev = gEl.querySelector('.dag-group-chevron');
        if (bg) bg.setAttribute('height', isCol ? (gEl.dataset.headerHeight || '42') : (gEl.dataset.fullHeight || '120'));
        if (div) div.style.display = isCol ? 'none' : '';
        if (chev) chev.textContent = isCol ? '▸' : '▾';
      });

      const nodeUnitMap = new Map();
      svg.querySelectorAll('.dag-node[data-node-id]').forEach((nEl) => {
        const uid = nEl.dataset.unitId;
        nodeUnitMap.set(nEl.dataset.nodeId, uid);
        nEl.classList.toggle('dag-hidden-collapsed', effectiveCollapsed.has(uid));
      });
      svg.querySelectorAll('.dag-edge[data-edge-from]').forEach((eEl) => {
        const uFrom = nodeUnitMap.get(eEl.dataset.edgeFrom);
        const uTo = nodeUnitMap.get(eEl.dataset.edgeTo);
        const hide = (uFrom && effectiveCollapsed.has(uFrom)) || (uTo && effectiveCollapsed.has(uTo));
        eEl.classList.toggle('dag-hidden-collapsed', Boolean(hide));
      });
    }

    function applyGraphFilteringAndHighlight(layout) {
      const svg = $('dag-svg');
      if (!svg) return;
      const q = searchQuery.trim().toLowerCase();
      const selectedNodeId =
        selectedEntity && ((graphScope === 'units' && selectedEntity.kind === 'unit') || (graphScope !== 'units' && selectedEntity.kind === 'task'))
          ? selectedEntity.id
          : null;

      const nodeById = new Map(layout.nodes.map((n) => [n.id, n]));
      const upstream = new Set();
      const downstream = new Set();
      if (selectedNodeId && nodeById.has(selectedNodeId)) {
        const upQueue = [...(nodeById.get(selectedNodeId).dependsOn || [])];
        while (upQueue.length > 0) {
          const cur = upQueue.pop();
          if (!cur || upstream.has(cur) || !nodeById.has(cur)) continue;
          upstream.add(cur);
          for (const d of (nodeById.get(cur).dependsOn || [])) upQueue.push(d);
        }
        const dnQueue = [...(nodeById.get(selectedNodeId).dependents || [])];
        while (dnQueue.length > 0) {
          const cur = dnQueue.pop();
          if (!cur || downstream.has(cur) || !nodeById.has(cur)) continue;
          downstream.add(cur);
          for (const d of (nodeById.get(cur).dependents || [])) dnQueue.push(d);
        }
      }

      const hasFilter = Boolean(legendFilter || unitFilter || q);
      const matchingIds = new Set();
      for (const n of layout.nodes) {
        let ok = true;
        if (legendFilter && n.state !== legendFilter) ok = false;
        if (unitFilter && n.unitId !== unitFilter) ok = false;
        if (q) {
          const hay = [n.id, n.name, n.displayName, n.unitId, n.unitName, n.targetPath].filter(Boolean).join(' ').toLowerCase();
          if (!hay.includes(q)) ok = false;
        }
        if (ok) matchingIds.add(n.id);
      }

      svg.querySelectorAll('.dag-node[data-node-id]').forEach((el) => {
        const id = el.dataset.nodeId;
        const isSel = id === selectedNodeId;
        const isUp = upstream.has(id);
        const isDn = downstream.has(id);
        el.classList.toggle('is-selected', isSel);
        el.classList.toggle('is-upstream', isUp);
        el.classList.toggle('is-downstream', isDn);
        const dimBySel = Boolean(selectedNodeId && !isSel && !isUp && !isDn);
        const dimByFilter = Boolean(hasFilter && !matchingIds.has(id));
        el.classList.toggle('is-dimmed', dimBySel || dimByFilter);
      });

      svg.querySelectorAll('.dag-edge[data-edge-from]').forEach((el) => {
        const from = el.dataset.edgeFrom;
        const to = el.dataset.edgeTo;
        const isUp = Boolean(selectedNodeId && (to === selectedNodeId || upstream.has(to)) && upstream.has(from));
        const isDn = Boolean(selectedNodeId && (from === selectedNodeId || downstream.has(from)) && downstream.has(to));
        el.classList.toggle('is-upstream', isUp);
        el.classList.toggle('is-downstream', isDn);
        const dimBySel = Boolean(selectedNodeId && !isUp && !isDn);
        const dimByFilter = Boolean(hasFilter && (!matchingIds.has(from) || !matchingIds.has(to)));
        el.classList.toggle('is-dimmed', dimBySel || dimByFilter);
      });
    }

    function renderStage3Graph(forceFit) {
      const layout = getActiveGraphLayout();
      renderGraphControls(layout);

      const stageEl = $('canvas-stage');
      if (!stageEl) return;
      const runStatus = resolveClientRunStatus(current.snapshot);
      const animate = runStatus === 'running';

      if (!layout || !layout.nodes || layout.nodes.length === 0) {
        stageEl.innerHTML =
          '<div class="empty-graph"><h3>Waiting for Migration Plan</h3><p>'
          + esc(current.snapshot.stageLabel || 'Waiting for migration run to start')
          + ' — the left-to-right orthogonal graph will appear automatically once Stage 1 proposes units or Stage 2 freezes the executable plan.</p></div>';
        lastRenderedTopologyHash = '';
        lastRenderedScope = '';
        renderMinimap(null);
        return;
      }

      const sameTopology =
        lastRenderedTopologyHash === current.topologyHash
        && lastRenderedScope === graphScope
        && lastRenderedScopedUnitId === scopedUnitId;

      if (!sameTopology || !patchGraphSvgInPlace(layout, graphScope, animate)) {
        stageEl.innerHTML = buildClientGraphSvg(layout, graphScope, animate);
        lastRenderedTopologyHash = current.topologyHash;
        lastRenderedScope = graphScope;
        lastRenderedScopedUnitId = scopedUnitId;
      }

      applyCollapsedGroupsToSvg();
      applyGraphFilteringAndHighlight(layout);
      if (forceFit || !hasFittedOnce) {
        initialGraphFit(layout);
        hasFittedOnce = true;
      } else {
        applyTransform();
      }
      renderMinimap(layout);
    }

    function applyTransform() {
      const stageEl = $('canvas-stage');
      if (stageEl) stageEl.style.transform = 'translate(' + panX + 'px,' + panY + 'px) scale(' + scale + ')';
      const zoomLbl = $('zoom-label');
      if (zoomLbl) zoomLbl.textContent = Math.round(scale * 100) + '%';
      updateMinimapViewport();
    }

    function fitGraphToViewport(layout) {
      const vp = $('canvas-viewport');
      const l = layout || getActiveGraphLayout();
      if (!vp || !l || !l.width || !l.height) return;
      const vw = vp.clientWidth || 960;
      const vh = vp.clientHeight || 600;
      const pad = 28;
      const sx = (vw - pad * 2) / l.width;
      const sy = (vh - pad * 2) / l.height;
      scale = Math.max(0.03, Math.min(1.15, Math.min(sx, sy)));
      panX = (vw - l.width * scale) / 2;
      panY = (vh - l.height * scale) / 2;
      applyTransform();
    }

    function initialGraphFit(layout) {
      const l = layout || getActiveGraphLayout();
      const vp = $('canvas-viewport');
      if (!vp || !l || !l.width || !l.height) return;
      if (graphScope === 'tasks') {
        const vw = vp.clientWidth || 960;
        const vh = vp.clientHeight || 600;
        const pad = 28;
        const fullFitScale = Math.min((vw - pad * 2) / l.width, (vh - pad * 2) / l.height);
        const hasActiveNodes = (l.nodes || []).some((n) => n.state === 'running' || n.state === 'in-progress' || n.state === 'failed');
        const hasActiveGroups = Array.isArray(l.groups) && l.groups.some((g) => g.state === 'in-progress' || g.state === 'failed');
        if (fullFitScale < 0.25 && (hasActiveNodes || hasActiveGroups)) {
          focusActiveNodes();
          return;
        }
      }
      fitGraphToViewport(l);
    }

    function focusActiveNodes() {
      const layout = getActiveGraphLayout();
      const vp = $('canvas-viewport');
      if (!layout || !vp || !layout.nodes.length) return;
      const activeNodes = layout.nodes.filter((n) => n.state === 'running' || n.state === 'in-progress' || n.state === 'failed');
      const activeGroups = (graphScope === 'tasks' && Array.isArray(layout.groups))
        ? layout.groups.filter((g) => g.state === 'in-progress' || g.state === 'failed')
        : [];
      let targets = [];
      if (graphScope === 'tasks' && activeGroups.length > 0) {
        const groupUnits = new Set(activeGroups.map((g) => g.unitId));
        targets = activeGroups.concat(activeNodes.filter((n) => !groupUnits.has(n.unitId)));
      } else if (activeNodes.length > 0) {
        targets = activeNodes;
      }
      if (targets.length === 0) {
        fitGraphToViewport(layout);
        return;
      }
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const n of targets) {
        minX = Math.min(minX, n.x); minY = Math.min(minY, n.y);
        maxX = Math.max(maxX, n.x + n.width); maxY = Math.max(maxY, n.y + n.height);
      }
      const bw = Math.max(260, maxX - minX + 80);
      const bh = Math.max(140, maxY - minY + 80);
      const vw = vp.clientWidth || 960;
      const vh = vp.clientHeight || 600;
      scale = Math.max(0.12, Math.min(1.1, Math.min(vw / bw, vh / bh)));
      panX = vw / 2 - ((minX + maxX) / 2) * scale;
      panY = vh / 2 - ((minY + maxY) / 2) * scale;
      applyTransform();
    }

    // ─── Corner Minimap ─────────────────────────────────────────────────────

    function renderMinimap(layout) {
      const box = $('minimap-box');
      if (!box) return;
      if (!layout || !layout.nodes || layout.nodes.length <= 25) {
        box.classList.add('hidden');
        box.classList.remove('minimap-collapsed');
        return;
      }
      box.classList.remove('hidden');
      if (minimapDismissed) {
        box.classList.add('minimap-collapsed');
        box.innerHTML = '<button type="button" class="minimap-restore-btn" id="minimap-toggle" title="Show minimap">Map</button>';
        return;
      }
      box.classList.remove('minimap-collapsed');
      const isUnits = graphScope === 'units';
      const styles = isUnits ? CONFIG.unitStyles : CONFIG.taskStyles;
      const rects = layout.nodes.map((n) => {
        const sty = styles[n.state] || styles.pending;
        return '<rect x="' + n.x + '" y="' + n.y + '" width="' + n.width + '" height="' + n.height + '" rx="6" fill="' + sty.accent + '" fill-opacity="0.75" />';
      }).join('');
      box.innerHTML =
        '<button type="button" class="minimap-toggle-btn" id="minimap-toggle" title="Hide minimap" aria-label="Hide minimap">×</button>'
        + '<svg class="minimap-svg" id="minimap-svg" viewBox="0 0 ' + layout.width + ' ' + layout.height + '" preserveAspectRatio="xMidYMid meet">'
        + rects
        + '<rect class="minimap-viewport" id="minimap-vp" x="0" y="0" width="100" height="100" />'
        + '</svg>';
      updateMinimapViewport();
    }

    function updateMinimapViewport() {
      const vpRect = $('minimap-vp');
      const vp = $('canvas-viewport');
      const layout = getActiveGraphLayout();
      if (!vpRect || !vp || !layout || !layout.width) return;
      const gx = -panX / scale;
      const gy = -panY / scale;
      const gw = vp.clientWidth / scale;
      const gh = vp.clientHeight / scale;
      vpRect.setAttribute('x', String(Math.max(0, gx)));
      vpRect.setAttribute('y', String(Math.max(0, gy)));
      vpRect.setAttribute('width', String(Math.min(layout.width, Math.max(40, gw))));
      vpRect.setAttribute('height', String(Math.min(layout.height, Math.max(40, gh))));
    }

    async function openUnitScopedGraph(unitId) {
      primaryView = 'graph';
      focusedStage = 3;
      graphScope = 'unit-tasks';
      scopedUnitId = unitId;
      scopedUnitLayout = null;
      hasFittedOnce = false;
      const targetUnit = unitId;
      const seq = ++unitLayoutReqSeq;
      renderHeaderAndRail();
      renderWorkspaces(true);
      if (isOnline()) {
        try {
          const res = await fetch('/api/layout/unit/' + encodeURIComponent(targetUnit));
          if (seq !== unitLayoutReqSeq || graphScope !== 'unit-tasks' || scopedUnitId !== targetUnit) return;
          if (res.ok) {
            const nextLayout = await res.json();
            if (seq !== unitLayoutReqSeq || graphScope !== 'unit-tasks' || scopedUnitId !== targetUnit) return;
            scopedUnitLayout = nextLayout;
            renderWorkspaces(true);
          }
        } catch {
          // Offline fallback handled automatically
        }
      }
    }

    // ─── Stage 0, 1, 2 Workspace ────────────────────────────────────────────

    function renderEarlyStageWorkspace(stageNum) {
      const el = $('stage-early-workspace');
      if (!el) return;
      const s = current.snapshot;
      const st = (s.stages || []).find((x) => x.stage === stageNum) || CONFIG.defaultStages[stageNum] || { stage: stageNum, title: 'Stage ' + stageNum, status: 'pending', activeDurationMs: 0, computeMs: 0, gateMs: 0, costUsd: 0, invocations: 0, substeps: [] };

      const stageSig = [
        st.status || '',
        st.invocations || 0,
        receiptDataKey(s),
        st.activeDurationMs || 0,
        Array.isArray(st.substeps) ? st.substeps.length : 0,
        s.ledgerDegradation ? s.ledgerDegradation.state + ':' + s.ledgerDegradation.message : '',
      ].join('|');

      if (isOnline() && (stageEarlyLoadedStage !== stageNum || stageEarlyLoadedSig !== stageSig)) {
        const switchingStage = stageEarlyLoadedStage !== stageNum;
        stageEarlyLoadedStage = stageNum;
        stageEarlyLoadedSig = stageSig;
        if (switchingStage) {
          stageEarlyDetail = null;
          stageEarlyLedgerError = '';
        }
        const reqSeq = ++stageEarlyReqSeq;
        void fetch('/api/inspect/stage/' + stageNum).then(async (r) => {
          if (reqSeq !== stageEarlyReqSeq) return null;
          if (!r.ok) {
            const error = await ledgerRequestError(r);
            if (error) {
              stageEarlyLedgerError = error;
              if (focusedStage === stageNum) renderEarlyStageWorkspace(stageNum);
            }
            return null;
          }
          stageEarlyLedgerError = '';
          return r.json();
        }).then((d) => {
          if (reqSeq !== stageEarlyReqSeq) return;
          if (d && focusedStage === stageNum) {
            stageEarlyDetail = d;
            renderEarlyStageWorkspace(stageNum);
          }
        }).catch(() => {});
      }

      const d = stageEarlyDetail;
      if (stageEarlyLedgerError) {
        el.innerHTML = renderLedgerDetailError(stageEarlyLedgerError);
        return;
      }
      const hasSubsteps = (st.substeps || []).length > 0;
      const substepsCard = hasSubsteps
        ? '<div class="panel-card"><div class="panel-card-head"><span>Substeps</span></div>'
          + '<div class="data-table-wrap"><table class="data-table"><thead><tr><th>Substep</th><th>Status</th><th>Count</th><th>Duration</th></tr></thead><tbody>'
          + st.substeps.map((sub) =>
            '<tr><td><strong>' + esc(sub.label) + '</strong></td><td class="nowrap"><span class="mini-badge ' + statusBadgeClass(sub.status) + '">' + esc(sub.status) + '</span></td><td class="num nowrap">' + sub.count + '</td><td class="mono nowrap">' + esc(fmtDuration(sub.durationMs)) + '</td></tr>'
          ).join('') + '</tbody></table></div></div>'
        : '';

      const artifactsHtml = d && Array.isArray(d.artifacts) && d.artifacts.length > 0
        ? '<div class="stage-early-grid">' + d.artifacts.map((art) =>
            '<div class="metric-box"><div class="metric-box-label artifact-name">' + esc(art.name) + '</div>'
            + '<div class="metric-box-val">' + (art.exists ? '<span class="mini-badge mini-ok">✓ present</span>' : '<span class="mini-badge mini-neutral">pending</span>') + '</div>'
            + '<div class="card-meta" style="margin-top:4px">' + esc(art.path) + '</div></div>'
          ).join('') + '</div>'
        : '<div class="muted">' + (isOnline() ? 'Loading stage artifacts…' : 'Artifact inspection available in live watch mode.') + '</div>';

      const invsHtml = d && Array.isArray(d.invocations) && d.invocations.length > 0
        ? '<div class="data-table-wrap"><table class="data-table"><thead><tr><th>Role</th><th>Model</th><th>Status</th><th>Duration</th><th>Estimated cost</th><th></th></tr></thead><tbody>'
          + d.invocations.map((inv) =>
            '<tr class="clickable-row" data-inspect-kind="invocation" data-inspect-id="' + esc(inv.id) + '">'
            + '<td class="nowrap"><strong>' + esc(inv.role) + '</strong> #' + inv.attempt + '</td>'
            + '<td class="mono nowrap">' + esc(inv.model) + '</td>'
            + '<td class="nowrap"><span class="mini-badge ' + statusBadgeClass(inv.status) + '">' + esc(inv.status) + '</span></td>'
            + '<td class="mono nowrap">' + esc(inv.durationMs != null ? fmtDuration(inv.durationMs) : '—') + '</td>'
            + '<td class="mono nowrap">' + esc(fmtInvocationCost(inv)) + '</td>'
            + '<td class="nowrap"><button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="' + esc(inv.id) + '">Stream Output →</button></td>'
            + '</tr>'
          ).join('') + '</tbody></table></div>'
        : '<div class="muted">No agent invocations recorded in Stage ' + stageNum + '.</div>';

      const hasGates = Boolean(d && Array.isArray(d.gates) && d.gates.length > 0);
      const gatesCard = hasGates
        ? '<div class="panel-card"><div class="panel-card-head"><span>Stage Gates</span></div>'
          + '<div class="stage4-gates-grid">' + d.gates.map((g) =>
            '<div class="stage4-gate-card ' + (g.passed ? 'stage4-gate-pass' : 'stage4-gate-fail') + '">'
            + '<div class="stage4-gate-top"><span class="stage4-gate-name">' + esc(g.gateName) + '</span>'
            + '<span class="mini-badge ' + (g.passed ? 'mini-ok' : 'mini-fail') + '">' + (g.passed ? '✓ PASS' : '✕ FAIL') + '</span></div>'
            + '<div class="stage4-gate-meta"><span>' + (g.findings ? g.findings.length : 0) + ' findings</span><span title="' + esc(fmtTimeShort(g.createdAt)) + '">' + esc(fmtTimeCompact(g.createdAt)) + '</span></div></div>'
          ).join('') + '</div></div>'
        : '';

      const previewBtn = (current.unitLayout && current.unitLayout.nodes.length > 0)
        ? '<button type="button" class="ctrl-btn ctrl-btn-primary" id="early-preview-units">Preview Proposed Units Graph (' + current.unitLayout.nodes.length + ') →</button>'
        : '';

      el.innerHTML =
        '<div class="stage4-head">'
        + '<div class="stage4-head-left">'
        + '<span class="stage4-title">Stage ' + stageNum + ': ' + esc(st.title) + '</span>'
        + '<span class="mini-badge ' + statusBadgeClass(st.status) + '">' + esc(st.status || 'pending') + '</span>'
        + '</div>'
        + '<div class="stage4-head-right">'
        + '<span class="stage4-meta-text">Active: ' + esc(fmtDuration(st.activeDurationMs || 0)) + ' · Estimate: ' + esc(fmtCost(st.costUsd || 0)) + ' · Calls: ' + (st.invocations || 0) + '</span>'
        + previewBtn
        + '</div></div>'
        + '<div class="panel-card"><div class="panel-card-head"><span>Stage ' + stageNum + ' Invocations</span></div>' + invsHtml + '</div>'
        + '<div class="panel-card"><div class="panel-card-head"><span>Stage Artifacts</span></div>' + artifactsHtml + '</div>'
        + substepsCard
        + gatesCard;
    }

    // ─── Stage 4 Dedicated Workspace ────────────────────────────────────────

    function shortGateName(name) {
      for (const rule of (CONFIG.stage4GateLabels || [])) {
        if (rule.suffix && name.endsWith(rule.suffix)) return rule.label;
        if (rule.includes && name.includes(rule.includes)) return rule.label;
      }
      return name;
    }

    function stage4StatusMeta(status, round) {
      const table = CONFIG.stage4StatusMeta || {};
      const base = table[status] || table.failed || { cls: 'stage4-status-active', label: 'Starting…', live: false };
      const label = base.appendRound && round > 0 ? base.label + ' (Round ' + round + ')' : base.label;
      return { cls: base.cls, label, live: base.live };
    }

    function waveOutcomeMeta(status) {
      const table = CONFIG.stage4WaveOutcomeMeta || {};
      return table[status] || table.completed || { cls: 'wave-pill-completed', dotCls: 'wave-dot-completed', sym: '●', label: String(status || 'Completed') };
    }

    function renderWaveFamilyChips(families, itemCount) {
      const list = Array.isArray(families) ? families : [];
      const shown = list.slice(0, 4);
      const overflow = list.length - shown.length;
      const chips = shown.map((f) => '<span class="stage4-family-chip" title="' + esc(f) + '">' + esc(String(f).replace(/^unit:/, '')) + '</span>').join('');
      const extra = overflow > 0 ? '<span class="stage4-family-chip">+' + overflow + '</span>' : '';
      const count = itemCount > 0 ? '<span class="stage4-item-count">' + itemCount + ' item' + (itemCount === 1 ? '' : 's') + '</span>' : '';
      return '<div class="stage4-family-chips">' + chips + extra + count + '</div>';
    }

    function renderWavePill(status) {
      const m = waveOutcomeMeta(status);
      const icon = status === 'running' ? '<span class="live-dot"></span>' : '<span>' + esc(m.sym) + '</span>';
      return '<span class="wave-pill ' + esc(m.cls) + '">' + icon + esc(m.label) + '</span>';
    }

    function renderWorkerDuration(worker) {
      if (worker.status === 'running' && worker.startedAt) {
        const startMs = Date.parse(worker.startedAt);
        const elapsed = Number.isFinite(startMs) ? Math.max(0, Date.now() - startMs) : 0;
        return '<span data-live-started-at="' + esc(worker.startedAt) + '">' + esc(fmtDuration(elapsed)) + '</span>';
      }
      const parts = [];
      if (worker.durationMs != null) parts.push(fmtDuration(worker.durationMs));
      if (worker.costUsd > 0) parts.push(fmtCost(worker.costUsd));
      return parts.length ? '<span>' + esc(parts.join(' · ')) + '</span>' : '';
    }

    function renderStage5WorkPackageRow(round) {
      const batches = Array.isArray(round.workPackageBatches) ? round.workPackageBatches : [];
      return batches.map((batch) => {
        const packages = batch.workPackages || [];
        const completed = packages.filter((pkg) => pkg.status === 'completed').length;
        const running = packages.filter((pkg) => pkg.status === 'running').length;
        const cards = packages.map((pkg) => {
          const statusLabel = pkg.status === 'completed' ? 'Completed' : pkg.status.charAt(0).toUpperCase() + pkg.status.slice(1);
          const badgeClass = pkg.status === 'completed' ? 'mini-ok' : pkg.status === 'running' ? 'mini-run' : pkg.status === 'failed' ? 'mini-fail' : 'mini-neutral';
          const duration = pkg.status === 'running' && pkg.startedAt
            ? '<span data-live-started-at="' + esc(pkg.startedAt) + '">' + esc(fmtDuration(Math.max(0, Date.now() - Date.parse(pkg.startedAt)))) + '</span>'
            : pkg.durationMs != null ? '<span>' + esc(fmtDuration(pkg.durationMs)) + '</span>' : '';
          const model = pkg.model ? '<span class="stage4-model-pill" title="' + esc(pkg.model) + '">' + esc(pkg.model) + '</span>' : '';
          const invocationStatus = pkg.resolverStatus ? '<span class="card-meta">Resolver ' + esc(pkg.resolverStatus) + '</span>' : '';
          const output = pkg.invocationId ? '<button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="' + esc(pkg.invocationId) + '">Inspect Output →</button>' : '';
          return '<article class="stage4-worker-card worker-' + esc(pkg.status) + ' stage5-work-package-card">'
            + '<div class="stage4-worker-top">'
            + '<span class="stage4-worker-label" title="' + esc(pkg.title) + '"><span class="stage4-worker-idx">WP' + (pkg.index + 1) + '</span>' + esc(pkg.title) + '</span>'
            + '<span class="mini-badge ' + badgeClass + '">' + (pkg.status === 'running' ? '<span class="live-dot"></span>' : '') + statusLabel + '</span>'
            + '</div>'
            + '<div class="card-meta">' + esc(pkg.workPackageId) + ' · ' + (pkg.index + 1) + '/' + pkg.total + (invocationStatus ? ' · ' + invocationStatus : '') + '</div>'
            + '<div class="stage4-worker-foot"><span>' + model + (model && duration ? ' ' : '') + duration + (pkg.costUsd ? ' · ' + esc(fmtCost(pkg.costUsd)) : '') + '</span>' + output + '</div>'
            + (pkg.error ? '<div class="stage5-work-package-error">' + esc(pkg.error) + '</div>' : '')
            + '</article>';
        }).join('');
        return '<tr class="stage5-work-packages-row"><td colspan="6">'
          + '<section class="stage5-work-package-panel">'
          + '<div class="stage4-fanout-head"><span class="stage4-fanout-title">Stage 5 Remediation Flow</span>'
          + '<div class="stage4-fanout-pills"><span class="pill pill-mono">' + completed + '/' + packages.length + ' completed</span><span class="pill pill-mono">' + running + ' running</span><span class="card-meta">Attempt #' + (batch.attempt || round.round) + '</span></div></div>'
          + '<div class="stage5-work-package-flow"><span class="stage5-flow-node">Audit findings</span><span class="stage5-flow-arrow">→</span><span class="stage5-flow-node">Parallel resolver work packages</span><span class="stage5-flow-arrow">→</span><span class="stage5-flow-node">Merge &amp; verify</span></div>'
          + '<div class="stage4-fanout-grid">' + cards + '</div>'
          + '</section></td></tr>';
      }).join('');
    }

    function normalizeActiveInvocationsAsWave(activeInvs) {
      return {
        clusterCount: activeInvs.length,
        runningCount: activeInvs.length,
        promotedCount: 0,
        skippedCount: 0,
        mergeStatus: 'pending',
        workers: activeInvs.map((inv, idx) => ({
          clusterId: 'worker-' + (idx + 1),
          clusterIndex: idx,
          label: inv.role + ' #' + inv.attempt,
          families: [],
          itemCount: 0,
          status: 'running',
          invocationId: inv.id,
          model: inv.model,
          startedAt: inv.startedAt,
        })),
      };
    }

    function renderStage4FanoutPanel(wave, roundNumber) {
      const runningText = wave.runningCount > 0
        ? wave.runningCount + ' worker' + (wave.runningCount === 1 ? '' : 's') + ' running'
        : 'All ' + wave.clusterCount + ' workers finished';
      const mergeText = wave.mergeStatus === 'merging'
        ? 'Merge: merging & verifying…'
        : wave.mergeStatus === 'completed'
          ? 'Merge: ' + wave.promotedCount + ' promoted · ' + wave.skippedCount + ' deferred'
          : wave.mergeStatus === 'failed'
            ? 'Merge: interrupted'
            : 'Merge: pending';
      const cardsHtml = (wave.workers || []).map((w) => {
        const durHtml = renderWorkerDuration(w);
        const modelHtml = w.model ? '<span class="stage4-model-pill" title="' + esc(w.model) + '">' + esc(w.model) + '</span>' : '';
        const outBtn = w.invocationId ? '<button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="' + esc(w.invocationId) + '">Inspect →</button>' : '';
        const chipsHtml = (Array.isArray(w.families) && w.families.length > 0) || (w.itemCount || 0) > 0
          ? renderWaveFamilyChips(w.families, w.itemCount || 0)
          : '';
        return '<div class="stage4-worker-card worker-' + esc(w.status) + '">'
          + '<div class="stage4-worker-top">'
          + '<span class="stage4-worker-label" title="' + esc(w.label) + '"><span class="stage4-worker-idx">W' + ((w.clusterIndex || 0) + 1) + '</span>' + esc(w.label) + '</span>'
          + renderWavePill(w.status)
          + '</div>'
          + chipsHtml
          + '<div class="stage4-worker-foot"><span>' + modelHtml + (modelHtml && durHtml ? ' ' : '') + durHtml + '</span>' + outBtn + '</div>'
          + '</div>';
      }).join('');
      return '<div class="stage4-fanout-panel" id="stage4-fanout-panel">'
        + '<div class="stage4-fanout-head">'
        + '<span class="stage4-fanout-title"><span class="live-dot"></span>Parallel Wave Fan-Out</span>'
        + '<div class="stage4-fanout-pills">'
        + '<span class="pill pill-mono">' + esc(runningText) + '</span>'
        + '<span class="pill pill-mono">' + esc(mergeText) + '</span>'
        + (roundNumber != null ? '<span class="card-meta">Round #' + roundNumber + ' · ' + wave.clusterCount + ' clusters</span>' : '')
        + '</div></div>'
        + '<div class="stage4-fanout-grid">' + cardsHtml + '</div></div>';
    }

    function renderStage4ActiveBanner(s4) {
      const activeInvs = Array.isArray(s4.activeInvocations) && s4.activeInvocations.length > 0
        ? s4.activeInvocations
        : (s4.activeInvocation ? [s4.activeInvocation] : []);
      const latestRound = Array.isArray(s4.rounds) && s4.rounds.length > 0 ? s4.rounds[s4.rounds.length - 1] : null;
      const latestWave = latestRound && latestRound.wave;
      const isActiveWave = Boolean(
        latestWave && (latestWave.runningCount > 0 || latestWave.mergeStatus === 'merging' || (latestWave.mergeStatus === 'pending' && activeInvs.length > 0))
      );

      if (isActiveWave && latestWave) {
        return renderStage4FanoutPanel(latestWave, latestRound ? latestRound.round : null);
      }

      if (activeInvs.length > 1) {
        return renderStage4FanoutPanel(normalizeActiveInvocationsAsWave(activeInvs), null);
      }

      if (activeInvs.length === 1) {
        const inv = activeInvs[0];
        const startMs = inv.startedAt ? Date.parse(inv.startedAt) : NaN;
        const durHtml = inv.startedAt
          ? '<span class="card-meta" data-live-started-at="' + esc(inv.startedAt) + '">' + esc(fmtDuration(Number.isFinite(startMs) ? Math.max(0, Date.now() - startMs) : 0)) + '</span>'
          : '';
        const outBtn = inv.id ? '<button type="button" class="ctrl-btn ctrl-btn-sm ctrl-btn-primary" data-open-output="' + esc(inv.id) + '">Inspect Output →</button>' : '';
        return '<div class="stage4-active-bar" id="stage4-active-bar">'
          + '<div class="stage4-active-bar-left"><span class="live-dot"></span><strong>Active ' + esc(inv.role) + ' #' + inv.attempt + '</strong>'
          + (inv.model ? '<span class="stage4-model-pill">' + esc(inv.model) + '</span>' : '')
          + durHtml + '</div>'
          + '<div class="stage4-active-bar-right">' + outBtn + '</div></div>';
      }
      return '';
    }

    function renderStage4WaveDetailsRow(r, wave, isActiveWave) {
      const lanesHtml = (wave.workers || []).map((w) => {
        const durHtml = renderWorkerDuration(w);
        const outBtn = w.invocationId ? '<button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="' + esc(w.invocationId) + '">Output →</button>' : '';
        const noteText = w.error || w.summary;
        const noteHtml = noteText
          ? '<div class="stage4-wave-lane-note' + (w.error ? ' is-error' : '') + '" title="' + esc(noteText) + '">' + esc(trunc(noteText, 160)) + '</div>'
          : '';
        return '<div class="stage4-wave-lane">'
          + '<div class="stage4-wave-lane-main">'
          + '<span class="stage4-worker-idx">W' + ((w.clusterIndex || 0) + 1) + '</span>'
          + '<strong title="' + esc(w.label) + '">' + esc(w.label) + '</strong>'
          + renderWaveFamilyChips(w.families, w.itemCount || 0)
          + '</div>'
          + '<div class="stage4-wave-lane-right">'
          + (durHtml ? '<span class="card-meta">' + durHtml + '</span>' : '')
          + renderWavePill(w.status) + outBtn
          + '</div>' + noteHtml + '</div>';
      }).join('');

      const noEditCount = (wave.workers || []).filter((w) => w.status === 'no-edits').length;
      const failedCount = (wave.workers || []).filter((w) => w.status === 'failed').length;
      const extra = [];
      if (noEditCount > 0) extra.push(noEditCount + ' no edits');
      if (failedCount > 0) extra.push(failedCount + ' failed');
      let mergeText = '';
      if (wave.mergeStatus === 'merging') {
        mergeText = '<span class="live-dot"></span> Merging &amp; verifying…';
      } else if (wave.mergeStatus === 'pending') {
        mergeText = 'Pending 3-way merge (' + wave.runningCount + ' worker' + (wave.runningCount === 1 ? '' : 's') + ' running)';
      } else if (wave.mergeStatus === 'failed') {
        mergeText = '3-way merge did not complete' + (extra.length ? ' · ' + extra.join(' · ') : '');
      } else {
        mergeText = '3-way merge: ' + wave.promotedCount + ' promoted · ' + wave.skippedCount + ' deferred' + (extra.length ? ' · ' + extra.join(' · ') : '');
      }

      return '<tr class="stage4-wave-detail-row"><td colspan="6">'
        + '<details class="stage4-wave-details collapsible-section" data-details-key="s4-wave:r' + r.round + '"' + (isActiveWave ? ' open' : '') + '>'
        + '<summary>Fan-Out / Fan-In · ' + wave.clusterCount + ' cluster lanes → 3-way merge</summary>'
        + '<div class="stage4-wave-lanes">' + lanesHtml + '</div>'
        + '<div class="stage4-wave-merge-bar' + (wave.mergeStatus === 'merging' ? ' merge-active' : '') + '">'
        + '<span>↳ ' + mergeText + '</span>'
        + '<span class="card-meta">' + wave.promotedCount + '/' + wave.clusterCount + ' promoted</span>'
        + '</div></details></td></tr>';
    }

    function formatStage4StepperRoundLabel(s4) {
      const currentRound = s4.currentRound || 0;
      if (currentRound <= 0) return 'init';

      const maxRounds = s4.maxRounds;
      const sessionRound = s4.currentSessionRound;

      const sessionKeys = new Set();
      for (const r of (s4.rounds || [])) {
        if (r.scopeId && r.scopeId !== 'verified' && r.scopeId !== 'oracle') continue;
        if (r.sessionId) sessionKeys.add(r.sessionId);
        else if (r.sessionIndex != null) sessionKeys.add(r.sessionIndex);
      }
      const hasMultipleSessions = sessionKeys.size > 1;

      if (maxRounds == null) {
        if (sessionRound != null && currentRound > sessionRound) {
          return 'R' + currentRound + ' · S' + sessionRound;
        }
        return 'R' + currentRound;
      }

      if (sessionRound != null && currentRound > sessionRound) {
        return 'R' + currentRound + ' · S' + sessionRound + '/' + maxRounds;
      }

      if (hasMultipleSessions || currentRound > maxRounds) {
        return sessionRound != null && sessionRound <= maxRounds
          ? 'R' + currentRound + ' · S' + sessionRound + '/' + maxRounds
          : 'R' + currentRound;
      }

      return 'R' + currentRound + '/' + maxRounds;
    }

    function formatStage4RoundPillLabel(s4) {
      const currentRound = s4.currentRound || 0;
      const maxRounds = s4.maxRounds;
      const sessionRound = s4.currentSessionRound;

      const sessionKeys = new Set();
      for (const r of (s4.rounds || [])) {
        if (r.scopeId && r.scopeId !== 'verified' && r.scopeId !== 'oracle') continue;
        if (r.sessionId) sessionKeys.add(r.sessionId);
        else if (r.sessionIndex != null) sessionKeys.add(r.sessionIndex);
      }
      const hasMultipleSessions = sessionKeys.size > 1;

      if (maxRounds == null) {
        if (currentRound <= 0) return 'Starting…';
        if (sessionRound != null && currentRound > sessionRound) {
          return 'Round ' + currentRound + ' · session ' + sessionRound;
        }
        return 'Round ' + currentRound;
      }

      if (sessionRound != null && currentRound > sessionRound) {
        return 'Round ' + currentRound + ' · session ' + sessionRound + '/' + maxRounds;
      }

      if (hasMultipleSessions || currentRound > maxRounds) {
        return sessionRound != null && sessionRound <= maxRounds
          ? 'Round ' + currentRound + ' · session ' + sessionRound + '/' + maxRounds
          : 'Round ' + currentRound + ' (budget ' + maxRounds + '/session)';
      }

      return 'Round ' + currentRound + ' / ' + maxRounds;
    }

    function renderStage4Workspace() {
      const panel = $('stage4-panel');
      if (!panel) return;
      const prevScrollTop = panel.scrollTop;
      const s = current.snapshot;
      const runStatus = resolveClientRunStatus(s);
      const convStage = focusedStage === 5 ? 5 : 4;
      const convTitle = convStage === 5
        ? 'Stage 5: Cross-Unit Parity Audit &amp; Finalization'
        : 'Stage 4: Functional &amp; Oracle Convergence';
      const convShort = 'Stage ' + convStage;
      const rawView = convStage === 5 ? s.stage5 : s.stage4;
      const s4 = rawView || {
        status: runStatus === 'completed' ? 'passed' : runStatus === 'failed' ? 'failed' : 'verifying',
        currentRound: 0,
        totalCostUsd: 0,
        totalDurationMs: 0,
        elapsedMs: 0,
        latestGates: [],
        rounds: [],
        activeInvocations: [],
        openObligations: { total: 0, byUnit: [], byKind: {}, items: [] },
        substeps: [],
        finalizationInvocations: [],
      };
      const stMeta = stage4StatusMeta(s4.status, s4.currentRound);
      const roundLabel = formatStage4RoundPillLabel(s4);
      const activeElapsed = computeLiveStage4Elapsed(s4, runStatus);
      const calTip = s4.calendarElapsedMs != null ? 'Calendar span: ' + fmtDuration(s4.calendarElapsedMs) : '';

      // Sub-stepper
      const substepsHtml = Array.isArray(s4.substeps) && s4.substeps.length > 0
        ? '<div class="stage4-stepper">' + s4.substeps.map((sub, idx) => {
            const ic = sub.status === 'done' ? '✓' : sub.status === 'active' ? '●' : sub.status === 'failed' ? '✕' : '○';
            const dur = sub.durationMs > 0 ? '<span class="substep-dur">' + esc(fmtCompact(sub.durationMs)) + '</span>' : '';
            const sep = idx < s4.substeps.length - 1 ? '<span class="stage-arrow">→</span>' : '';
            return '<span class="substep-pill substep-' + esc(sub.status) + '"><span>' + ic + '</span><strong>' + esc(sub.label) + '</strong>' + dur + '</span>' + sep;
          }).join('') + '</div>'
        : '';

      const activeBannerHtml = renderStage4ActiveBanner(s4);

      // Gates grid
      const gatesHtml = s4.latestGates.length > 0
        ? s4.latestGates.map((g) => {
            const badge = g.passed ? '<span class="mini-badge mini-ok">✓ PASS</span>' : '<span class="mini-badge mini-fail">✕ FAIL</span>';
            const findingsHtml = !g.passed && g.findings.length > 0
              ? '<details class="stage4-gate-findings collapsible-section" data-details-key="s4-gate:' + esc(g.gateName) + '" open><summary>Failure details (' + g.findingCount + ')</summary><div class="stage4-findings-list">'
                + g.findings.map((f) => {
                    const loc = f.filePath ? ' <code>' + esc(f.filePath) + (f.line != null ? ':' + f.line : '') + '</code>' : '';
                    return '<div class="finding-row sev-' + esc(f.severity) + '"><strong>[' + esc(f.severity) + '/' + esc(f.category) + ']</strong>' + loc + ' ' + esc(f.message) + '</div>';
                  }).join('')
                + (g.findingCount > g.findings.length ? '<div class="card-meta">+' + (g.findingCount - g.findings.length) + ' more finding(s)</div>' : '')
                + '</div></details>'
              : '';
            return '<div class="stage4-gate-card ' + (g.passed ? 'stage4-gate-pass' : 'stage4-gate-fail') + '">'
              + '<div class="stage4-gate-top"><span class="stage4-gate-name" title="' + esc(g.gateName) + '">' + esc(g.gateName) + '</span>' + badge + '</div>'
              + '<div class="stage4-gate-meta"><span>' + g.findingCount + ' finding' + (g.findingCount === 1 ? '' : 's') + '</span><span>tree ' + esc((g.treeOid || '').slice(0, 8)) + '</span></div>'
              + findingsHtml + '</div>';
          }).join('')
        : '<div class="muted">Cold-cache workspace verification in progress — gate results will appear once the first pass completes.</div>';

      // Session-grouped convergence timeline (newest first)
      const newestRounds = [...s4.rounds].reverse();
      let lastSes = null;
      const roundsRows = newestRounds.map((r, rIdx) => {
        let divider = '';
        if (r.sessionIndex != null && r.sessionIndex !== lastSes) {
          divider = '<tr class="session-divider-row"><td colspan="6">— Session #' + r.sessionIndex + (r.sessionIndex > 1 ? ' (Resumed)' : '') + ' —</td></tr>';
          lastSes = r.sessionIndex;
        }
        const scopeTag = r.scopeId && r.scopeId !== 'verified' && r.scopeId !== 'oracle' ? ' <span class="stage4-scope-tag">' + esc(r.scopeId) + '</span>' : '';
        const gateBadges = r.gates.map((g) => '<span class="stage4-mini-gate ' + (g.passed ? 'pass' : 'fail') + '" title="' + esc(g.gateName) + '">' + esc(shortGateName(g.gateName)) + ' ' + (g.passed ? '✓' : '✕') + '</span>').join('');
        let deltaHtml = '';
        if (r.findingsDelta != null) {
          if (r.findingsDelta < 0) deltaHtml = '<span class="delta-good">' + r.findingsDelta + '</span>';
          else if (r.findingsDelta > 0) deltaHtml = '<span class="delta-bad">+' + r.findingsDelta + '</span>';
          else deltaHtml = '<span class="delta-flat">±0</span>';
        }
        const verifyMeta = r.verifyDurationMs > 0 ? '<div class="card-meta">' + esc(fmtCompact(r.verifyDurationMs)) + '</div>' : '';
        let resolverHtml = '<span class="muted">—</span>';
        let notesHtml = r.passed ? '<span class="muted">All gates passed</span>' : '<span class="muted">—</span>';
        let waveDetailRowHtml = '';

        if (r.wave) {
          const w = r.wave;
          const isActiveWave = rIdx === 0 && (w.runningCount > 0 || w.mergeStatus === 'merging' || w.mergeStatus === 'pending');
          const statusSummary = w.runningCount > 0
            ? w.runningCount + ' running'
            : w.mergeStatus === 'merging'
              ? 'merging…'
              : w.mergeStatus === 'failed'
                ? 'interrupted'
                : w.promotedCount + '/' + w.clusterCount + ' merged';
          const dotsHtml = (w.workers || []).map((worker) => {
            const m = waveOutcomeMeta(worker.status);
            return '<span class="wave-dot ' + esc(m.dotCls) + '" title="' + esc(worker.label + ': ' + m.label) + '">' + esc(m.sym) + '</span>';
          }).join('');
          resolverHtml = '<span class="wave-badge">Wave · ' + w.clusterCount + ' clusters · ' + esc(statusSummary) + '</span><span class="wave-dot-strip">' + dotsHtml + '</span>';
          notesHtml = w.mergeStatus === 'merging'
            ? '<span>Serialized 3-way merge &amp; verification…</span>'
            : w.runningCount > 0
              ? '<span>Parallel fan-out active (' + w.runningCount + '/' + w.clusterCount + ' workers running)</span>'
              : w.mergeStatus === 'failed'
                ? '<span class="muted">Wave interrupted before 3-way merge completed</span>'
                : '<span class="muted">3-way merge: ' + w.promotedCount + ' promoted · ' + w.skippedCount + ' deferred</span>';
          waveDetailRowHtml = renderStage4WaveDetailsRow(r, w, isActiveWave);
        } else if (r.resolver) {
          const rv = r.resolver;
          const attemptsText = r.resolverAttempts > 1 ? ' · ' + r.resolverAttempts + ' attempts' : '';
          const outBtn = rv.id ? '<button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="' + esc(rv.id) + '">Inspect Output →</button>' : '';
          if (rv.status === 'running') {
            const startMs = rv.startedAt ? Date.parse(rv.startedAt) : NaN;
            const liveDur = rv.startedAt && Number.isFinite(startMs)
              ? ' · <span data-live-started-at="' + esc(rv.startedAt) + '">' + esc(fmtDuration(Math.max(0, Date.now() - startMs))) + '</span>'
              : '';
            resolverHtml = '<span class="mini-badge mini-run">● running…</span><span class="card-meta">#' + rv.attempt + (rv.model ? ' · ' + esc(rv.model) : '') + esc(attemptsText) + liveDur + '</span>' + outBtn;
            notesHtml = '<span>In-flight ' + esc(rv.role) + ' (attempt #' + rv.attempt + (rv.model ? ' · ' + esc(rv.model) : '') + ')</span>';
          } else if (rv.status === 'unsettled') {
            resolverHtml = '<span class="mini-badge mini-neutral">Unsettled</span>' + outBtn;
            notesHtml = '<span class="muted">No final invocation receipt</span>';
          } else {
            const bCls = rv.status === 'ok' ? 'mini-ok' : 'mini-fail';
            const sym = rv.status === 'ok' ? '✓' : '✕';
            const mp = [];
            if (r.resolverAttempts > 1) mp.push(r.resolverAttempts + ' attempts');
            if (rv.durationMs != null) mp.push(fmtDuration(rv.durationMs));
            if (rv.costUsd > 0) mp.push(fmtCost(rv.costUsd));
            resolverHtml = '<span class="mini-badge ' + bCls + '">' + sym + ' ' + esc(rv.status) + '</span>' + (mp.length ? '<span class="card-meta">' + esc(mp.join(' · ')) + '</span>' : '') + outBtn;
            if (rv.error) notesHtml = '<span class="stage4-note-text">' + esc(trunc(rv.error, 140)) + '</span>';
            else if (rv.status === 'ok') notesHtml = '<span class="muted">Workspace edits promoted for next round</span>';
          }
        }
        return divider + '<tr>'
          + '<td class="stage4-col-round"><strong>#' + r.round + '</strong>' + scopeTag + verifyMeta + '</td>'
          + '<td class="stage4-col-tree"><code>' + esc((r.treeOid || '').slice(0, 8)) + '</code></td>'
          + '<td class="stage4-col-gates"><div class="stage4-mini-gates">' + gateBadges + '</div></td>'
          + '<td class="stage4-col-findings num">' + r.findingCount + deltaHtml + '</td>'
          + '<td class="stage4-col-resolver"><div class="stage4-resolver-cell">' + resolverHtml + '</div></td>'
          + '<td class="stage4-col-notes">' + notesHtml + '</td>'
          + '</tr>' + waveDetailRowHtml + (convStage === 5 ? renderStage5WorkPackageRow(r) : '');
      }).join('');

      // Finalization & Audit Invocations (newest first)
      const finInvs = Array.isArray(s4.finalizationInvocations) ? [...s4.finalizationInvocations].reverse() : [];
      const finHtml = finInvs.length > 0
        ? '<div class="stage4-section"><div class="stage4-section-head"><span>Finalization &amp; Audit Invocations (' + finInvs.length + ')</span></div>'
          + '<div class="data-table-wrap"><table class="data-table"><thead><tr><th>Role</th><th>Model</th><th>Status</th><th>Duration</th><th>Estimated cost</th><th></th></tr></thead><tbody>'
          + finInvs.map((inv) =>
              '<tr><td><strong>' + esc(inv.role) + '</strong> #' + inv.attempt
              + (inv.contextLabel ? '<div class="card-meta">' + esc(inv.contextLabel) + '</div>' : '') + '</td>'
              + '<td class="mono">' + esc(inv.model || '—') + '</td>'
              + '<td><span class="mini-badge ' + statusBadgeClass(inv.status) + '">' + esc(inv.status) + '</span></td>'
              + '<td class="mono">' + esc(inv.durationMs != null ? fmtDuration(inv.durationMs) : '—') + '</td>'
              + '<td class="mono">' + esc(inv.costUsd != null ? fmtCost(inv.costUsd) : '—') + '</td>'
              + '<td>' + (inv.id ? '<button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="' + esc(inv.id) + '">Inspect Output →</button>' : '') + '</td></tr>'
            ).join('')
          + '</tbody></table></div></div>'
        : '';

      // Filterable Open Obligations
      const ob = s4.openObligations || { total: 0, byUnit: [], byKind: {}, items: [] };
      const kindEntries = Object.entries(ob.byKind || {}).sort((a, b) => b[1] - a[1]);
      const kindPills = kindEntries.length > 0
        ? '<div class="stage4-ob-chips"><button type="button" class="stage4-ob-chip' + (stage4ObKindFilter === 'all' ? ' active' : '') + '" data-s4-ob-kind="all">All kinds <span class="stage4-ob-count">' + ob.total + '</span></button>'
          + kindEntries.map(([k, v]) => '<button type="button" class="stage4-ob-chip' + (stage4ObKindFilter === k ? ' active' : '') + '" data-s4-ob-kind="' + esc(k) + '">' + esc(k) + ' <span class="stage4-ob-count">' + v + '</span></button>').join('')
          + '</div>'
        : '';
      const unitChips = ob.byUnit.length > 0
        ? '<button type="button" class="stage4-ob-chip' + (stage4ObUnitFilter === 'all' ? ' active' : '') + '" data-s4-ob-unit="all">All units</button>'
          + ob.byUnit.map((b) => '<button type="button" class="stage4-ob-chip' + (stage4ObUnitFilter === b.unitId ? ' active' : '') + '" data-s4-ob-unit="' + esc(b.unitId) + '"><strong>' + esc(b.unitId) + '</strong><span class="stage4-ob-count">' + b.count + '</span></button>').join('')
        : '<span class="mini-badge mini-ok">✓ All obligations closed</span>';

      const obItems = Array.isArray(ob.items) ? ob.items.filter((it) => {
        if (stage4ObUnitFilter !== 'all' && it.unitId !== stage4ObUnitFilter) return false;
        if (stage4ObKindFilter !== 'all' && it.kind !== stage4ObKindFilter) return false;
        return true;
      }) : [];
      const obItemsHtml = obItems.length > 0
        ? '<details class="collapsible-section" data-details-key="s4-open-obligations"' + (stage4ObUnitFilter !== 'all' || stage4ObKindFilter !== 'all' ? ' open' : '') + '><summary>Individual Open Obligations (' + obItems.length + ')</summary><div class="collapsible-body">'
          + '<div class="data-table-wrap"><table class="data-table"><thead><tr><th>ID</th><th>Kind</th><th>Unit</th><th>Subject</th></tr></thead><tbody>'
          + obItems.slice(0, 120).map((it) =>
              '<tr><td class="mono">' + esc(it.id) + '</td><td><span class="mini-badge mini-warn">' + esc(it.kind) + '</span></td>'
              + '<td><button type="button" class="dep-chip" data-inspect-kind="unit" data-inspect-id="' + esc(it.unitId) + '">' + esc(it.unitId) + '</button></td>'
              + '<td>' + esc(it.subject) + '</td></tr>'
            ).join('')
          + '</tbody></table></div></div></details>'
        : '';

      panel.innerHTML =
        '<div class="stage4-head">'
        + '<div class="stage4-head-left">'
        + '<span class="stage4-title">' + convTitle + '</span>'
        + '<span class="pill ' + stMeta.cls + '" id="stage4-status-pill">' + (stMeta.live ? '<span class="live-dot"></span>' : '') + esc(stMeta.label) + '</span>'
        + '<span class="pill pill-mono" id="stage4-round-pill">' + esc(roundLabel) + '</span>'
        + '</div>'
        + '<div class="stage4-head-right">'
        + '<span class="stage4-meta-text" title="' + esc(calTip) + '">' + convShort + ' estimate: ' + esc(fmtCost(s4.totalCostUsd)) + ' · Elapsed: <span id="stage4-elapsed">' + esc(fmtDuration(activeElapsed)) + '</span></span>'
        + '<button type="button" class="ctrl-btn" id="s4-view-stage3-btn">View Stage 3 Graph →</button>'
        + '</div></div>'
        + substepsHtml
        + '<div class="stage4-body" id="stage4-body">'
        + activeBannerHtml
        + '<div class="stage4-section"><div class="stage4-section-head"><span>Latest Verification Gates</span></div><div class="stage4-gates-grid">' + gatesHtml + '</div></div>'
        + (newestRounds.length > 0
          ? '<div class="stage4-section"><div class="stage4-section-head"><span>Convergence Timeline (' + newestRounds.length + ' round' + (newestRounds.length === 1 ? '' : 's') + ', newest first)</span></div>'
            + '<div class="stage4-table-wrap"><table class="stage4-rounds-table"><thead><tr><th>Round</th><th>Tree</th><th>Gates</th><th>Findings</th><th>Resolver</th><th>Notes</th></tr></thead><tbody>' + roundsRows + '</tbody></table></div></div>'
          : '')
        + finHtml
        + '<div class="stage4-section"><div class="stage4-section-head"><span>Open Obligations (' + ob.total + ')</span></div>'
        + kindPills
        + '<div class="stage4-ob-chips">' + unitChips + '</div>'
        + obItemsHtml
        + '</div></div>';
      restoreDetailsState(panel);
      panel.scrollTop = prevScrollTop;
    }

    // ─── Unified Breadcrumb Inspector ───────────────────────────────────────

    function statusBadgeClass(st) {
      if (st === 'ok' || st === 'done' || st === 'certified' || st === 'integrated' || st === 'completed' || st === 'passed') return 'mini-ok';
      if (st === 'failed' || st === 'blocked' || st === 'crashed') return 'mini-fail';
      if (st === 'running' || st === 'active' || st === 'in-progress') return 'mini-run';
      if (st === 'provisional' || st === 'stopped' || st === 'warn') return 'mini-warn';
      return 'mini-neutral';
    }

    function buildBreadcrumbs(kind, id, detail) {
      const crumbs = [];
      if (kind === 'stage') {
        crumbs.push({ kind: 'stage', id: String(id), label: 'Stage ' + id });
      } else if (kind === 'unit') {
        crumbs.push({ kind: 'stage', id: '3', label: 'Stage 3' });
        crumbs.push({ kind: 'unit', id, label: id });
      } else if (kind === 'task') {
        const taskNode = (current.taskLayout.nodes || []).find((n) => n.id === id);
        const uid = (taskNode && taskNode.unitId) || (detail && detail.summary && detail.summary.unitId);
        crumbs.push({ kind: 'stage', id: '3', label: 'Stage 3' });
        if (uid) crumbs.push({ kind: 'unit', id: uid, label: uid });
        crumbs.push({ kind: 'task', id, label: id });
      } else if (kind === 'invocation') {
        const inv = detail && detail.invocations && detail.invocations[0];
        if (inv) {
          const stNum = String(inv.stage || '3').replace(/^stage/, '');
          crumbs.push({ kind: 'stage', id: stNum, label: 'Stage ' + stNum });
          if (inv.unitId) crumbs.push({ kind: 'unit', id: inv.unitId, label: inv.unitId });
          if (inv.taskId) crumbs.push({ kind: 'task', id: inv.taskId, label: inv.taskId });
          crumbs.push({ kind: 'invocation', id, label: inv.role + ' #' + inv.attempt });
        } else {
          crumbs.push({ kind: 'invocation', id, label: trunc(id, 18) });
        }
      } else if (kind === 'session') {
        crumbs.push({ kind: 'session', id, label: 'Session ' + trunc(id, 14) });
      } else if (kind === 'safe-point') {
        crumbs.push({ kind: 'safe-point', id, label: 'Safe Point: ' + id });
      }
      return crumbs;
    }

    function buildOfflineEntityDetail(kind, id) {
      const s = current.snapshot;
      if (kind === 'unit') {
        const node = (current.unitLayout.nodes || []).find((n) => n.unitId === id);
        const tasks = (s.tasks || []).filter((t) => t.unitId === id).map((t) => ({ taskId: t.taskId, name: t.name, status: t.status, wipCompleted: t.wipCompleted }));
        return {
          kind: 'unit', id, title: node ? node.name : id, subtitle: node ? node.targetPath : '', status: node ? node.state : 'pending',
          summary: node ? { activeWallMs: node.activeWallMs, computeMs: node.computeMs, gateMs: node.gateMs, costUsd: node.costUsd, invocations: node.invocations } : {},
          tasks, invocations: [], attempts: [], gates: [], spans: [], trace: [], logs: [], outputFormatted: '', outputRaw: '', outputTruncated: false,
        };
      }
      if (kind === 'task') {
        const node = (current.taskLayout.nodes || []).find((n) => n.id === id);
        return {
          kind: 'task', id, title: node ? (node.displayName || node.name) : id, subtitle: node ? node.unitId : '', status: node ? node.state : 'pending',
          summary: node ? { unitId: node.unitId, durationMs: node.durationMs, computeMs: node.computeMs, costUsd: node.costUsd, attempts: node.attempts, waitReason: node.waitReason, lastError: node.lastError } : {},
          invocations: [], attempts: [], gates: [], spans: [], trace: [], logs: [], outputFormatted: '', outputRaw: '', outputTruncated: false,
        };
      }
      if (kind === 'stage') {
        const st = (s.stages || []).find((x) => String(x.stage) === String(id));
        return {
          kind: 'stage', id: String(id), title: st ? ('Stage ' + st.stage + ': ' + st.title) : 'Stage ' + id, status: st ? st.status : 'pending',
          summary: st ? { activeDurationMs: st.activeDurationMs, computeMs: st.computeMs, gateMs: st.gateMs, costUsd: st.costUsd, invocations: st.invocations } : {},
          invocations: [], attempts: [], gates: [], spans: [], trace: [], logs: [], outputFormatted: '', outputRaw: '', outputTruncated: false,
        };
      }
      if (kind === 'session') {
        const ses = (s.sessions || []).find((x) => x.sessionId === id);
        return {
          kind: 'session', id, title: ses ? ('Session #' + ses.index) : id, status: ses ? ses.exitStatus : 'unknown',
          summary: ses || {}, invocations: [], attempts: [], gates: [], spans: [], trace: [], logs: [], outputFormatted: '', outputRaw: '', outputTruncated: false,
        };
      }
      const sp = (s.safePoints || []).find((x) => x.name === id);
      return {
        kind, id, title: sp ? ('Safe Point: ' + sp.name) : id, status: sp ? sp.kind : '',
        summary: sp || {}, invocations: [], attempts: [], gates: [], spans: [], trace: [], logs: [], outputFormatted: '', outputRaw: '', outputTruncated: false,
      };
    }

    async function inspectEntity(kind, id, opts) {
      const o = opts || {};
      const silent = Boolean(o.silent);
      if (silent && (!selectedEntity || selectedEntity.kind !== kind || selectedEntity.id !== id)) {
        return;
      }
      const reqId = ++inspectReqSeq;
      if (!silent) {
        if (o.tab) inspectorTab = o.tab;
        if (o.invocationId !== undefined) selectedInvocationId = o.invocationId;
        else if (kind === 'invocation') selectedInvocationId = id;
        else selectedInvocationId = null;

        inspectorLedgerError = '';
        lastInspectedDetailJson = '';
        selectedEntity = { kind, id, title: id, crumbs: buildBreadcrumbs(kind, id, null) };
        if (primaryView === 'graph' && focusedStage === 3) {
          applyGraphFilteringAndHighlight(getActiveGraphLayout());
        }
        renderInspector();
      } else if (o.invocationId !== undefined) {
        selectedInvocationId = o.invocationId;
      }

      if (!isOnline()) {
        const offlineDetail = buildOfflineEntityDetail(kind, id);
        const offlineJson = JSON.stringify(offlineDetail);
        if (silent && offlineJson === lastInspectedDetailJson) return;
        lastInspectedDetailJson = offlineJson;
        inspectedDetail = offlineDetail;
        if (selectedEntity) selectedEntity.crumbs = buildBreadcrumbs(kind, id, inspectedDetail);
        renderInspector();
        return;
      }

      const qs = new URLSearchParams();
      qs.set('includePriorGenerations', includePriorGenerations ? 'true' : 'false');
      if (selectedInvocationId && kind !== 'invocation') qs.set('invocation', selectedInvocationId);
      try {
        const res = await fetch('/api/inspect/' + encodeURIComponent(kind) + '/' + encodeURIComponent(id) + '?' + qs.toString());
        if (reqId !== inspectReqSeq) return;
        if (silent && (!selectedEntity || selectedEntity.kind !== kind || selectedEntity.id !== id)) return;
        if (res.ok) {
          const nextJson = await res.text();
          if (reqId !== inspectReqSeq) return;
          const recoveringLedger = Boolean(inspectorLedgerError);
          if (silent && !recoveringLedger && nextJson === lastInspectedDetailJson) return;
          const nextDetail = JSON.parse(nextJson);
          inspectorLedgerError = '';
          const prevInvId = selectedInvocationId || (inspectedDetail && inspectedDetail.selectedInvocationId) || null;
          const prevInvocations = inspectedDetail && inspectedDetail.invocations;
          lastInspectedDetailJson = nextJson;
          inspectedDetail = nextDetail;
          if (inspectedDetail.selectedInvocationId) selectedInvocationId = inspectedDetail.selectedInvocationId;
          const nextInvId = selectedInvocationId || inspectedDetail.selectedInvocationId || null;
          if (selectedEntity) {
            selectedEntity.title = inspectedDetail.title || id;
            selectedEntity.crumbs = buildBreadcrumbs(kind, id, inspectedDetail);
          }

          if (silent && !recoveringLedger && inspectorTab === 'output') {
            const pre = $('insp-output-pre');
            if (pre && prevInvId === nextInvId && JSON.stringify(prevInvocations) === JSON.stringify(nextDetail.invocations)) {
              const searchInput = $('insp-out-search');
              const curFilter = searchInput ? searchInput.value : outputSearch;
              pre.textContent = computeDisplayedOutput(inspectedDetail, curFilter);
              if (outputFollowTail) pre.scrollTop = pre.scrollHeight;
              return;
            }
          }
          renderInspector();
        } else {
          const error = await ledgerRequestError(res);
          if (error && reqId === inspectReqSeq) {
            inspectorLedgerError = error;
            renderInspector();
          }
        }
      } catch {
        // Keep current detail on transient error
      }
    }

    function renderInspector() {
      const head = $('inspector-head');
      const body = $('inspector-body');
      const tabsEl = $('inspector-tabs');
      if (!head || !body || !tabsEl) return;
      const inspEl = $('inspector');
      const expandLabel = inspEl && inspEl.classList.contains('expanded') ? 'Collapse' : 'Expand';

      if (!selectedEntity) {
        tabsEl.classList.add('hidden');
        head.innerHTML =
          '<div class="inspector-head-row"><span class="inspector-title">Inspector</span>'
          + '<button type="button" class="ctrl-btn ctrl-btn-sm" id="insp-expand-btn">' + expandLabel + '</button></div>'
          + '<div class="card-meta">Click any stage, unit, task, invocation, or session to inspect.</div>';
        const agents = current.snapshot.activeAgents || [];
        body.innerHTML =
          '<div class="panel-card"><div class="panel-card-head"><span>Active Now (' + agents.length + ')</span></div>'
          + (agents.length > 0
            ? agents.map(renderActiveAgentCard).join('')
            : '<div class="muted">No live agent invocations running right now.</div>')
          + '</div>'
          + '<div class="panel-card"><div class="panel-card-head"><span>Keyboard Shortcuts</span></div>'
          + '<div class="card-meta"><kbd>/</kbd> Search · <kbd>f</kbd> Focus active · <kbd>1</kbd>/<kbd>2</kbd>/<kbd>3</kbd> Graph/Timeline/History · <kbd>Esc</kbd> Back / Clear</div></div>';
        return;
      }

      tabsEl.classList.remove('hidden');
      tabsEl.querySelectorAll('.insp-tab[data-insp-tab]').forEach((b) => {
        b.classList.toggle('active', b.dataset.inspTab === inspectorTab);
      });

      const d = inspectedDetail;
      const crumbsHtml = (selectedEntity.crumbs || []).map((c, idx, arr) =>
        (idx < arr.length - 1
          ? '<button type="button" class="crumb-link" data-inspect-kind="' + esc(c.kind) + '" data-inspect-id="' + esc(c.id) + '">' + esc(c.label) + '</button><span class="crumb-sep">›</span>'
          : '<span class="crumb-current">' + esc(c.label) + '</span>')
      ).join('');

      head.innerHTML =
        '<div class="crumb-trail">' + crumbsHtml + '</div>'
        + '<div class="inspector-head-row">'
        + '<span class="inspector-title" title="' + esc((d && d.title) || selectedEntity.id) + '">' + esc((d && d.title) || selectedEntity.id) + '</span>'
        + '<div class="toolbar-group">'
        + (d && d.status ? '<span class="mini-badge ' + statusBadgeClass(d.status) + '">' + esc(d.status) + '</span>' : '')
        + '<button type="button" class="ctrl-btn ctrl-btn-sm" id="insp-expand-btn">' + expandLabel + '</button>'
        + '<button type="button" class="ctrl-btn ctrl-btn-sm" id="insp-close-btn">✕</button>'
        + '</div></div>';

      if (inspectorLedgerError) {
        body.innerHTML = renderLedgerDetailError(inspectorLedgerError);
        return;
      }
      if (!d || d.id !== selectedEntity.id || d.kind !== selectedEntity.kind) {
        body.innerHTML = '<div class="muted">Loading telemetry…</div>';
        return;
      }

      if (inspectorTab === 'overview') {
        body.innerHTML = renderInspectorOverview(d);
        restoreDetailsState(body);
      } else if (inspectorTab === 'trace') {
        body.innerHTML = renderInspectorTrace(d);
        restoreDetailsState(body);
      } else if (inspectorTab === 'output') {
        body.innerHTML = renderInspectorOutput(d);
        if (outputFollowTail) {
          const pre = $('insp-output-pre');
          if (pre) pre.scrollTop = pre.scrollHeight;
        }
      } else if (inspectorTab === 'logs') body.innerHTML = renderInspectorLogs(d);
    }

    function renderBreakdownBarHtml(items, detailsKey) {
      if (!Array.isArray(items) || items.length === 0) return '';
      const totalMs = items.reduce((acc, x) => acc + (x.durationMs || 0), 0);
      if (totalMs <= 0) return '';
      const segs = items.map((it, idx) => {
        const w = Math.max(1, Math.round(((it.durationMs || 0) / totalMs) * 100));
        return '<div class="stacked-seg" style="width:' + w + '%;background:' + PALETTE[idx % PALETTE.length] + '" title="' + esc(it.label + ': ' + fmtCompact(it.durationMs)) + '"></div>';
      }).join('');
      const rows = items.map((it, idx) =>
        '<div class="breakdown-row"><span><span class="breakdown-swatch" style="background:' + PALETTE[idx % PALETTE.length] + '"></span>' + esc(it.label) + ' (' + it.count + ')</span>'
        + '<span class="mono muted">' + esc(fmtCompact(it.durationMs)) + (it.costUsd > 0 ? ' · ' + esc(fmtCost(it.costUsd)) : '') + '</span></div>'
      ).join('');
      const keyAttr = detailsKey ? ' data-details-key="' + esc(detailsKey) + '"' : '';
      return '<details class="collapsible-section"' + keyAttr + ' open><summary>Time &amp; Estimated Cost Breakdown</summary><div class="collapsible-body">'
        + '<div class="stacked-bar">' + segs + '</div><div class="breakdown-legend">' + rows + '</div></div></details>';
    }

    function renderInspectorOverview(d) {
      const sum = d.summary || {};
      const parts = [];
      if (d.kind === 'unit') {
        parts.push('<button type="button" class="ctrl-btn ctrl-btn-primary" data-drill-unit="' + esc(d.id) + '">Open Unit Tasks →</button>');
      }

      // Key metrics
      const metrics = [];
      const activeMs = sum.activeWallMs != null ? sum.activeWallMs : (sum.activeDurationMs != null ? sum.activeDurationMs : sum.durationMs);
      if (activeMs != null) metrics.push(['Active Time', fmtDuration(activeMs)]);
      if (sum.computeMs != null && sum.computeMs > 0) metrics.push(['Compute Time', fmtCompact(sum.computeMs)]);
      if (sum.gateMs != null && sum.gateMs > 0) metrics.push(['Gate Time', fmtCompact(sum.gateMs)]);
      if (sum.costUsd != null) metrics.push(['Estimated cost', d.kind === 'invocation' ? fmtInvocationCost({ ...sum, status: d.status }) : fmtCost(sum.costUsd)]);
      if (sum.invocations != null) metrics.push(['Invocations', String(sum.invocations)]);
      if (sum.attempts != null) metrics.push(['Attempts', String(sum.attempts)]);
      if (sum.model) metrics.push(['Model', sum.meteredModels && sum.meteredModels.length ? sum.meteredModels.join(', ') : String(sum.model)]);
      if (sum.requestedModel && sum.requestedModel !== sum.model) metrics.push(['Requested model', sum.requestedModel]);
      if (d.kind === 'invocation' && sum.inputTokens != null) metrics.push(['Metering', fmtInvocationUsage({ ...sum, status: d.status })]);
      if (sum.waitReason) metrics.push(['Schedule', String(sum.waitReason)]);
      if (d.kind === 'safe-point' && d.safePoint) {
        metrics.push(['Generation', String(d.safePoint.generation)]);
        metrics.push(['Commit', (d.safePoint.commitOid || '').slice(0, 12)]);
        metrics.push(['Tree', (d.safePoint.treeOid || '').slice(0, 12)]);
      }
      if (d.kind === 'session' && d.session) {
        metrics.push(['Command', d.session.command]);
        metrics.push(['PID', String(d.session.pid)]);
        metrics.push(['Host', d.session.hostname]);
        metrics.push(['Started', fmtTimeShort(d.session.startedAt)]);
      }
      if (metrics.length > 0) {
        parts.push('<div class="metrics-grid">' + metrics.map(([k, v]) =>
          '<div class="metric-box"><div class="metric-box-label">' + esc(k) + '</div><div class="metric-box-val">' + esc(v) + '</div></div>'
        ).join('') + '</div>');
      }

      if (sum.lastError) {
        parts.push('<div class="finding-row sev-critical"><strong>Last Error:</strong> ' + esc(sum.lastError) + '</div>');
      }

      const entityKey = 'insp:' + d.kind + ':' + d.id;

      // Time breakdown bar for units/stages
      if (Array.isArray(d.breakdown) && d.breakdown.length > 0) {
        parts.push(renderBreakdownBarHtml(d.breakdown, entityKey + ':breakdown'));
      }

      // Dependencies (from layout)
      if (d.kind === 'unit' || d.kind === 'task') {
        const layout = d.kind === 'unit'
          ? current.unitLayout
          : (graphScope === 'unit-tasks' ? getActiveGraphLayout() : current.taskLayout);
        const node = ((layout && layout.nodes) || []).find((n) => n.id === d.id)
          || (d.kind === 'task' ? ((current.taskLayout && current.taskLayout.nodes) || []).find((n) => n.id === d.id) : null);
        if (node) {
          const deps = node.dependsOn || [];
          const depnts = node.dependents || [];
          const extDeps = node.externalDependsOn || [];
          const extDepnts = node.externalDependents || [];
          const depKind = d.kind === 'unit' ? 'unit' : 'task';
          if (deps.length || extDeps.length || depnts.length || extDepnts.length) {
            parts.push(
              '<details class="collapsible-section" data-details-key="' + esc(entityKey + ':deps') + '" open><summary>Dependencies</summary><div class="collapsible-body">'
              + (deps.length ? '<div class="card-meta">Depends on (' + deps.length + ')</div><div class="chip-list">' + deps.map((x) => '<button type="button" class="dep-chip" data-inspect-kind="' + depKind + '" data-inspect-id="' + esc(x) + '">← ' + esc(x) + '</button>').join('') + '</div>' : '')
              + (extDeps.length ? '<div class="card-meta">External prerequisites (' + extDeps.length + ')</div><div class="chip-list">' + extDeps.map((x) => '<button type="button" class="dep-chip dep-chip-ext" data-inspect-kind="task" data-inspect-id="' + esc(x) + '">⤝ ' + esc(x) + '</button>').join('') + '</div>' : '')
              + (depnts.length ? '<div class="card-meta">Dependents (' + depnts.length + ')</div><div class="chip-list">' + depnts.map((x) => '<button type="button" class="dep-chip" data-inspect-kind="' + depKind + '" data-inspect-id="' + esc(x) + '">→ ' + esc(x) + '</button>').join('') + '</div>' : '')
              + (extDepnts.length ? '<div class="card-meta">External dependents (' + extDepnts.length + ')</div><div class="chip-list">' + extDepnts.map((x) => '<button type="button" class="dep-chip dep-chip-ext" data-inspect-kind="task" data-inspect-id="' + esc(x) + '">⤞ ' + esc(x) + '</button>').join('') + '</div>' : '')
              + '</div></details>'
            );
          }
        }
      }

      // Plan metadata
      if (d.plan) {
        const p = d.plan;
        parts.push(
          '<details class="collapsible-section" data-details-key="' + esc(entityKey + ':plan') + '" open><summary>Plan Metadata</summary><div class="collapsible-body">'
          + (p.description ? '<div>' + esc(p.description) + '</div>' : '')
          + (p.sourceFiles.length ? '<div class="card-meta">Source files: ' + esc(p.sourceFiles.join(', ')) + '</div>' : '')
          + (p.ownedPaths.length ? '<div class="card-meta">Owned paths: ' + esc(p.ownedPaths.join(', ')) + '</div>' : '')
          + (p.acceptanceCriteria.length ? '<div class="card-meta">Acceptance:</div>' + p.acceptanceCriteria.map((c) => '<div class="finding-row sev-minor">' + esc(c) + '</div>').join('') : '')
          + '</div></details>'
        );
      }

      // Unit Tasks list
      if (Array.isArray(d.tasks) && d.tasks.length > 0) {
        parts.push(
          '<details class="collapsible-section" data-details-key="' + esc(entityKey + ':tasks') + '" open><summary>Unit Tasks (' + d.tasks.length + ')</summary><div class="collapsible-body">'
          + d.tasks.map((t) =>
              '<div class="breakdown-row"><button type="button" class="crumb-link" data-inspect-kind="task" data-inspect-id="' + esc(t.taskId) + '">' + esc(trunc(t.name || t.taskId, 28)) + '</button>'
              + '<span><span class="mini-badge ' + statusBadgeClass(t.status) + '">' + esc(t.status) + (t.wipCompleted ? ' · WIP' : '') + '</span></span></div>'
            ).join('')
          + '</div></details>'
        );
      }

      // Obligations
      if (Array.isArray(d.obligations) && d.obligations.length > 0) {
        parts.push(
          '<details class="collapsible-section" data-details-key="' + esc(entityKey + ':obligations') + '"><summary>Obligations (' + d.obligations.length + ')</summary><div class="collapsible-body">'
          + d.obligations.map((ob) =>
              '<div class="finding-row sev-major"><strong>[' + esc(ob.kind) + ' · ' + esc(ob.status) + ']</strong> ' + esc(ob.subject) + '</div>'
            ).join('')
          + '</div></details>'
        );
      }

      // Stage artifacts
      if (Array.isArray(d.artifacts) && d.artifacts.length > 0) {
        parts.push(
          '<details class="collapsible-section" data-details-key="' + esc(entityKey + ':artifacts') + '" open><summary>Artifacts</summary><div class="collapsible-body">'
          + d.artifacts.map((a) => '<div class="breakdown-row"><span>' + esc(a.name) + '</span><span class="mini-badge ' + (a.exists ? 'mini-ok' : 'mini-neutral') + '">' + (a.exists ? '✓ present' : 'missing') + '</span></div>').join('')
          + '</div></details>'
        );
      }

      return parts.join('') || '<div class="muted">No overview details available.</div>';
    }

    function renderInspectorTrace(d) {
      const gen = current.snapshot.generation || d.currentGeneration || 0;
      const priorToggle = gen > 0
        ? '<label class="card-meta" style="display:flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" id="toggle-prior-gen"' + (includePriorGenerations ? ' checked' : '') + ' /> Include Prior Generations (current Gen ' + gen + ')</label>'
        : '';
      const gateMap = new Map((d.gates || []).map((g) => [g.id || (g.gateName + ':' + g.createdAt), g]));
      const attMap = new Map((d.attempts || []).map((a) => [a.attemptId, a]));

      const raw = Array.isArray(d.trace) ? d.trace : [];
      if (raw.length === 0) {
        return priorToggle + '<div class="muted">No trace events recorded yet.</div>';
      }

      const kindTag = { invocation: 'INV', attempt: 'ATT', gate: 'GATE', span: 'SPAN' };
      const presentIds = new Set(raw.map((x) => x.id));
      const childrenByParent = new Map();
      const topLevel = [];
      for (const it of raw) {
        if (it.parentSpanId && presentIds.has(it.parentSpanId)) {
          const kids = childrenByParent.get(it.parentSpanId) || [];
          kids.push(it);
          childrenByParent.set(it.parentSpanId, kids);
        } else {
          topLevel.push(it);
        }
      }
      const ordered = [];
      const visited = new Set();
      function appendWithChildren(it, isChild) {
        if (visited.has(it.id)) return;
        visited.add(it.id);
        ordered.push({ item: it, isChild });
        const kids = childrenByParent.get(it.id);
        if (kids) {
          for (const kid of kids) appendWithChildren(kid, true);
        }
      }
      for (let i = topLevel.length - 1; i >= 0; i -= 1) {
        appendWithChildren(topLevel[i], false);
      }

      const rows = ordered.map(({ item: it, isChild }) => {
        const meta = [];
        if (it.durationMs != null && it.durationMs > 0) meta.push(fmtCompact(it.durationMs));
        if (it.costUsd != null && it.costUsd > 0) meta.push(fmtCost(it.costUsd));
        if (it.generation != null) meta.push('G' + it.generation);
        if (it.sessionId) meta.push('ses:' + it.sessionId.slice(0, 6));
        const streamTargetId = it.invocationId || (it.kind === 'invocation' ? it.id : '');
        const streamBtn = streamTargetId
          ? '<button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="' + esc(streamTargetId) + '">Stream Output →</button>'
          : '';
        let extra = '';
        const traceKeyBase = 'insp:' + d.kind + ':' + d.id + ':trace:' + (it.id || (it.timestamp + ':' + it.title));
        if (it.kind === 'gate') {
          const g = gateMap.get(it.id) || (d.gates || []).find((x) => x.createdAt === it.timestamp && x.gateName === it.title);
          if (g && g.findings && g.findings.length > 0) {
            extra = '<details class="collapsible-section" data-details-key="' + esc(traceKeyBase + ':gate') + '"><summary>Findings (' + g.findings.length + ')</summary><div class="collapsible-body">'
              + g.findings.slice(0, 8).map((f) => '<div class="finding-row sev-' + esc(f.severity) + '"><strong>[' + esc(f.severity) + ']</strong> ' + esc(f.message) + '</div>').join('')
              + '</div></details>';
          }
        } else if (it.kind === 'attempt') {
          const a = attMap.get(it.id);
          if (a && (a.commandOutput || (a.findings && a.findings.length > 0))) {
            extra = '<details class="collapsible-section" data-details-key="' + esc(traceKeyBase + ':att') + '"><summary>Attempt Output &amp; Findings</summary><div class="collapsible-body">'
              + (a.findings || []).slice(0, 5).map((f) => '<div class="finding-row sev-' + esc(f.severity) + '">' + esc(f.message) + '</div>').join('')
              + (a.commandOutput ? '<pre class="output-pre" style="max-height:160px">' + esc(a.commandOutput) + '</pre>' : '')
              + '</div></details>';
          }
        }
        const taskChip = it.taskId && !(d.kind === 'task' && d.id === it.taskId)
          ? '<button type="button" class="trace-task-chip" data-inspect-kind="task" data-inspect-id="' + esc(it.taskId) + '" title="Inspect task ' + esc(it.taskId) + '">' + esc(it.taskId) + '</button>'
          : '';
        return '<div class="trace-item' + (isChild ? ' trace-item-child' : '') + '">'
          + '<div class="trace-item-head"><span class="trace-item-title"><span class="trace-kind">' + esc(kindTag[it.kind] || it.kind) + '</span><strong>' + esc(it.title) + '</strong>' + taskChip + '</span>'
          + '<span class="mini-badge ' + statusBadgeClass(it.status) + '">' + esc(it.status) + '</span></div>'
          + (it.subtitle ? '<div class="card-meta">' + esc(it.subtitle) + '</div>' : '')
          + '<div class="trace-item-head"><span class="card-meta">' + esc(fmtTimeShort(it.timestamp)) + (meta.length ? ' · ' + esc(meta.join(' · ')) : '') + '</span>' + streamBtn + '</div>'
          + extra + '</div>';
      }).join('');
      return priorToggle + rows;
    }

    function computeDisplayedOutput(d, filterText) {
      const rawText = outputFormatted ? (d.outputFormatted || d.outputRaw || '') : (d.outputRaw || d.outputFormatted || '');
      const needle = String(filterText == null ? outputSearch : filterText).trim().toLowerCase();
      if (!needle) return rawText;
      return rawText.split('\\n').filter((line) => line.toLowerCase().includes(needle)).join('\\n');
    }

    function renderInspectorOutput(d) {
      const invs = Array.isArray(d.invocations) ? d.invocations : [];
      const selector = invs.length > 1
        ? '<select class="ctrl-select" id="insp-inv-select">'
          + invs.map((inv) => '<option value="' + esc(inv.id) + '"' + (inv.id === (selectedInvocationId || d.selectedInvocationId) ? ' selected' : '') + '>' + esc(inv.role + ' #' + inv.attempt + ' (' + inv.status + ') · est. ' + fmtInvocationCost(inv)) + '</option>').join('')
          + '</select>'
        : '';

      const rawText = outputFormatted ? (d.outputFormatted || d.outputRaw || '') : (d.outputRaw || d.outputFormatted || '');
      const displayed = computeDisplayedOutput(d, outputSearch);
      const selected = invs.find((inv) => inv.id === (selectedInvocationId || d.selectedInvocationId)) || invs[0];

      return (selected ? '<div class="card-meta">' + esc(fmtInvocationUsage(selected)) + '</div>' : '') + '<div class="output-toolbar">'
        + selector
        + '<button type="button" class="ctrl-btn ctrl-btn-sm' + (outputFormatted ? ' active' : '') + '" id="insp-fmt-btn">Formatted</button>'
        + '<button type="button" class="ctrl-btn ctrl-btn-sm' + (!outputFormatted ? ' active' : '') + '" id="insp-raw-btn">Raw</button>'
        + '<input type="search" class="ctrl-input" id="insp-out-search" placeholder="Filter output…" value="' + esc(outputSearch) + '" style="flex:1;min-width:110px" />'
        + '<label class="card-meta" style="display:inline-flex;align-items:center;gap:4px;cursor:pointer"><input type="checkbox" id="insp-follow-tail"' + (outputFollowTail ? ' checked' : '') + ' /> Follow</label>'
        + '</div>'
        + (d.outputTruncated ? '<div class="card-meta">Showing latest 64 KB tail of agent output.</div>' : '')
        + (rawText ? '<pre class="output-pre" id="insp-output-pre">' + esc(displayed) + '</pre>' : '<div class="muted">No agent stdout captured for this entity yet.</div>');
    }

    function renderInspectorLogs(d) {
      const allLogs = Array.isArray(d.logs) ? d.logs : [];
      const filtered = logsWarnErrorOnly
        ? allLogs.filter((l) => l.level === 'warn' || l.level === 'error')
        : allLogs;
      const head = '<div class="output-toolbar">'
        + '<label class="card-meta" style="display:inline-flex;align-items:center;gap:5px;cursor:pointer"><input type="checkbox" id="insp-logs-warn"' + (logsWarnErrorOnly ? ' checked' : '') + ' /> Warn / Error only (' + allLogs.length + ' total)</label>'
        + '</div>';
      if (filtered.length === 0) return head + '<div class="muted">No matching migration.log entries.</div>';
      return head + [...filtered].reverse().map((l) =>
        '<div class="log-row log-level-' + esc(l.level) + '">'
        + '<div class="trace-item-head"><span class="card-meta">' + esc(fmtTimeShort(l.timestamp)) + ' · ' + esc(l.source) + '</span>'
        + '<span class="mini-badge ' + statusBadgeClass(l.level) + '">' + esc(l.level) + '</span></div>'
        + '<div>' + esc(l.message) + '</div></div>'
      ).join('');
    }

    // ─── Active Now Drawer ──────────────────────────────────────────────────

    function renderActiveAgentCard(a) {
      const started = Date.parse(a.startedAt);
      const liveRunning = isOnline() && resolveClientRunStatus(current.snapshot) === 'running';
      const elapsed = liveRunning && Number.isFinite(started) ? Math.max(0, Date.now() - started) : (a.elapsedMs || 0);
      const btn = a.id
        ? '<button type="button" class="ctrl-btn ctrl-btn-sm ctrl-btn-primary" data-open-output="' + esc(a.id) + '">Inspect Live →</button>'
        : (a.taskId ? '<button type="button" class="ctrl-btn ctrl-btn-sm" data-inspect-kind="task" data-inspect-id="' + esc(a.taskId) + '">Inspect →</button>' : '');
      return '<div class="active-agent-card">'
        + '<div class="active-agent-info">'
        + '<span class="active-agent-label"><span class="mini-badge mini-run">S' + a.stage + '</span> ' + esc(a.label || a.role) + '</span>'
        + '<span class="card-meta">' + esc(a.role) + (a.model ? ' · ' + esc(a.model) : '') + ' · <span class="live-agent-clock" data-started-at="' + esc(a.startedAt) + '">' + esc(fmtCompact(elapsed)) + '</span></span>'
        + '</div>' + btn + '</div>';
    }

    function renderActiveNowDrawer() {
      const drawer = $('active-now-drawer');
      if (!drawer) return;
      drawer.classList.toggle('open', activeNowOpen);
      const list = $('active-now-list');
      if (!list) return;
      const agents = current.snapshot.activeAgents || [];
      list.innerHTML = agents.length > 0
        ? agents.map(renderActiveAgentCard).join('')
        : '<div class="muted" style="padding:8px">No live agents currently executing.</div>';
    }

    // ─── Timeline View (/api/timeline + offline fallback) ───────────────────

    function buildOfflineTimeline() {
      const s = current.snapshot;
      const stages = s.stages || [];
      const units = (s.units || []).map((u) => {
        const tel = (s.unitTelemetry && s.unitTelemetry[u.unitId]) || {};
        return {
          unitId: u.unitId, name: u.name, status: u.status,
          activeWallMs: tel.activeWallMs || 0, computeMs: tel.computeMs || 0,
          gateMs: tel.gateMs || 0, costUsd: tel.costUsd || 0, invocations: tel.invocations || 0, spans: [],
        };
      });
      return {
        runId: s.runId, generation: s.generation || 0,
        activeWallTimeMs: s.activeWallTimeMs || s.wallTimeMs || 0,
        calendarSpanMs: s.calendarSpanMs || s.wallTimeMs || 0,
        pausedTimeMs: s.pausedTimeMs || 0,
        totalComputeMs: s.totalComputeMs || 0,
        totalGateMs: s.totalGateMs || 0,
        sessions: s.sessions || [],
        pauseGaps: [],
        stages,
        units,
        breakdownByStage: stages.map((st) => ({ key: 'Stage ' + st.stage, invocations: st.invocations, durationMs: st.activeDurationMs, costUsd: st.costUsd })),
        breakdownByRole: [],
        breakdownByModel: [],
      };
    }

    async function loadAndRenderTimeline() {
      if (isOnline()) {
        try {
          const res = await fetch('/api/timeline');
          if (res.ok) {
            timelineLedgerError = '';
            timelineData = await res.json();
          } else {
            const error = await ledgerRequestError(res);
            if (error) timelineLedgerError = error;
          }
        } catch {
          // fallback below
        }
      }
      renderTimelineView(timelineData || buildOfflineTimeline());
    }

    function renderBreakdownCard(title, rows) {
      const totalCost = rows.reduce((a, r) => a + (r.costUsd || 0), 0);
      const totalDur = rows.reduce((a, r) => a + (r.durationMs || 0), 0);
      if (!rows.length) {
        return '<div class="panel-card"><div class="panel-card-head"><span>' + esc(title) + '</span></div><div class="muted">No telemetry recorded yet.</div></div>';
      }
      const segs = rows.map((r, i) => {
        const pct = totalDur > 0 ? Math.max(1, Math.round((r.durationMs / totalDur) * 100)) : Math.round(100 / rows.length);
        return '<div class="stacked-seg" style="width:' + pct + '%;background:' + PALETTE[i % PALETTE.length] + '" title="' + esc(r.key) + '"></div>';
      }).join('');
      const legend = rows.slice(0, 8).map((r, i) =>
        '<div class="breakdown-row"' + (r.inputTokens != null ? ' title="' + esc(r.inputTokens + ' recorded input (' + r.cachedTokens + ' cache reads, ' + r.cacheWriteTokens + ' cache writes), ' + r.outputTokens + ' output') + '"' : '') + '><span><span class="breakdown-swatch" style="background:' + PALETTE[i % PALETTE.length] + '"></span><strong>' + esc(r.key) + '</strong> <span class="muted">(' + r.invocations + ')</span></span>'
        + '<span class="mono muted">' + esc(fmtCompact(r.durationMs)) + ' · ' + esc(fmtCost(r.costUsd)) + '</span></div>'
      ).join('');
      return '<div class="panel-card"><div class="panel-card-head"><span>' + esc(title) + '</span><span class="card-meta">' + esc(fmtCompact(totalDur)) + ' · est. ' + esc(fmtCost(totalCost)) + '</span></div>'
        + '<div class="stacked-bar">' + segs + '</div><div class="breakdown-legend">' + legend + '</div></div>';
    }

    function renderTimelineView(data) {
      const el = $('timeline-content');
      if (!el) return;
      if (timelineLedgerError) {
        el.innerHTML = renderLedgerDetailError(timelineLedgerError);
        return;
      }

      // Session strip with collapsed pause-gap markers & proportional duration bars
      const maxSessionDur = Math.max(1, ...data.sessions.map((s) => s.durationMs || 0));
      const sessionsHtml = data.sessions.length > 0
        ? data.sessions.map((ses, idx) => {
            const prev = idx > 0 ? data.sessions[idx - 1] : null;
            const prevStatus = prev ? prev.exitStatus + ' → ' : '';
            const pause = ses.pauseBeforeMs > 0
              ? '<div class="pause-gap-banner">⏸ ' + esc(fmtCompact(ses.pauseBeforeMs)) + ' paused · ' + esc(prevStatus + (ses.command || 'resumed')) + '</div>'
              : '';
            const dur = ses.durationMs || 0;
            const barWidth = Math.max(4, Math.round((dur / maxSessionDur) * 100));
            return pause + '<div class="gantt-row" data-inspect-kind="session" data-inspect-id="' + esc(ses.sessionId) + '">'
              + '<span class="gantt-label">Session #' + ses.index + ' (' + esc(ses.command) + ')</span>'
              + '<div class="gantt-track session-bar-track"><div class="gantt-bar" style="left:0;width:' + barWidth + '%;background:' + (ses.exitStatus === 'running' ? '#38bdf8' : ses.exitStatus === 'failed' || ses.exitStatus === 'crashed' ? '#f87171' : '#10b981') + '"></div></div>'
              + '<span class="gantt-meta">' + esc(fmtCompact(dur)) + ' · ' + esc(fmtCost(ses.costUsd)) + '</span></div>';
          }).join('')
        : '<div class="muted">Single-session run or no session ledger rows recorded.</div>';

      // Gantt rows (Stages vs Compilation Units)
      let ganttRowsHtml = '';
      if (timelineGranularity === 'stages') {
        const maxMs = Math.max(1, ...data.stages.map((st) => st.activeDurationMs || 0));
        ganttRowsHtml = data.stages.map((st, idx) => {
          const w = Math.max(2, Math.round(((st.activeDurationMs || 0) / maxMs) * 100));
          return '<div class="gantt-row" data-inspect-kind="stage" data-inspect-id="' + st.stage + '">'
            + '<span class="gantt-label">Stage ' + st.stage + ': ' + esc(st.title) + '</span>'
            + '<div class="gantt-track"><div class="gantt-bar" style="left:0;width:' + w + '%;background:' + PALETTE[idx % PALETTE.length] + '"></div></div>'
            + '<span class="gantt-meta">' + esc(fmtCompact(st.activeDurationMs)) + ' · ' + esc(fmtCost(st.costUsd)) + '</span></div>';
        }).join('');
      } else {
        const sorted = [...data.units].sort((a, b) => {
          if (timelineSort === 'duration') return (b.activeWallMs || 0) - (a.activeWallMs || 0);
          if (timelineSort === 'cost') return (b.costUsd || 0) - (a.costUsd || 0);
          return a.unitId.localeCompare(b.unitId);
        });
        const maxMs = Math.max(1, ...sorted.map((u) => u.activeWallMs || 0));
        ganttRowsHtml = sorted.length > 0
          ? sorted.map((u) => {
              const w = u.activeWallMs > 0 ? Math.max(2, Math.round((u.activeWallMs / maxMs) * 100)) : 1;
              const col = (CONFIG.unitStyles[u.status] && CONFIG.unitStyles[u.status].accent) || '#64748b';
              return '<div class="gantt-row" data-inspect-kind="unit" data-inspect-id="' + esc(u.unitId) + '">'
                + '<span class="gantt-label" title="' + esc(u.name) + '">' + esc(u.name) + '</span>'
                + '<div class="gantt-track"><div class="gantt-bar" style="left:0;width:' + w + '%;background:' + col + '"></div></div>'
                + '<span class="gantt-meta">' + esc(fmtCompact(u.activeWallMs)) + ' · ' + esc(fmtCost(u.costUsd)) + '</span></div>';
            }).join('')
          : '<div class="muted">No compilation unit timing data recorded yet.</div>';
      }

      el.innerHTML =
        '<div class="breakdown-grid">'
        + renderBreakdownCard('By Stage', data.breakdownByStage || [])
        + renderBreakdownCard('By Role', data.breakdownByRole || [])
        + renderBreakdownCard('By Model', data.breakdownByModel || [])
        + '</div>'
        + '<div class="panel-card"><div class="panel-card-head"><span>Sessions &amp; Pause Gaps</span><span class="card-meta">Active ' + esc(fmtDuration(data.activeWallTimeMs)) + ' · Paused ' + esc(fmtCompact(data.pausedTimeMs)) + ' · Compute ' + esc(fmtCompact(data.totalComputeMs)) + ' · Gates ' + esc(fmtCompact(data.totalGateMs)) + '</span></div><div class="gantt-list">' + sessionsHtml + '</div></div>'
        + '<div class="panel-card"><div class="panel-card-head"><span>Activity Gantt</span>'
        + '<div class="toolbar-group">'
        + '<button type="button" class="ctrl-btn ctrl-btn-sm' + (timelineGranularity === 'stages' ? ' active' : '') + '" data-tl-gran="stages">Stages &amp; Sessions</button>'
        + '<button type="button" class="ctrl-btn ctrl-btn-sm' + (timelineGranularity === 'units' ? ' active' : '') + '" data-tl-gran="units">Compilation Units</button>'
        + (timelineGranularity === 'units'
          ? '<select class="ctrl-select" id="tl-sort-select"><option value="start"' + (timelineSort === 'start' ? ' selected' : '') + '>Sort: Unit Order</option><option value="duration"' + (timelineSort === 'duration' ? ' selected' : '') + '>Sort: Longest Duration</option><option value="cost"' + (timelineSort === 'cost' ? ' selected' : '') + '>Sort: Highest Cost</option></select>'
          : '')
        + '</div></div><div class="gantt-list">' + ganttRowsHtml + '</div></div>';
    }

    // ─── History View (/api/history + offline fallback) ─────────────────────

    function buildOfflineHistory() {
      const s = current.snapshot;
      const obItems =
        (s.stage5 && s.stage5.openObligations && s.stage5.openObligations.items)
        || (s.stage4 && s.stage4.openObligations && s.stage4.openObligations.items)
        || [];
      return {
        runId: s.runId, generation: s.generation || 0,
        sessions: s.sessions || [],
        safePoints: s.safePoints || [],
        invocations: [],
        obligations: {
          counts: { open: obItems.length, discharged: 0, waived: 0, unverified: 0, total: obItems.length },
          items: obItems.map((x) => ({ ...x, status: 'open' })),
        },
        failures: (s.tasks || []).filter((t) => t.status === 'failed').map((t) => ({
          kind: 'task', id: t.taskId, timestamp: s.updatedAt, unitId: t.unitId, taskId: t.taskId, title: t.name, detail: t.lastError,
        })),
      };
    }

    async function loadAndRenderHistory() {
      if (isOnline()) {
        try {
          const res = await fetch('/api/history');
          if (res.ok) {
            historyLedgerError = '';
            historyData = await res.json();
          } else {
            const error = await ledgerRequestError(res);
            if (error) historyLedgerError = error;
          }
        } catch {
          // fallback below
        }
      }
      renderHistoryView(historyData || buildOfflineHistory());
    }

    function renderHistoryView(data) {
      const el = $('history-content');
      if (!el) return;
      if (historyLedgerError) {
        el.innerHTML = renderLedgerDetailError(historyLedgerError);
        return;
      }

      const prevSearch = $('hist-inv-search');
      const searchHadFocus = Boolean(prevSearch && document.activeElement === prevSearch);
      const selStart = searchHadFocus ? prevSearch.selectionStart : null;
      const selEnd = searchHadFocus ? prevSearch.selectionEnd : null;
      if (prevSearch) invSearch = prevSearch.value;

      const subBar =
        '<div class="subtab-bar"><div class="subtab-pills">'
        + '<button type="button" class="ctrl-btn ctrl-btn-sm' + (historySubTab === 'sessions' ? ' active' : '') + '" data-hist-tab="sessions">Sessions &amp; Safe Points (' + data.sessions.length + ' / ' + data.safePoints.length + ')</button>'
        + '<button type="button" class="ctrl-btn ctrl-btn-sm' + (historySubTab === 'invocations' ? ' active' : '') + '" data-hist-tab="invocations">Invocations Explorer (' + data.invocations.length + ')</button>'
        + '<button type="button" class="ctrl-btn ctrl-btn-sm' + (historySubTab === 'obligations' ? ' active' : '') + '" data-hist-tab="obligations">Obligations &amp; Failures (' + data.obligations.counts.open + ' / ' + data.failures.length + ')</button>'
        + '</div></div>';

      let bodyHtml = '';
      if (historySubTab === 'sessions') {
        const sesTable = data.sessions.length > 0
          ? '<div class="data-table-wrap"><table class="data-table"><thead><tr><th class="nowrap">#</th><th class="nowrap">Command</th><th class="nowrap">Gen</th><th class="nowrap">Status</th><th class="nowrap">Started</th><th class="nowrap">Active</th><th class="nowrap">Calls</th><th class="nowrap">Estimate</th><th>Reason</th></tr></thead><tbody>'
            + [...data.sessions].reverse().map((ses) =>
                '<tr class="clickable-row" data-inspect-kind="session" data-inspect-id="' + esc(ses.sessionId) + '">'
                + '<td class="mono nowrap"><strong>#' + ses.index + '</strong></td>'
                + '<td class="mono nowrap">' + esc(ses.command) + '</td>'
                + '<td class="mono nowrap">G' + ses.generation + '</td>'
                + '<td class="nowrap"><span class="mini-badge ' + statusBadgeClass(ses.exitStatus) + '">' + esc(ses.exitStatus) + '</span></td>'
                + '<td class="mono nowrap" title="' + esc(fmtTimeShort(ses.startedAt)) + '">' + esc(fmtTimeCompact(ses.startedAt)) + '</td>'
                + '<td class="mono nowrap">' + esc(fmtCompact(ses.durationMs)) + '</td>'
                + '<td class="num nowrap">' + ses.invocations + '</td>'
                + '<td class="mono nowrap">' + esc(fmtCost(ses.costUsd)) + '</td>'
                + '<td class="muted session-reason-cell">' + esc(trunc(ses.exitReason || '—', 80)) + '</td></tr>'
              ).join('') + '</tbody></table></div>'
          : '<div class="muted">No session ledger entries recorded.</div>';

        const spTable = data.safePoints.length > 0
          ? '<div class="data-table-wrap"><table class="data-table"><thead><tr><th class="nowrap">Safe Point</th><th class="nowrap">Kind</th><th class="nowrap">Gen</th><th class="nowrap">Line</th><th class="nowrap">Commit</th><th class="nowrap">Recorded</th></tr></thead><tbody>'
            + [...data.safePoints].reverse().map((sp) =>
                '<tr class="clickable-row" data-inspect-kind="safe-point" data-inspect-id="' + esc(sp.name) + '">'
                + '<td class="mono nowrap"><strong>' + esc(sp.name) + '</strong></td>'
                + '<td class="nowrap"><span class="mini-badge mini-neutral">' + esc(sp.kind) + '</span></td>'
                + '<td class="mono nowrap">G' + (sp.generation != null ? sp.generation : 0) + '</td>'
                + '<td class="nowrap">' + (sp.activeLine === false ? '<span class="mini-badge mini-warn">rewound</span>' : '<span class="mini-badge mini-ok">active</span>') + '</td>'
                + '<td class="mono nowrap">' + esc((sp.commitOid || '—').slice(0, 10)) + '</td>'
                + '<td class="mono nowrap" title="' + esc(fmtTimeShort(sp.recordedAt)) + '">' + esc(fmtTimeCompact(sp.recordedAt)) + '</td></tr>'
              ).join('') + '</tbody></table></div>'
          : '<div class="muted">No safe points recorded yet.</div>';

        bodyHtml =
          '<div class="panel-card"><div class="panel-card-head"><span>Execution Sessions</span></div>' + sesTable + '</div>'
          + '<div class="panel-card"><div class="panel-card-head"><span>Safe Points</span></div>' + spTable + '</div>';
      } else if (historySubTab === 'invocations') {
        const roles = Array.from(new Set(data.invocations.map((i) => i.role))).sort();
        const q = invSearch.trim().toLowerCase();
        const filtered = data.invocations.filter((i) => {
          if (invStageFilter !== 'all' && String(i.stage) !== invStageFilter) return false;
          if (invRoleFilter !== 'all' && i.role !== invRoleFilter) return false;
          if (invStatusFilter !== 'all' && i.status !== invStatusFilter) return false;
          if (q && !(i.id + ' ' + i.role + ' ' + (i.unitId || '') + ' ' + (i.taskId || '') + ' ' + i.model).toLowerCase().includes(q)) return false;
          return true;
        }).sort((a, b) => {
          if (invSort === 'duration') return (b.durationMs || 0) - (a.durationMs || 0);
          if (invSort === 'cost') return (b.costUsd || 0) - (a.costUsd || 0);
          return String(b.createdAt).localeCompare(String(a.createdAt));
        });

        const controls = '<div class="toolbar-group">'
          + '<input type="search" class="ctrl-input" id="hist-inv-search" placeholder="Search unit, task, model…" value="' + esc(invSearch) + '" />'
          + '<select class="ctrl-select" id="hist-inv-stage"><option value="all">All stages</option>' + [0,1,2,3,4].map((n) => '<option value="' + n + '"' + (invStageFilter === String(n) ? ' selected' : '') + '>Stage ' + n + '</option>').join('') + '</select>'
          + '<select class="ctrl-select" id="hist-inv-role"><option value="all">All roles</option>' + roles.map((r) => '<option value="' + esc(r) + '"' + (invRoleFilter === r ? ' selected' : '') + '>' + esc(r) + '</option>').join('') + '</select>'
          + '<select class="ctrl-select" id="hist-inv-status"><option value="all">All status</option>' + ['ok', 'failed', 'running', 'unsettled', 'cancelled'].map((status) => '<option value="' + status + '"' + (invStatusFilter === status ? ' selected' : '') + '>' + status + '</option>').join('') + '</select>'
          + '<select class="ctrl-select" id="hist-inv-sort"><option value="newest"' + (invSort === 'newest' ? ' selected' : '') + '>Newest</option><option value="duration"' + (invSort === 'duration' ? ' selected' : '') + '>Longest</option><option value="cost"' + (invSort === 'cost' ? ' selected' : '') + '>Highest cost</option></select>'
          + '</div>';

        const rows = filtered.slice(0, 200).map((i) =>
          '<tr class="clickable-row" data-open-output="' + esc(i.id) + '">'
          + '<td class="mono nowrap">S' + i.stage + '</td>'
          + '<td class="nowrap"><strong>' + esc(i.role) + '</strong> #' + i.attempt + '</td>'
          + '<td class="mono nowrap">' + esc(i.taskId || i.unitId || 'workspace') + '</td>'
          + '<td class="mono nowrap">' + esc(trunc(i.model, 22)) + '</td>'
          + '<td class="nowrap"><span class="mini-badge ' + statusBadgeClass(i.status) + '">' + esc(i.status) + '</span></td>'
          + '<td class="mono nowrap">' + (i.durationMs != null ? esc(fmtCompact(i.durationMs)) : '—') + '</td>'
          + '<td class="mono nowrap" title="' + esc(fmtInvocationUsage(i)) + '">' + esc(fmtInvocationCost(i)) + '</td>'
          + '<td class="mono nowrap" title="' + esc(fmtTimeShort(i.startedAt)) + '">' + esc(fmtTimeCompact(i.startedAt)) + '</td></tr>'
        ).join('');

        bodyHtml = '<div class="panel-card"><div class="panel-card-head"><span>Invocations (' + filtered.length + ' shown)</span>' + controls + '</div>'
          + (filtered.length > 0
            ? '<div class="data-table-wrap"><table class="data-table"><thead><tr><th>Stage</th><th>Role</th><th>Scope</th><th>Model</th><th>Status</th><th>Duration</th><th>Estimated cost</th><th>Started</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
            : '<div class="muted">No matching invocations.</div>')
          + '</div>';
      } else {
        const obs = data.obligations.items.filter((o) => obStatusFilter === 'all' || o.status === obStatusFilter);
        const obFilters = ['open', 'discharged', 'waived', 'unverified', 'all'].map((st) =>
          '<button type="button" class="ctrl-btn ctrl-btn-sm' + (obStatusFilter === st ? ' active' : '') + '" data-ob-status="' + st + '">' + st + (st !== 'all' ? ' (' + (data.obligations.counts[st] || 0) + ')' : '') + '</button>'
        ).join('');

        const obTable = obs.length > 0
          ? '<div class="data-table-wrap"><table class="data-table"><thead><tr><th>ID</th><th>Status</th><th>Kind</th><th>Unit</th><th>Subject</th></tr></thead><tbody>'
            + obs.slice(0, 150).map((o) =>
                '<tr><td class="mono">' + esc(o.id) + '</td><td><span class="mini-badge ' + statusBadgeClass(o.status) + '">' + esc(o.status) + '</span></td>'
                + '<td class="mono">' + esc(o.kind) + '</td>'
                + '<td>' + (o.unitId ? '<button type="button" class="dep-chip" data-inspect-kind="unit" data-inspect-id="' + esc(o.unitId) + '">' + esc(o.unitId) + '</button>' : '<span class="muted">workspace</span>') + '</td>'
                + '<td>' + esc(o.subject) + '</td></tr>'
              ).join('') + '</tbody></table></div>'
          : '<div class="muted">No obligations with status "' + esc(obStatusFilter) + '".</div>';

        const failTable = data.failures.length > 0
          ? '<div class="data-table-wrap"><table class="data-table"><thead><tr><th>Kind</th><th>Target</th><th>Detail</th><th>Time</th></tr></thead><tbody>'
            + data.failures.slice(0, 100).map((f) => {
                const targetKind = f.kind === 'task' ? 'task' : f.kind === 'invocation' ? 'invocation' : (f.unitId ? 'unit' : 'stage');
                const targetId = f.kind === 'task' ? (f.taskId || f.id) : f.kind === 'invocation' ? f.id : (f.unitId || String(f.stage || 4));
                return '<tr class="clickable-row" data-inspect-kind="' + targetKind + '" data-inspect-id="' + esc(targetId) + '">'
                  + '<td class="nowrap"><span class="mini-badge mini-fail">' + esc(f.kind) + '</span></td>'
                  + '<td class="mono nowrap"><strong>' + esc(f.title) + '</strong></td>'
                  + '<td>' + esc(trunc(f.detail || '—', 120)) + '</td>'
                  + '<td class="mono nowrap" title="' + esc(fmtTimeShort(f.timestamp)) + '">' + esc(fmtTimeCompact(f.timestamp)) + '</td></tr>';
              }).join('') + '</tbody></table></div>'
          : '<div class="muted">No failures recorded.</div>';

        bodyHtml =
          '<div class="panel-card"><div class="panel-card-head"><span>Obligations</span><div class="toolbar-group">' + obFilters + '</div></div>' + obTable + '</div>'
          + '<div class="panel-card"><div class="panel-card-head"><span>Failures (' + data.failures.length + ')</span></div>' + failTable + '</div>';
      }

      el.innerHTML = subBar + bodyHtml;
      if (searchHadFocus) {
        const nextSearch = $('hist-inv-search');
        if (nextSearch) {
          nextSearch.focus();
          if (selStart != null && selEnd != null) {
            try { nextSearch.setSelectionRange(selStart, selEnd); } catch {}
          }
        }
      }
    }

    function jumpToFailure() {
      const s = current.snapshot;
      if (s.stage5 && s.stage5.status === 'failed') {
        primaryView = 'graph';
        focusedStage = 5;
        renderHeaderAndRail();
        renderWorkspaces(false);
        void inspectEntity('stage', '5', { tab: 'trace' });
        return;
      }
      if (s.stage4 && s.stage4.status === 'failed') {
        primaryView = 'graph';
        focusedStage = 4;
        renderHeaderAndRail();
        renderWorkspaces(false);
        void inspectEntity('stage', '4', { tab: 'trace' });
        return;
      }
      const failedTask = (s.tasks || []).find((t) => t.status === 'failed');
      if (failedTask) {
        primaryView = 'graph';
        focusedStage = 3;
        void openUnitScopedGraph(failedTask.unitId).then(() => {
          void inspectEntity('task', failedTask.taskId, { tab: 'trace' });
        });
        return;
      }
      const failedUnit = (s.units || []).find((u) => u.status === 'failed');
      if (failedUnit) {
        primaryView = 'graph';
        focusedStage = 3;
        graphScope = 'units';
        renderHeaderAndRail();
        renderWorkspaces(false);
        void inspectEntity('unit', failedUnit.unitId, { tab: 'trace' });
        return;
      }
      void inspectEntity('stage', String(s.currentStage), { tab: 'trace' });
    }

    // ─── Event Delegation & Wiring ──────────────────────────────────────────

    document.addEventListener('click', (ev) => {
      const target = ev.target;
      if (!(target instanceof Element)) return;

      // View switcher
      const viewBtn = target.closest('.view-tab[data-view]');
      if (viewBtn) {
        primaryView = viewBtn.dataset.view;
        renderHeaderAndRail();
        renderWorkspaces(false);
        return;
      }

      // Stage pipeline rail
      const stageBtn = target.closest('.stage-step[data-stage]');
      if (stageBtn) {
        const stNum = Number(stageBtn.dataset.stage);
        primaryView = 'graph';
        focusedStage = stNum;
        renderHeaderAndRail();
        renderWorkspaces(stNum === 3);
        if (stNum < 3) void inspectEntity('stage', String(stNum), { tab: 'overview' });
        return;
      }

      // Active Now drawer toggle
      if (target.closest('#active-agents-pill')) {
        activeNowOpen = !activeNowOpen;
        renderHeaderAndRail();
        renderActiveNowDrawer();
        return;
      }
      if (target.closest('#active-now-close')) {
        activeNowOpen = false;
        renderHeaderAndRail();
        renderActiveNowDrawer();
        return;
      }

      // Session / Gen pill -> History
      if (target.closest('#session-gen-pill')) {
        primaryView = 'history';
        historySubTab = 'sessions';
        renderHeaderAndRail();
        renderWorkspaces(false);
        return;
      }

      if (target.closest('#jump-to-failure-btn')) {
        jumpToFailure();
        return;
      }

      // Scope switcher
      const scopeBtn = target.closest('.scope-btn[data-scope]');
      if (scopeBtn) {
        graphScope = scopeBtn.dataset.scope;
        if (graphScope !== 'unit-tasks') { ++unitLayoutReqSeq; scopedUnitId = null; scopedUnitLayout = null; }
        legendFilter = null;
        hasFittedOnce = false;
        renderStage3Graph(true);
        return;
      }

      // Collapse Done Units toggle
      if (target.closest('#toggle-collapse-done')) {
        collapseDoneUnits = !collapseDoneUnits;
        renderGraphControls(getActiveGraphLayout());
        applyCollapsedGroupsToSvg();
        return;
      }

      // Individual group collapse chevron
      const colToggle = target.closest('.dag-group-toggle[data-collapse-unit]');
      if (colToggle) {
        ev.stopPropagation();
        const uid = colToggle.dataset.collapseUnit;
        if (collapsedGroups.has(uid)) collapsedGroups.delete(uid);
        else collapsedGroups.add(uid);
        applyCollapsedGroupsToSvg();
        return;
      }

      // Unit breadcrumb bar actions
      if (target.closest('#crumb-all-units')) {
        ++unitLayoutReqSeq;
        graphScope = 'units'; scopedUnitId = null; scopedUnitLayout = null; hasFittedOnce = false;
        renderStage3Graph(true);
        return;
      }
      if (target.closest('#crumb-inspect-unit') && scopedUnitId) {
        void inspectEntity('unit', scopedUnitId, { tab: 'overview' });
        return;
      }
      if (target.closest('#crumb-full-tasks')) {
        ++unitLayoutReqSeq;
        graphScope = 'tasks'; scopedUnitId = null; scopedUnitLayout = null; hasFittedOnce = false;
        renderStage3Graph(true);
        return;
      }

      // Legend chip filter
      const legBtn = target.closest('.legend-chip[data-legend-state]');
      if (legBtn) {
        const st = legBtn.dataset.legendState;
        legendFilter = legendFilter === st ? null : st;
        renderLegendBar(getActiveGraphLayout());
        applyGraphFilteringAndHighlight(getActiveGraphLayout());
        return;
      }

      // Toolbar zoom/fit buttons
      if (target.closest('#btn-fit')) { fitGraphToViewport(); return; }
      if (target.closest('#btn-focus-active')) { focusActiveNodes(); return; }
      if (target.closest('#btn-zoom-in')) { scale = Math.min(2.2, scale * 1.2); applyTransform(); return; }
      if (target.closest('#btn-zoom-out')) { scale = Math.max(0.03, scale / 1.2); applyTransform(); return; }

      // Minimap dismiss/restore toggle
      if (target.closest('#minimap-toggle')) {
        ev.stopPropagation();
        minimapDismissed = !minimapDismissed;
        renderMinimap(getActiveGraphLayout());
        return;
      }

      // Early stage preview units button
      if (target.closest('#early-preview-units')) {
        focusedStage = 3; graphScope = 'units'; hasFittedOnce = false;
        renderHeaderAndRail();
        renderWorkspaces(true);
        return;
      }

      // Stage 4 actions
      if (target.closest('#s4-view-stage3-btn')) {
        focusedStage = 3;
        renderHeaderAndRail();
        renderWorkspaces(true);
        return;
      }
      const s4ObUnit = target.closest('[data-s4-ob-unit]');
      if (s4ObUnit) {
        stage4ObUnitFilter = s4ObUnit.dataset.s4ObUnit;
        renderStage4Workspace();
        return;
      }
      const s4ObKind = target.closest('[data-s4-ob-kind]');
      if (s4ObKind) {
        stage4ObKindFilter = s4ObKind.dataset.s4ObKind;
        renderStage4Workspace();
        return;
      }

      // Drill into unit tasks
      const drillBtn = target.closest('[data-drill-unit]');
      if (drillBtn) {
        void openUnitScopedGraph(drillBtn.dataset.drillUnit);
        return;
      }

      // Direct "Stream Output ->" / "Inspect Output ->"
      const openOutBtn = target.closest('[data-open-output]');
      if (openOutBtn) {
        ev.stopPropagation();
        activeNowOpen = false;
        renderActiveNowDrawer();
        void inspectEntity('invocation', openOutBtn.dataset.openOutput, { tab: 'output', invocationId: openOutBtn.dataset.openOutput });
        return;
      }

      // Generic entity inspect link/row
      const inspEl = target.closest('[data-inspect-kind][data-inspect-id]');
      if (inspEl) {
        void inspectEntity(inspEl.dataset.inspectKind, inspEl.dataset.inspectId, { tab: 'overview' });
        return;
      }

      // Graph SVG node click
      const nodeEl = target.closest('.dag-node[data-node-id]');
      if (nodeEl && !dragMoved) {
        const nid = nodeEl.dataset.nodeId;
        const kind = graphScope === 'units' ? 'unit' : 'task';
        void inspectEntity(kind, nid, { tab: 'overview' });
        return;
      }

      // Inspector tabs & controls
      const inspTab = target.closest('.insp-tab[data-insp-tab]');
      if (inspTab) {
        inspectorTab = inspTab.dataset.inspTab;
        renderInspector();
        return;
      }
      if (target.closest('#insp-close-btn')) {
        selectedEntity = null;
        inspectedDetail = null;
        inspectorLedgerError = '';
        lastInspectedDetailJson = '';
        renderInspector();
        if (primaryView === 'graph' && focusedStage === 3) applyGraphFilteringAndHighlight(getActiveGraphLayout());
        return;
      }
      if (target.closest('#insp-expand-btn')) {
        const insp = $('inspector');
        if (insp) {
          const expanded = insp.classList.toggle('expanded');
          const btn = $('insp-expand-btn');
          if (btn) btn.textContent = expanded ? 'Collapse' : 'Expand';
        }
        return;
      }
      if (target.closest('#insp-fmt-btn')) { outputFormatted = true; renderInspector(); return; }
      if (target.closest('#insp-raw-btn')) { outputFormatted = false; renderInspector(); return; }

      // Timeline granularity
      const tlGran = target.closest('[data-tl-gran]');
      if (tlGran) {
        timelineGranularity = tlGran.dataset.tlGran;
        renderTimelineView(timelineData || buildOfflineTimeline());
        return;
      }

      // History subtabs & obligation status filter
      const histTab = target.closest('[data-hist-tab]');
      if (histTab) {
        historySubTab = histTab.dataset.histTab;
        renderHistoryView(historyData || buildOfflineHistory());
        return;
      }
      const obSt = target.closest('[data-ob-status]');
      if (obSt) {
        obStatusFilter = obSt.dataset.obStatus;
        renderHistoryView(historyData || buildOfflineHistory());
        return;
      }
    });

    // Double-click unit card -> drill directly into unit-scoped ELK task graph
    document.addEventListener('dblclick', (ev) => {
      const target = ev.target;
      if (!(target instanceof Element)) return;
      const nodeEl = target.closest('.dag-node[data-node-id]');
      if (nodeEl && graphScope === 'units') {
        void openUnitScopedGraph(nodeEl.dataset.unitId || nodeEl.dataset.nodeId);
      }
    });

    // Inputs & Selects
    document.addEventListener('input', (ev) => {
      const t = ev.target;
      if (!(t instanceof Element)) return;
      if (t.id === 'graph-search') {
        searchQuery = t.value;
        applyGraphFilteringAndHighlight(getActiveGraphLayout());
      } else if (t.id === 'insp-out-search') {
        outputSearch = t.value;
        const pre = $('insp-output-pre');
        if (pre && inspectedDetail) {
          pre.textContent = computeDisplayedOutput(inspectedDetail, outputSearch);
          if (outputFollowTail) pre.scrollTop = pre.scrollHeight;
        } else {
          renderInspector();
          const input = $('insp-out-search');
          if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
        }
      } else if (t.id === 'hist-inv-search') {
        invSearch = t.value;
        renderHistoryView(historyData || buildOfflineHistory());
        const input = $('hist-inv-search');
        if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
      }
    });

    document.addEventListener('change', (ev) => {
      const t = ev.target;
      if (!(t instanceof Element)) return;
      if (t.id === 'unit-filter') {
        unitFilter = t.value;
        applyGraphFilteringAndHighlight(getActiveGraphLayout());
      } else if (t.id === 'toggle-prior-gen') {
        includePriorGenerations = Boolean(t.checked);
        if (selectedEntity) void inspectEntity(selectedEntity.kind, selectedEntity.id);
      } else if (t.id === 'insp-inv-select') {
        selectedInvocationId = t.value;
        if (selectedEntity) void inspectEntity(selectedEntity.kind, selectedEntity.id, { invocationId: t.value });
      } else if (t.id === 'insp-follow-tail') {
        outputFollowTail = Boolean(t.checked);
      } else if (t.id === 'insp-logs-warn') {
        logsWarnErrorOnly = Boolean(t.checked);
        renderInspector();
      } else if (t.id === 'tl-sort-select') {
        timelineSort = t.value;
        renderTimelineView(timelineData || buildOfflineTimeline());
      } else if (t.id === 'hist-inv-stage') {
        invStageFilter = t.value; renderHistoryView(historyData || buildOfflineHistory());
      } else if (t.id === 'hist-inv-role') {
        invRoleFilter = t.value; renderHistoryView(historyData || buildOfflineHistory());
      } else if (t.id === 'hist-inv-status') {
        invStatusFilter = t.value; renderHistoryView(historyData || buildOfflineHistory());
      } else if (t.id === 'hist-inv-sort') {
        invSort = t.value; renderHistoryView(historyData || buildOfflineHistory());
      }
    });

    // Pan, Zoom & Minimap drag
    const viewport = $('canvas-viewport');
    if (viewport) {
      viewport.addEventListener('mousedown', (ev) => {
        if (ev.target instanceof Element && ev.target.closest('#minimap-box')) return;
        if (ev.button !== 0) return;
        draggingCanvas = true;
        dragMoved = false;
        dragStartX = ev.clientX - panX;
        dragStartY = ev.clientY - panY;
        viewport.classList.add('dragging');
      });
      window.addEventListener('mousemove', (ev) => {
        if (!draggingCanvas) return;
        const nx = ev.clientX - dragStartX;
        const ny = ev.clientY - dragStartY;
        if (Math.abs(nx - panX) > 3 || Math.abs(ny - panY) > 3) dragMoved = true;
        panX = nx; panY = ny;
        applyTransform();
      });
      window.addEventListener('mouseup', () => {
        if (!draggingCanvas) return;
        draggingCanvas = false;
        viewport.classList.remove('dragging');
        setTimeout(() => { dragMoved = false; }, 0);
      });
      viewport.addEventListener('wheel', (ev) => {
        ev.preventDefault();
        const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? 120 : 1;
        const dx = ev.deltaX * unit;
        const dy = ev.deltaY * unit;

        if (!ev.ctrlKey && (ev.shiftKey || Math.abs(dx) > Math.abs(dy))) {
          const panDx = ev.shiftKey && dx === 0 ? dy : dx;
          const panDy = ev.shiftKey ? 0 : dy;
          panX -= Math.max(-80, Math.min(80, panDx)) * 0.75;
          panY -= Math.max(-80, Math.min(80, panDy)) * 0.75;
          applyTransform();
          return;
        }

        const clampedDy = Math.max(-50, Math.min(50, dy));
        if (clampedDy === 0) return;
        const sensitivity = ev.ctrlKey ? 0.0045 : 0.0015;
        const factor = Math.exp(-clampedDy * sensitivity);
        const next = Math.max(0.03, Math.min(2.5, scale * factor));
        const rect = viewport.getBoundingClientRect();
        const mx = ev.clientX - rect.left;
        const my = ev.clientY - rect.top;
        panX = mx - ((mx - panX) * next) / scale;
        panY = my - ((my - panY) * next) / scale;
        scale = next;
        applyTransform();
      }, { passive: false });
    }

    // Minimap click/drag pan
    let draggingMinimap = false;
    function panFromMinimapEvent(ev) {
      const mm = $('minimap-svg');
      const vp = $('canvas-viewport');
      const layout = getActiveGraphLayout();
      if (!mm || !vp || !layout || !layout.width || !layout.height) return;
      const rect = mm.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const s = Math.min(rect.width / layout.width, rect.height / layout.height);
      if (!Number.isFinite(s) || s <= 0) return;
      const ox = (rect.width - layout.width * s) / 2;
      const oy = (rect.height - layout.height * s) / 2;
      const gx = Math.max(0, Math.min(layout.width, (ev.clientX - rect.left - ox) / s));
      const gy = Math.max(0, Math.min(layout.height, (ev.clientY - rect.top - oy) / s));
      panX = vp.clientWidth / 2 - gx * scale;
      panY = vp.clientHeight / 2 - gy * scale;
      applyTransform();
    }
    const mmBox = $('minimap-box');
    if (mmBox) {
      mmBox.addEventListener('mousedown', (ev) => {
        if (ev.target instanceof Element && ev.target.closest('#minimap-toggle')) return;
        ev.stopPropagation();
        draggingMinimap = true;
        panFromMinimapEvent(ev);
      });
      window.addEventListener('mousemove', (ev) => { if (draggingMinimap) panFromMinimapEvent(ev); });
      window.addEventListener('mouseup', () => { draggingMinimap = false; });
    }

    // Resizable Inspector persisted in localStorage
    const resizer = $('inspector-resizer');
    const inspectorEl = $('inspector');
    if (inspectorEl) {
      try {
        const saved = Number(localStorage.getItem(STORAGE_KEY_INSPECTOR_W));
        if (Number.isFinite(saved) && saved >= 300 && saved <= 900) inspectorEl.style.width = saved + 'px';
      } catch {}
    }
    if (resizer && inspectorEl) {
      let resizing = false;
      resizer.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        resizing = true;
        inspectorEl.classList.remove('expanded');
        const expBtn = $('insp-expand-btn');
        if (expBtn) expBtn.textContent = 'Expand';
        resizer.classList.add('dragging');
      });
      window.addEventListener('mousemove', (ev) => {
        if (!resizing) return;
        const w = Math.max(300, Math.min(Math.floor(window.innerWidth * 0.72), window.innerWidth - ev.clientX));
        inspectorEl.style.width = w + 'px';
      });
      window.addEventListener('mouseup', () => {
        if (!resizing) return;
        resizing = false;
        resizer.classList.remove('dragging');
        try { localStorage.setItem(STORAGE_KEY_INSPECTOR_W, String(inspectorEl.offsetWidth)); } catch {}
      });
    }

    // Keyboard shortcuts
    document.addEventListener('keydown', (ev) => {
      const t = ev.target;
      if (t instanceof Element && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) {
        if (ev.key === 'Escape') t.blur();
        return;
      }
      if (ev.key === '/') {
        ev.preventDefault();
        const search = $('graph-search');
        if (search) search.focus();
      } else if (ev.key === 'f' || ev.key === 'F') {
        if (primaryView === 'graph' && focusedStage === 3) focusActiveNodes();
      } else if (ev.key === '1') {
        primaryView = 'graph'; renderHeaderAndRail(); renderWorkspaces(false);
      } else if (ev.key === '2') {
        primaryView = 'timeline'; renderHeaderAndRail(); renderWorkspaces(false);
      } else if (ev.key === '3') {
        primaryView = 'history'; renderHeaderAndRail(); renderWorkspaces(false);
      } else if (ev.key === 'Escape') {
        if (activeNowOpen) {
          activeNowOpen = false; renderHeaderAndRail(); renderActiveNowDrawer();
        } else if (selectedEntity && selectedEntity.crumbs && selectedEntity.crumbs.length > 1) {
          const parent = selectedEntity.crumbs[selectedEntity.crumbs.length - 2];
          void inspectEntity(parent.kind, parent.id, { tab: 'overview' });
        } else if (selectedEntity) {
          selectedEntity = null; inspectedDetail = null; inspectorLedgerError = ''; lastInspectedDetailJson = ''; renderInspector();
          if (primaryView === 'graph' && focusedStage === 3) applyGraphFilteringAndHighlight(getActiveGraphLayout());
        } else if (graphScope === 'unit-tasks') {
          ++unitLayoutReqSeq;
          graphScope = 'units'; scopedUnitId = null; scopedUnitLayout = null; hasFittedOnce = false;
          renderStage3Graph(true);
        }
      }
    });

    // ─── SSE Live Connection & Ticking Clocks ───────────────────────────────

    function setConnectionStatus(status) {
      connectionState = status;
      const pill = $('connection-pill');
      if (!pill) return;
      const runStatus = resolveClientRunStatus(current.snapshot);
      pill.classList.remove('pill-live', 'pill-watching', 'pill-reconnecting', 'pill-static');
      if (status === 'live') {
        const activeWatch = runStatus === 'running' || runStatus === 'waiting';
        pill.classList.add(activeWatch ? 'pill-live' : 'pill-watching');
        pill.innerHTML = (activeWatch ? '<span class="live-dot"></span>' : '') + '<span>LIVE</span>';
      } else if (status === 'reconnecting') {
        pill.classList.add('pill-reconnecting');
        pill.innerHTML = '<span>RECONNECTING…</span>';
      } else {
        pill.classList.add('pill-static');
        pill.innerHTML = '<span>STATIC SNAPSHOT</span>';
      }
    }

    function applyIncomingPayload(next, markLive) {
      const prevStage = current.snapshot.currentStage;
      const prevDataKey = snapshotDataKey(current.snapshot);
      current = next;
      snapshotReceivedAtMs = Date.now();
      const nextDataKey = snapshotDataKey(next.snapshot);
      const dataChanged = nextDataKey !== prevDataKey;

      if (prevStage < 5 && next.snapshot.currentStage >= 5 && !selectedEntity) {
        focusedStage = 5;
      } else if (prevStage < 4 && next.snapshot.currentStage >= 4 && !selectedEntity) {
        focusedStage = 4;
      } else if (prevStage < 3 && next.snapshot.currentStage >= 3 && focusedStage < 3 && !selectedEntity) {
        focusedStage = 3;
      }
      if (markLive) setConnectionStatus('live');
      renderHeaderAndRail();

      if (primaryView === 'graph' && focusedStage === 3 && graphScope === 'unit-tasks' && scopedUnitId) {
        const targetUnit = scopedUnitId;
        const seq = ++unitLayoutReqSeq;
        void fetch('/api/layout/unit/' + encodeURIComponent(targetUnit))
          .then((r) => r.ok ? r.json() : null)
          .then((l) => {
            if (seq !== unitLayoutReqSeq || graphScope !== 'unit-tasks' || scopedUnitId !== targetUnit) return;
            if (l) scopedUnitLayout = l;
            renderWorkspaces(false, { liveTick: true, dataChanged });
          })
          .catch(() => {
            if (seq !== unitLayoutReqSeq || graphScope !== 'unit-tasks' || scopedUnitId !== targetUnit) return;
            renderWorkspaces(false, { liveTick: true, dataChanged });
          });
      } else {
        renderWorkspaces(false, { liveTick: true, dataChanged });
      }

      if (selectedEntity && dataChanged) {
        void inspectEntity(selectedEntity.kind, selectedEntity.id, {
          silent: true,
          invocationId: selectedInvocationId || undefined,
        });
      }
    }

    function stopFallbackPolling() {
      if (pollTimer != null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    function pollSnapshotOnce() {
      if (!CONFIG.pollEndpoint || pollInFlight) return;
      pollInFlight = true;
      void fetch(CONFIG.pollEndpoint)
        .then((r) => r.ok ? r.json() : null)
        .then((next) => {
          if (next && next.snapshot) {
            applyIncomingPayload(next, !CONFIG.liveEndpoint || typeof EventSource === 'undefined');
          }
        })
        .catch(() => {})
        .finally(() => {
          pollInFlight = false;
        });
    }

    function startFallbackPolling() {
      if (!CONFIG.pollEndpoint || pollTimer != null) return;
      pollTimer = setInterval(pollSnapshotOnce, 3000);
    }

    if (CONFIG.liveEndpoint && typeof EventSource !== 'undefined') {
      const es = new EventSource(CONFIG.liveEndpoint);
      es.addEventListener('snapshot', (ev) => {
        try {
          const next = JSON.parse(ev.data);
          stopFallbackPolling();
          applyIncomingPayload(next, true);
        } catch {}
      });
      es.onopen = () => {
        stopFallbackPolling();
        setConnectionStatus('live');
      };
      es.onerror = () => {
        setConnectionStatus('reconnecting');
        startFallbackPolling();
      };
    } else if (CONFIG.pollEndpoint) {
      startFallbackPolling();
      pollSnapshotOnce();
    }

    function tickStage4LiveDurations() {
      const s = current.snapshot;
      const convView = focusedStage === 5 ? s && s.stage5 : s && s.stage4;
      if (!s || !convView || resolveClientRunStatus(s) !== 'running') return;
      const s4El = $('stage4-elapsed');
      if (s4El) s4El.textContent = fmtDuration(computeLiveStage4Elapsed(convView, 'running'));
      const now = Date.now();
      document.querySelectorAll('[data-live-started-at]').forEach((node) => {
        const startMs = Date.parse(node.getAttribute('data-live-started-at') || '');
        if (Number.isFinite(startMs)) node.textContent = fmtDuration(Math.max(0, now - startMs));
      });
    }

    // 1-second live ticking clocks
    if (isOnline()) {
      setInterval(() => {
        const s = current.snapshot;
        const rs = resolveClientRunStatus(s);
        if (rs === 'running') {
          const timeVal = $('kpi-active-time');
          if (timeVal) timeVal.textContent = fmtDuration(computeLiveActiveWallMs(s));
          tickStage4LiveDurations();
          document.querySelectorAll('.live-agent-clock[data-started-at]').forEach((el) => {
            const st = Date.parse(el.dataset.startedAt);
            if (Number.isFinite(st)) el.textContent = fmtCompact(Math.max(0, Date.now() - st));
          });
        }
      }, 1000);

      // 2-second live output polling while watching a running invocation
      setInterval(() => {
        if (!selectedEntity || inspectorTab !== 'output' || !inspectedDetail) return;
        const activeInv = (inspectedDetail.invocations || []).find((i) => i.id === (selectedInvocationId || inspectedDetail.selectedInvocationId));
        if (activeInv && activeInv.status === 'running') {
          void inspectEntity(selectedEntity.kind, selectedEntity.id, { silent: true, invocationId: activeInv.id });
        }
      }, 2000);
    }

    // Initial render
    renderHeaderAndRail();
    renderWorkspaces(true);
    renderInspector();
  })();
  `;
}
