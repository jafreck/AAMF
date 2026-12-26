import type { StepKind } from '../../policy/observations.ts';
import type { FlowGroup, FlowNode } from '../model.ts';
import { duration, money, plural, tone, type Tone } from '../scene/format.ts';
import { end, gateStatus, ordinals, running, sessionState, type Ctx } from './context.ts';
import type { Look } from './graph-types.ts';
import { clip } from './text.ts';

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | null | undefined> = {},
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    element.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children) {
    if (child !== null && child !== undefined) element.append(child);
  }
  return element;
}

export interface TimelineHost {
  pick(id: string): void;
}

interface Span { from: number; to: number; open: boolean; tone: Tone; attempt: number; outcome: string; ordinal: string; stepKind: StepKind }
interface Row {
  id: string;
  kind: 'header' | 'session' | 'group' | 'node';
  label: string;
  note: string;
  state: string;
  spans: Span[];
  item: FlowNode | FlowGroup | null;
  tip?: string[];
  marked?: boolean;
}

const tones: Record<ReturnType<typeof sessionState>, Tone> = { done: 'ok', running: 'run', failed: 'bad', interrupted: 'warn', unknown: 'warn' };

const rowHeight = 24;
const axisHeight = 30;
const gutter = 250;
const tail = 18;
const steps = [1, 2, 5, 10, 30, 60, 120, 300, 600, 1800, 3600, 7200, 21600, 43200, 86400].map(s => s * 1000);

export class Timeline {
  readonly root: HTMLElement;
  private scroller: HTMLElement;
  private sizer: HTMLElement;
  private canvas: HTMLCanvasElement;
  private tip: HTMLElement;
  private host: TimelineHost;
  private ctx!: Ctx;
  private look: Look = { selected: null, dim: () => false, toggles: false };
  private rows: Row[] = [];
  private visible: Row[] = [];
  private collapsed = new Set<string>();
  private colors = new Map<string, string>();
  private t0 = 0;
  private tMax = 0;
  private tMin = 0;
  private k = 1;
  private fitted = false;
  private raf = 0;

  constructor(host: TimelineHost) {
    this.host = host;
    this.canvas = h('canvas', { class: 'tl-canvas' });
    this.sizer = h('div', { class: 'tl-sizer' });
    this.tip = h('div', { class: 'tip', hidden: true });
    this.scroller = h('div', { class: 'tl-scroll' }, this.sizer, this.canvas);
    this.root = h('div', { class: 'timeline-view' }, this.scroller, this.tip);
    this.listen();
    new ResizeObserver(() => {
      if (this.fitted && this.root.clientWidth) {
        const fit = this.fitScale();
        if (this.k < fit) this.k = fit;
        this.t0 = this.clampT0(this.t0);
      }
      this.schedule();
    }).observe(this.root);
  }

  show(ctx: Ctx, look: Look) {
    this.ctx = ctx;
    this.look = look;
    this.rows = this.build(ctx);
    const colors = getComputedStyle(this.root);
    for (const name of ['done', 'running', 'failed', 'interrupted', 'ready', 'waiting', 'accent', 'line', 'fg', 'muted', 'bg', 'panel', 'panel2']) {
      this.colors.set(name, colors.getPropertyValue(`--${name}`).trim() || '#888');
    }
    let min = Infinity;
    let max = -Infinity;
    for (const row of this.rows) for (const s of row.spans) { min = Math.min(min, s.from); max = Math.max(max, s.to); }
    this.tMin = Number.isFinite(min) ? min : 0;
    this.tMax = Number.isFinite(max) && max > this.tMin ? max : this.tMin + 1000;
    if (!this.fitted && this.root.clientWidth) this.fit();
    this.refilter();
    this.schedule();
  }

  reset() {
    this.fitted = false;
  }

  private fitScale() {
    return Math.max(100, this.root.clientWidth - gutter - 16) / (this.tMax - this.tMin);
  }

  private clampT0(value: number) {
    const span = Math.max(100, this.root.clientWidth - gutter - 16) / this.k;
    const maxT0 = Math.max(this.tMin, this.tMax - span);
    return Math.min(maxT0, Math.max(this.tMin, value));
  }

  fit() {
    this.k = this.fitScale();
    this.t0 = this.tMin;
    this.fitted = true;
    this.schedule();
  }

  zoom(factor: number) {
    const plot = this.root.clientWidth - gutter;
    this.zoomAt(gutter + plot / 2, factor);
  }

  center(id: string) {
    const index = this.visible.findIndex(r => r.id === id);
    if (index < 0) return;
    const y = index * rowHeight;
    const view = this.scroller.clientHeight - axisHeight;
    if (y < this.scroller.scrollTop || y + rowHeight > this.scroller.scrollTop + view) {
      this.scroller.scrollTop = Math.max(0, y - view / 2);
    }
    const row = this.visible[index];
    const span = row.spans.at(0);
    if (span && this.xOf(span.to) < gutter || span && this.xOf(span.from) > this.root.clientWidth) {
      this.t0 = this.clampT0(span.from - 0.1 * (this.root.clientWidth - gutter) / this.k);
    }
    this.schedule();
  }

  private build(c: Ctx): Row[] {
    const spans = (ids: readonly number[]): Span[] => {
      const labels = ordinals(c, ids);
      return ids.flatMap((id, i) => {
        const a = c.attempts.get(id);
        if (!a) return [];
        const outcome = a.outcome ?? (running(c, a) ? 'open' : 'interrupted');
        const to = end(c, a);
        return [{ from: a.started, to: to === null ? a.started : Math.max(to, a.started), open: to === null,
          tone: tone(a.outcome ?? (running(c, a) ? null : 'interrupted')), attempt: id, outcome,
          ordinal: labels[i].note ? `${labels[i].label} (${labels[i].note})` : labels[i].label,
          stepKind: labels[i].kind }];
      });
    };
    const extent = (g: FlowGroup): Span[] => {
      if (g.started === null) return [];
      let to = g.started;
      let open = false;
      for (const id of g.attempts) {
        const a = c.attempts.get(id);
        if (!a) continue;
        const last = end(c, a);
        if (last === null) open = true;
        to = Math.max(to, last ?? a.started);
      }
      const state = g.state === 'done' ? 'accepted' : g.state === 'failed' ? 'failed' : g.state === 'running' ? null : 'interrupted';
      return [{ from: g.started, to, open: open && g.state !== 'running', tone: tone(state), attempt: 0, outcome: g.state, ordinal: '', stepKind: 'agent' }];
    };
    const rows = this.sessions(c);
    const members = Map.groupBy(c.run.flow.nodes, n => n.group);
    const groups = [...c.run.flow.groups].sort((a, b) => (a.started ?? Infinity) - (b.started ?? Infinity));
    for (const g of groups) {
      rows.push({ id: g.id, kind: 'group', label: g.label, note: `${g.done}/${g.total}`, state: g.state, spans: extent(g), item: g });
      if (this.collapsed.has(g.id)) continue;
      const nodes = [...members.get(g.id) ?? []].filter(n => n.attempts.length)
        .sort((a, b) => (a.started ?? Infinity) - (b.started ?? Infinity));
      for (const n of nodes) {
        rows.push({ id: n.id, kind: 'node', label: n.label, note: this.note(n.usage.cost.total, n.started, n.ended, c, n.state),
          state: n.state, spans: spans(n.attempts), item: n });
      }
    }
    return rows;
  }

  private sessions(c: Ctx): Row[] {
    const sessions = c.run.sessions;
    if (!sessions.length) return [];
    const own = Map.groupBy(c.run.attempts, a => a.session);
    const cost = new Map(c.run.bySession.map(u => [u.key, u.cost.total]));
    const began = Map.groupBy(c.run.invalidations, i => i.session);
    const kept = (generation: number) => {
      const units = c.run.retained.filter(r => r.generation === generation).length;
      const tasks = c.run.retainedTasks.filter(r => r.generation === generation).length;
      return units || tasks ? ` · kept ${plural(units, 'unit')}, ${plural(tasks, 'task')}` : '';
    };
    const rows = sessions.map((s, i): Row => {
      const state = sessionState(c, s);
      const attempts = own.get(s.id) ?? [];
      let to = s.ended ?? s.started;
      if (s.ended === null) for (const a of attempts) to = Math.max(to, end(c, a) ?? a.started);
      const generations = began.get(s.id) ?? [];
      const span: Span = { from: s.started, to, open: s.ended === null, tone: tones[state], attempt: 0, outcome: s.outcome ?? state, ordinal: '', stepKind: 'agent' };
      return {
        id: `session:${s.id}`, kind: 'session',
        label: `session ${i + 1}${generations.length ? ` → gen ${generations.map(g => g.generation).join(', ')}` : ''}`,
        note: this.note(cost.get(s.id) ?? null, s.started, s.ended, c, state), state, spans: [span], item: null, marked: generations.length > 0,
        tip: [`${s.id.slice(0, 8)} · ${plural(attempts.length, 'attempt')}`,
          ...generations.map(g => `generation ${g.generation}: ${g.kind} to ${g.boundary}${g.selected ? ` (${g.selected})` : ''}${kept(g.generation)}`)],
      };
    });
    const last = rows.at(-1)!;
    const header: Row = { id: 'sessions', kind: 'header', label: 'Sessions', note: plural(sessions.length, 'session'), state: last.state,
      spans: [{ ...last.spans[0], from: sessions[0].started, to: Math.max(...rows.map(r => r.spans[0].to)) }], item: null };
    return this.collapsed.has(header.id) ? [header] : [header, ...rows];
  }

  private note(cost: number | null, started: number | null, ended: number | null, c: Ctx, state: string) {
    const span = started === null ? null : (ended ?? (state === 'running' ? c.now : null));
    return [span === null || started === null ? null : duration(span - started), cost === null ? null : money(cost)].filter(Boolean).join(' · ');
  }

  private refilter() {
    this.visible = this.rows;
    this.sizer.style.height = `${this.visible.length * rowHeight + axisHeight}px`;
  }

  private xOf(t: number) {
    return gutter + (t - this.t0) * this.k;
  }

  private schedule() {
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => { this.draw(); });
  }

  private zoomAt(x: number, factor: number) {
    const t = this.t0 + (x - gutter) / this.k;
    const fit = this.fitScale();
    this.k = Math.min(fit * 20000, Math.max(fit, this.k * factor));
    this.t0 = this.clampT0(t - (x - gutter) / this.k);
    this.schedule();
  }

  private listen() {
    this.scroller.addEventListener('scroll', () => { this.schedule(); }, { passive: true });
    this.canvas.addEventListener('wheel', event => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        this.zoomAt(event.offsetX, Math.exp(-event.deltaY * 0.01));
      } else if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        event.preventDefault();
        this.t0 = this.clampT0(this.t0 + (event.shiftKey ? event.deltaY : event.deltaX) / this.k);
        this.schedule();
      }
    }, { passive: false });
    let drag: { x: number; t0: number; moved: boolean } | null = null;
    this.canvas.addEventListener('pointerdown', event => {
      if (event.offsetX < gutter) return;
      drag = { x: event.clientX, t0: this.t0, moved: false };
      this.canvas.setPointerCapture(event.pointerId);
    });
    this.canvas.addEventListener('pointermove', event => {
      if (drag) {
        const dx = event.clientX - drag.x;
        if (Math.abs(dx) > 3) drag.moved = true;
        if (drag.moved) {
          this.t0 = this.clampT0(drag.t0 - dx / this.k);
          this.canvas.classList.add('panning');
          this.tip.hidden = true;
          this.schedule();
        }
        return;
      }
      this.hover(event);
    });
    const finish = (event: PointerEvent) => {
      const moved = drag?.moved ?? false;
      drag = null;
      this.canvas.classList.remove('panning');
      if (!moved) this.click(event);
    };
    this.canvas.addEventListener('pointerup', finish);
    this.canvas.addEventListener('pointercancel', () => { drag = null; this.canvas.classList.remove('panning'); });
    this.canvas.addEventListener('pointerleave', () => { this.tip.hidden = true; });
  }

  private at(event: MouseEvent) {
    const y = event.offsetY - axisHeight + this.scroller.scrollTop;
    if (event.offsetY < axisHeight || y < 0) return null;
    const row = this.visible[Math.floor(y / rowHeight)];
    if (!row) return null;
    const t = this.t0 + (event.offsetX - gutter) / this.k;
    const slack = 3 / this.k;
    const span = event.offsetX < gutter ? undefined : row.spans.findLast(s => t >= s.from - slack && t <= s.to + slack + (s.open ? tail / this.k : 0));
    return { row, span, x: event.offsetX };
  }

  private click(event: MouseEvent) {
    const hit = this.at(event);
    if (!hit) return;
    if (hit.row.kind === 'header' || hit.row.kind === 'group' && hit.x < 22) {
      if (this.collapsed.has(hit.row.id)) this.collapsed.delete(hit.row.id);
      else this.collapsed.add(hit.row.id);
      this.rows = this.build(this.ctx);
      this.refilter();
      this.schedule();
      return;
    }
    this.host.pick(hit.row.id);
  }

  private hover(event: PointerEvent) {
    const hit = this.at(event);
    this.canvas.style.cursor = hit ? 'pointer' : 'default';
    if (!hit) { this.tip.hidden = true; return; }
    const lines = [hit.row.label, [hit.row.state, hit.row.note].filter(Boolean).join(' · '), ...hit.row.tip ?? []];
    if (hit.span && hit.span.attempt) {
      const a = this.ctx.attempts.get(hit.span.attempt);
      lines.push(`${hit.span.ordinal} · ${hit.span.stepKind} · #${hit.span.attempt} · ${hit.span.outcome} · ${hit.span.open ? 'end not recorded' : duration(hit.span.to - hit.span.from)}`);
      if (a) lines.push(`${a.name} · ${a.session.slice(0, 8)}`);
      const gateList = this.ctx.gates.get(hit.span.attempt) ?? [];
      if (gateList.length) {
        const verifications = new Set(gateList.map(g => g.verification));
        if (verifications.size > 1) {
          for (const [id, group] of Map.groupBy(gateList, g => g.verification)) {
            lines.push(`v${id}: ${group.map(g => `${g.name}: ${gateStatus(g).label}`).join(' · ')}`);
          }
        } else {
          lines.push(gateList.map(g => `${g.name}: ${gateStatus(g).label}`).join(' · '));
        }
      }
    }
    this.tip.replaceChildren(...lines.filter(Boolean).map((text, i) => h(i === 0 ? 'strong' : 'div', {}, text)));
    this.tip.hidden = false;
    const box = this.root.getBoundingClientRect();
    this.tip.style.left = `${Math.min(event.clientX - box.left + 14, box.width - 280)}px`;
    this.tip.style.top = `${event.clientY - box.top + 16}px`;
  }

  private color(name: string) {
    return this.colors.get(name) ?? '#888';
  }

  private fill(value: Tone) {
    return this.color({ ok: 'done', bad: 'failed', warn: 'interrupted', run: 'running' }[value]);
  }

  private draw() {
    const width = this.scroller.clientWidth;
    const height = this.scroller.clientHeight;
    if (!width || !height) return;
    const ratio = window.devicePixelRatio || 1;
    if (this.canvas.width !== Math.round(width * ratio) || this.canvas.height !== Math.round(height * ratio)) {
      this.canvas.width = Math.round(width * ratio);
      this.canvas.height = Math.round(height * ratio);
      this.canvas.style.width = `${width}px`;
      this.canvas.style.height = `${height}px`;
    }
    const g = this.canvas.getContext('2d')!;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, width, height);
    g.font = '12px system-ui, sans-serif';
    g.textBaseline = 'middle';
    const top = this.scroller.scrollTop;
    const first = Math.max(0, Math.floor(top / rowHeight));
    const last = Math.min(this.visible.length - 1, Math.ceil((top + height) / rowHeight));
    const plotRight = width;
    this.grid(g, height);
    for (let i = first; i <= last; i++) {
      const row = this.visible[i];
      const y = axisHeight + i * rowHeight - top;
      const dim = row.item !== null && this.look.dim(row.item);
      g.globalAlpha = dim ? 0.28 : 1;
      const selected = this.look.selected === row.id;
      const folds = row.kind === 'group' || row.kind === 'header';
      if (folds) {
        g.fillStyle = this.color('panel2');
        g.fillRect(0, y, width, rowHeight);
      } else if (i % 2) {
        g.fillStyle = this.color('panel');
        g.globalAlpha = dim ? 0.15 : 0.5;
        g.fillRect(0, y, width, rowHeight);
        g.globalAlpha = dim ? 0.28 : 1;
      }
      if (selected) {
        g.strokeStyle = this.color('accent');
        g.lineWidth = 1.5;
        g.strokeRect(0.75, y + 0.75, width - 1.5, rowHeight - 1.5);
      }
      for (const s of row.spans) {
        const x1 = Math.max(gutter, this.xOf(s.from));
        const x2 = Math.min(plotRight, this.xOf(s.to));
        if (x2 < gutter || x1 > plotRight) continue;
        const w = Math.max(2, x2 - x1);
        g.fillStyle = this.fill(s.tone);
        if (s.open) {
          g.strokeStyle = this.fill(s.tone);
          g.lineWidth = 1.5;
          g.setLineDash([2, 3]);
          g.beginPath();
          g.moveTo(x1 + w, y + rowHeight / 2);
          g.lineTo(Math.min(plotRight, x1 + w + tail), y + rowHeight / 2);
          g.stroke();
          g.setLineDash([]);
        }
        if (folds) {
          g.globalAlpha = (dim ? 0.28 : 1) * 0.5;
          g.fillRect(x1, y + 9, w, 6);
        } else if (s.stepKind === 'deterministic') {
          g.fillStyle = this.color('bg');
          g.fillRect(x1, y + 6, w, rowHeight - 12);
          g.strokeStyle = this.fill(s.tone);
          g.lineWidth = 1.5;
          g.strokeRect(x1 + 0.75, y + 6.75, Math.max(1, w - 1.5), rowHeight - 13.5);
        } else {
          g.fillRect(x1, y + 5, w, rowHeight - 10);
          g.fillStyle = this.color('bg');
          g.globalAlpha = 0.9;
          g.fillRect(x2 > x1 + 4 ? x2 - 1 : x1, y + 5, 1, rowHeight - 10);
          if (row.marked && this.xOf(s.from) >= gutter) {
            g.fillStyle = this.color('accent');
            g.globalAlpha = 1;
            g.fillRect(x1, y + 2, 3, rowHeight - 4);
          }
        }
        g.globalAlpha = dim ? 0.28 : 1;
      }
      g.save();
      g.beginPath();
      g.rect(0, y, gutter - 6, rowHeight);
      g.clip();
      g.fillStyle = this.color('bg');
      g.globalAlpha = 0.92;
      g.fillRect(0, y, gutter - 6, rowHeight);
      g.globalAlpha = dim ? 0.28 : 1;
      if (folds) {
        g.fillStyle = this.color('muted');
        g.fillText(this.collapsed.has(row.id) ? '▸' : '▾', 7, y + rowHeight / 2);
      }
      g.fillStyle = this.color(row.state === 'done' || row.state === 'running' || row.state === 'failed' || row.state === 'interrupted' || row.state === 'ready' ? row.state : 'waiting');
      g.beginPath();
      g.arc(folds ? 28 : 18, y + rowHeight / 2, 3.5, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = this.color('fg');
      g.font = `${folds ? '600 ' : ''}12px system-ui, sans-serif`;
      const retried = row.kind === 'node' && (row.item as FlowNode).retries > 0 ? ` ↻${(row.item as FlowNode).retries}` : '';
      g.fillText(clip(row.label + retried, 24), folds ? 38 : 28, y + rowHeight / 2);
      g.fillStyle = this.color('muted');
      g.font = '11px system-ui, sans-serif';
      g.textAlign = 'right';
      g.fillText(row.note, gutter - 12, y + rowHeight / 2);
      g.textAlign = 'left';
      g.restore();
      g.globalAlpha = 1;
    }
    this.axis(g, width);
  }

  private ticks() {
    const target = 90 / this.k;
    const step = steps.find(s => s >= target) ?? steps.at(-1)!;
    const result: number[] = [];
    const from = Math.max(this.tMin, Math.floor((this.t0 - this.tMin) / step) * step + this.tMin);
    const to = this.t0 + (this.scroller.clientWidth - gutter) / this.k;
    for (let t = from; t <= to; t += step) if (this.xOf(t) >= gutter) result.push(t);
    return result;
  }

  private grid(g: CanvasRenderingContext2D, height: number) {
    g.strokeStyle = this.color('line');
    g.globalAlpha = 0.5;
    g.lineWidth = 1;
    g.beginPath();
    for (const t of this.ticks()) {
      const x = Math.round(this.xOf(t)) + 0.5;
      g.moveTo(x, axisHeight);
      g.lineTo(x, height);
    }
    g.stroke();
    g.globalAlpha = 1;
  }

  private axis(g: CanvasRenderingContext2D, width: number) {
    g.fillStyle = this.color('bg');
    g.fillRect(0, 0, width, axisHeight);
    g.strokeStyle = this.color('line');
    g.beginPath();
    g.moveTo(0, axisHeight - 0.5);
    g.lineTo(width, axisHeight - 0.5);
    g.stroke();
    g.fillStyle = this.color('muted');
    g.font = '11px system-ui, sans-serif';
    g.textBaseline = 'middle';
    g.fillText('Elapsed since the run started', 12, axisHeight / 2);
    for (const t of this.ticks()) {
      const x = this.xOf(t);
      g.fillText(`+${duration(t - this.tMin)}`, x + 4, axisHeight / 2);
      g.beginPath();
      g.moveTo(Math.round(x) + 0.5, axisHeight - 6);
      g.lineTo(Math.round(x) + 0.5, axisHeight);
      g.stroke();
    }
  }
}
