import type { FlowGroup, FlowNode } from '../model.ts';
import { duration, money, plural, tone } from '../scene/format.ts';
import { block, type Point } from '../scene/layout.ts';
import { empty, size, type Frame, type Lot, type Placed, type Scene, type Wire } from '../scene/scene.ts';
import { running, wall, type Ctx } from './context.ts';
import { clip, esc } from './dom.ts';

export interface Host {
  pick(id: string, kind: 'node' | 'group'): void;
  clear(): void;
  toggle(id: string): void;
}

export interface Look {
  selected: string | null;
  // True for items the filter hides from emphasis.
  dim(item: FlowNode | FlowGroup): boolean;
  // Open frames can be collapsed only where the view lets them open.
  toggles: boolean;
}

interface Box { left: number; top: number; right: number; bottom: number }

function bounds(boxes: readonly Box[]): Box {
  const out = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  for (const b of boxes) {
    out.left = Math.min(out.left, b.left);
    out.top = Math.min(out.top, b.top);
    out.right = Math.max(out.right, b.right);
    out.bottom = Math.max(out.bottom, b.bottom);
  }
  return out;
}

const maxDots = 8;
const minZoom = 0.04;
const maxZoom = 1.6;

const corner = 6;

// The routed polyline, with each bend rounded.
function path(points: readonly Point[]) {
  const at = (p: Point) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
  let d = `M${at(points[0])}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [a, b, c] = [points[i - 1], points[i], points[i + 1]];
    const into = Math.hypot(b.x - a.x, b.y - a.y);
    const out = Math.hypot(c.x - b.x, c.y - b.y);
    const r = Math.min(corner, into / 2, out / 2);
    if (!r) continue;
    d += `L${at({ x: b.x - (b.x - a.x) / into * r, y: b.y - (b.y - a.y) / into * r })}`
      + `Q${at(b)} ${at({ x: b.x + (c.x - b.x) / out * r, y: b.y + (c.y - b.y) / out * r })}`;
  }
  return `${d}L${at(points.at(-1)!)}`;
}

export class Graph {
  readonly root: HTMLElement;
  private svg: SVGSVGElement;
  private world: SVGGElement;
  private back: SVGGElement;
  private wires: SVGGElement;
  private front: SVGGElement;
  private map: HTMLCanvasElement;
  private notice: HTMLElement;
  private view = { x: 0, y: 0, k: 1 };
  private scene: Scene = empty;
  private boxes: Box[] = [];
  private ctx!: Ctx;
  private look: Look = { selected: null, dim: () => false, toggles: false };
  private drawn: (Box & { lod: number }) | null = null;
  private raf = 0;
  private settle = 0;
  private colors = new Map<string, string>();
  private fitted = false;
  private host: Host;

  constructor(host: Host) {
    this.host = host;
    const ns = 'http://www.w3.org/2000/svg';
    this.root = document.createElement('div');
    this.root.className = 'graph';
    this.root.tabIndex = 0;
    this.svg = document.createElementNS(ns, 'svg');
    this.svg.setAttribute('role', 'img');
    this.svg.setAttribute('aria-label', 'Migration graph');
    this.svg.innerHTML = '<defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">'
      + '<path d="M0 0L8 4L0 8z" class="ah"/></marker></defs><g class="world"><g class="back"></g><g class="wires"></g><g class="front"></g></g>';
    this.root.append(this.svg);
    this.world = this.svg.querySelector('.world')!;
    this.back = this.svg.querySelector('.back')!;
    this.wires = this.svg.querySelector('.wires')!;
    this.front = this.svg.querySelector('.front')!;
    this.map = document.createElement('canvas');
    this.map.className = 'minimap';
    this.map.width = 200;
    this.map.height = 130;
    this.map.setAttribute('aria-hidden', 'true');
    this.root.append(this.map);
    this.notice = document.createElement('div');
    this.notice.className = 'notice';
    this.notice.setAttribute('role', 'status');
    this.root.append(this.notice);
    this.listen();
    new ResizeObserver(() => { this.schedule(); }).observe(this.root);
  }

  show(scene: Scene, ctx: Ctx, look: Look) {
    this.scene = scene;
    this.ctx = ctx;
    this.look = look;
    this.boxes = scene.wires.map(w => bounds(w.points.map(p => ({ left: p.x, top: p.y, right: p.x, bottom: p.y }))));
    this.colors.clear();
    const style = getComputedStyle(this.root);
    for (const name of ['done', 'running', 'failed', 'interrupted', 'ready', 'waiting', 'accent', 'line', 'fg']) {
      this.colors.set(name, style.getPropertyValue(`--${name}`).trim() || '#888');
    }
    if (!this.fitted && this.root.clientWidth) {
      this.fit();
      this.fitted = true;
    }
    this.schedule(true);
  }

  // A new layout is being computed; the current scene stays until it arrives.
  busy(on: boolean) {
    this.notice.className = `notice${on ? ' busy' : ''}`;
    this.notice.textContent = on ? 'Laying out…' : '';
  }

  fail(message: string) {
    this.notice.className = 'notice error';
    this.notice.textContent = `The graph could not be laid out: ${message}`;
  }

  // Forget the camera so the next scene is fitted, for example after switching views.
  reset() {
    this.fitted = false;
  }

  fit(ids?: readonly string[]) {
    const parts = ids ? this.scene.frames.filter(f => ids.includes(f.group.id)) : this.scene.frames;
    if (!parts.length) return;
    this.region(bounds(parts.map(f => ({ left: f.x, top: f.y, right: f.x + f.w, bottom: f.y + f.h }))));
  }

  center(id: string) {
    const frame = this.scene.frames.find(f => f.group.id === id);
    const placed = this.scene.nodes.find(n => n.node.id === id);
    const at = frame ?? placed;
    if (!at) return;
    const { clientWidth: w, clientHeight: h } = this.root;
    const k = Math.min(Math.max(this.view.k, 0.7), 1);
    this.view = { k, x: w / 2 - (at.x + at.w / 2) * k, y: h / 2 - (at.y + at.h / 2) * k };
    this.apply();
    this.schedule(true);
  }

  zoom(factor: number) {
    this.zoomAt(factor, this.root.clientWidth / 2, this.root.clientHeight / 2);
  }

  private region(box: Box) {
    const { clientWidth: w, clientHeight: h } = this.root;
    const pad = 48;
    const k = Math.min(1, Math.max(minZoom, Math.min((w - 2 * pad) / Math.max(1, box.right - box.left), (h - 2 * pad) / Math.max(1, box.bottom - box.top))));
    this.view = { k, x: (w - (box.right - box.left) * k) / 2 - box.left * k, y: (h - (box.bottom - box.top) * k) / 2 - box.top * k };
    this.apply();
    this.schedule(true);
  }

  private apply() {
    const { x, y, k } = this.view;
    this.world.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${k.toFixed(4)})`);
    this.paintMap();
  }

  private visible(): Box {
    const { x, y, k } = this.view;
    return { left: -x / k, top: -y / k, right: (this.root.clientWidth - x) / k, bottom: (this.root.clientHeight - y) / k };
  }

  private zoomAt(factor: number, cx: number, cy: number) {
    const { x, y, k } = this.view;
    const next = Math.min(maxZoom, Math.max(minZoom, k * factor));
    this.view = { k: next, x: cx - (cx - x) / k * next, y: cy - (cy - y) / k * next };
    this.apply();
    this.schedule();
  }

  private lod() {
    return this.view.k < 0.22 ? 0 : this.view.k < 0.5 ? 1 : 2;
  }

  // Discrete changes redraw at once; panning and zooming coalesce into animation frames.
  private schedule(force = false) {
    const need = !this.drawn || this.drawn.lod !== this.lod() || this.leaving();
    if (force) {
      cancelAnimationFrame(this.raf);
      clearTimeout(this.settle);
      this.draw();
      return;
    }
    if (need) {
      cancelAnimationFrame(this.raf);
      this.raf = requestAnimationFrame(() => { this.draw(); });
    }
    clearTimeout(this.settle);
    if (!need) this.settle = window.setTimeout(() => { this.raf = requestAnimationFrame(() => { this.draw(); }); }, 160);
  }

  private leaving() {
    if (!this.drawn) return true;
    const v = this.visible();
    const mx = (v.right - v.left) * 0.2;
    const my = (v.bottom - v.top) * 0.2;
    return v.left < this.drawn.left + mx || v.right > this.drawn.right - mx || v.top < this.drawn.top + my || v.bottom > this.drawn.bottom - my;
  }

  private draw() {
    if (!this.ctx) return;
    const v = this.visible();
    const mx = (v.right - v.left) * 0.75;
    const my = (v.bottom - v.top) * 0.75;
    const area = { left: v.left - mx, top: v.top - my, right: v.right + mx, bottom: v.bottom + my };
    const lod = this.lod();
    this.drawn = { ...area, lod };
    const hit = (x: number, y: number, w: number, h: number) =>
      x < area.right && x + w > area.left && y < area.bottom && y + h > area.top;
    const { selected } = this.look;

    let back = '';
    for (const l of this.scene.lots) if (!l.inner && hit(l.x, l.y, l.w, l.h)) back += this.lot(l, lod);
    for (const f of this.scene.frames) if (hit(f.x, f.y, f.w, f.h)) back += this.box(f, lod);
    for (const l of this.scene.lots) if (l.inner && hit(l.x, l.y, l.w, l.h)) back += this.lot(l, lod);
    let wires = '';
    this.scene.wires.forEach((w, i) => {
      const b = this.boxes[i];
      if (b.left > area.right || b.right < area.left || b.top > area.bottom || b.bottom < area.top) return;
      const hot = selected !== null && (w.to.includes(selected) || w.from.includes(selected));
      if (lod === 0 && w.inner && !hot) return;
      wires += this.wire(w, hot);
    });
    let front = '';
    for (const p of this.scene.nodes) if (hit(p.x, p.y, p.w, p.h)) front += this.node(p, lod);
    this.back.innerHTML = back;
    this.wires.innerHTML = wires;
    this.front.innerHTML = front;
    this.paintMap();
  }

  private wire(w: Wire, hot: boolean) {
    if (w.points.length < 2) return '';
    const done = w.from.every(id => (this.ctx.nodes.get(id)?.state ?? this.ctx.groups.get(id)?.state) === 'done');
    return `<path class="w${w.inner ? ' in' : ''}${hot ? ' hot' : ''}${done ? '' : ' open'}" d="${path(w.points)}" marker-end="url(#arrow)"/>`;
  }

  private lot(l: Lot, lod: number) {
    const n = l.members.length;
    return `<g class="lot"><title>${esc(`${n} ${l.inner ? 'steps' : 'groups'} with the same prerequisites and dependents`)}</title>`
      + `<rect class="lr" x="${l.x.toFixed(1)}" y="${l.y.toFixed(1)}" width="${l.w.toFixed(1)}" height="${l.h.toFixed(1)}" rx="10"/>`
      + (lod ? `<text class="lt" x="${(l.x + block.pad).toFixed(1)}" y="${(l.y + block.head - 8).toFixed(1)}">${n} siblings</text>` : '') + '</g>';
  }

  private stats(item: { usage: { cost: { total: number | null } }; state: string; started: number | null; ended: number | null }) {
    const span = wall(this.ctx, item);
    return [span === null ? null : duration(span), item.usage.cost.total === null ? null : money(item.usage.cost.total)].filter(Boolean).join(' · ');
  }

  private box(f: Frame, lod: number) {
    const g = f.group;
    const cls = `f s-${g.state}${f.open ? ' open' : ''}${g.id === this.look.selected ? ' sel' : ''}${this.look.dim(g) ? ' dim' : ''}`;
    const open = `<g class="${cls}" data-k="group" data-id="${esc(g.id)}" transform="translate(${f.x.toFixed(1)} ${f.y.toFixed(1)})">`
      + `<title>${esc(`${g.label} · ${g.state} · ${g.done}/${g.total} done · ${plural(g.attempts.length, 'attempt')}, ${plural(g.retries, 'retry', 'retries')}`)}</title>`
      + `<rect class="fr" width="${f.w}" height="${f.h}" rx="12"/>`;
    const track = f.w - 28;
    const fill = g.total ? track * g.done / g.total : g.state === 'done' ? track : 0;
    if (lod === 0) return `${open}</g>`;
    const chevron = this.look.toggles && g.total
      ? `<g class="tg" data-k="toggle" data-id="${esc(g.id)}"><rect x="${f.w - 34}" y="8" width="24" height="22" rx="5"/><text x="${f.w - 22}" y="24" text-anchor="middle">${f.open ? '▾' : '▸'}</text></g>`
      : '';
    const label = clip(g.label, f.open ? 40 : 22);
    if (f.open) {
      const retries = g.retries ? ` · ↻${g.retries}` : '';
      return `${open}<rect class="fh" width="${f.w}" height="${size.head}" rx="12"/>`
        + `<text class="ft" x="14" y="24">${esc(label)}</text>`
        + `<text class="fs" x="${f.w - 44}" y="24" text-anchor="end">${esc(`${g.done}/${g.total}${retries}${this.stats(g) ? ` · ${this.stats(g)}` : ''}`)}</text>`
        + `<rect class="pt" x="14" y="${size.head - 4}" width="${f.w - 28}" height="3" rx="1.5"/>`
        + `<rect class="pf" x="14" y="${size.head - 4}" width="${(f.w - 28) * (g.total ? g.done / g.total : 0)}" height="3" rx="1.5"/>${chevron}</g>`;
    }
    return `${open}<rect class="bar" width="6" height="${f.h}" rx="3"/>`
      + `<text class="ft" x="16" y="26">${esc(label)}</text>`
      + `<text class="st" x="${f.w - (chevron ? 42 : 12)}" y="26" text-anchor="end">${esc(g.state)}</text>`
      + `<text class="fs" x="16" y="45">${esc(clip(g.caption || (g.kind === 'stage' ? `stage ${g.stage}` : ''), 34))}</text>`
      + `<rect class="pt" x="16" y="56" width="${track - 4}" height="6" rx="3"/><rect class="pf" x="16" y="56" width="${Math.max(0, fill - 4)}" height="6" rx="3"/>`
      + `<text class="fs" x="16" y="82">${esc(`${g.done}/${g.total} steps${g.retries ? ` · ↻${g.retries}` : ''}`)}</text>`
      + `<text class="fs" x="${f.w - 12}" y="82" text-anchor="end">${esc(this.stats(g))}</text>${chevron}</g>`;
  }

  private node(p: Placed, lod: number) {
    const n = p.node;
    const cls = `n s-${n.state}${n.id === this.look.selected ? ' sel' : ''}${this.look.dim(n) ? ' dim' : ''}`;
    const out = `<g class="${cls}" data-k="node" data-id="${esc(n.id)}" transform="translate(${p.x.toFixed(1)} ${p.y.toFixed(1)})">`
      + `<title>${esc(`${n.label} · ${n.state}${n.outcome ? ` (${n.outcome})` : ''} · ${plural(n.attempts.length, 'attempt')}, ${plural(n.retries, 'retry', 'retries')}${n.fanout ? `, ${plural(n.fanout, 'repair package')}` : ''}`)}</title>`
      + `<rect class="card" width="${p.w}" height="${p.h}" rx="8"/><rect class="bar" width="5" height="${p.h}" rx="2.5"/>`;
    if (lod === 0) return `${out}</g>`;
    const badges = (n.retries ? `<tspan class="b-retry">↻${n.retries}</tspan>` : '') + (n.fanout ? `<tspan class="b-fan"> ⑂${n.fanout}</tspan>` : '');
    let dots = '';
    if (lod === 2) {
      const shown = n.attempts.slice(-maxDots);
      shown.forEach((id, i) => {
        const a = this.ctx.attempts.get(id);
        const t = a ? tone(a.outcome ?? (running(this.ctx, a) ? null : 'interrupted')) : 'warn';
        dots += `<circle class="d t-${t}" cx="${16 + i * 10}" cy="${p.h - 10}" r="3.4"/>`;
      });
      if (n.attempts.length > maxDots) dots += `<text class="fs" x="${16 + shown.length * 10}" y="${p.h - 7}">+${n.attempts.length - maxDots}</text>`;
    }
    const meta = lod === 2 ? this.stats(n) : '';
    return `${out}<text class="nt" x="14" y="20">${esc(clip(n.label, 21))}</text>`
      + (badges ? `<text class="nb" x="${p.w - 8}" y="20" text-anchor="end">${badges}</text>` : '')
      + `<text class="fs" x="14" y="35">${esc(clip(n.caption || n.outcome || n.state, 30))}</text>`
      + dots + (meta ? `<text class="fs" x="${p.w - 8}" y="${p.h - 7}" text-anchor="end">${esc(meta)}</text>` : '') + '</g>';
  }

  private paintMap() {
    const c = this.map.getContext('2d');
    if (!c || !this.scene.width) return;
    const { width: w, height: h } = this.map;
    c.clearRect(0, 0, w, h);
    const s = Math.min((w - 8) / this.scene.width, (h - 8) / this.scene.height);
    const ox = (w - this.scene.width * s) / 2;
    const oy = (h - this.scene.height * s) / 2;
    const color = (state: string) => this.colors.get(state) ?? '#888';
    for (const f of this.scene.frames) {
      c.globalAlpha = f.open ? 0.35 : 0.9;
      c.fillStyle = color(f.group.state);
      c.fillRect(ox + f.x * s, oy + f.y * s, Math.max(1, f.w * s), Math.max(1, f.h * s));
    }
    c.globalAlpha = 1;
    for (const p of this.scene.nodes) {
      c.fillStyle = color(p.node.state);
      c.fillRect(ox + p.x * s, oy + p.y * s, Math.max(1, p.w * s), Math.max(1, p.h * s));
    }
    const v = this.visible();
    c.strokeStyle = color('accent');
    c.lineWidth = 1.5;
    c.strokeRect(ox + v.left * s, oy + v.top * s, (v.right - v.left) * s, (v.bottom - v.top) * s);
    this.map.dataset.scale = String(s);
    this.map.dataset.ox = String(ox);
    this.map.dataset.oy = String(oy);
  }

  private listen() {
    let drag: { x: number; y: number; moved: boolean; target: Element | null } | null = null;
    this.svg.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      drag = { x: e.clientX, y: e.clientY, moved: false, target: (e.target as Element).closest('[data-id]') };
      this.svg.setPointerCapture(e.pointerId);
    });
    this.svg.addEventListener('pointermove', e => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      drag.x = e.clientX;
      drag.y = e.clientY;
      this.view.x += dx;
      this.view.y += dy;
      this.root.classList.add('panning');
      this.apply();
      this.schedule();
    });
    let last = { id: '', at: 0 };
    const release = (e: PointerEvent, cancelled: boolean) => {
      const was = drag;
      drag = null;
      this.root.classList.remove('panning');
      if (this.svg.hasPointerCapture(e.pointerId)) this.svg.releasePointerCapture(e.pointerId);
      if (!was || was.moved || cancelled) return;
      const id = was.target?.getAttribute('data-id');
      const kind = was.target?.getAttribute('data-k');
      if (!id || !kind) this.host.clear();
      else if (kind === 'toggle') this.host.toggle(id);
      else if (kind === 'group' && last.id === id && e.timeStamp - last.at < 400) {
        last = { id: '', at: 0 };
        this.host.toggle(id);
      } else {
        // Pointer capture retargets click and dblclick to the svg, so a double pick is detected here.
        last = { id: kind === 'group' ? id : '', at: e.timeStamp };
        this.host.pick(id, kind === 'group' ? 'group' : 'node');
      }
    };
    this.svg.addEventListener('pointerup', e => { release(e, false); });
    this.svg.addEventListener('pointercancel', e => { release(e, true); });
    this.svg.addEventListener('wheel', e => {
      e.preventDefault();
      const rect = this.root.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) {
        this.zoomAt(Math.exp(-e.deltaY * 0.012), e.clientX - rect.left, e.clientY - rect.top);
      } else {
        this.view.x -= e.deltaX;
        this.view.y -= e.deltaY;
        this.apply();
        this.schedule();
      }
    }, { passive: false });
    this.root.addEventListener('keydown', e => {
      const step = 80;
      const moves: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
      if (e.key in moves) {
        this.view.x += moves[e.key][0];
        this.view.y += moves[e.key][1];
        this.apply();
        this.schedule();
      } else if (e.key === '+' || e.key === '=') this.zoom(1.25);
      else if (e.key === '-') this.zoom(0.8);
      else if (e.key === '0') this.fit();
      else return;
      e.preventDefault();
    });
    const jump = (e: PointerEvent) => {
      const s = Number(this.map.dataset.scale);
      if (!s) return;
      const rect = this.map.getBoundingClientRect();
      const wx = ((e.clientX - rect.left) * (this.map.width / rect.width) - Number(this.map.dataset.ox)) / s;
      const wy = ((e.clientY - rect.top) * (this.map.height / rect.height) - Number(this.map.dataset.oy)) / s;
      const { k } = this.view;
      this.view = { k, x: this.root.clientWidth / 2 - wx * k, y: this.root.clientHeight / 2 - wy * k };
      this.apply();
      this.schedule();
    };
    this.map.addEventListener('pointerdown', e => {
      e.stopPropagation();
      this.map.setPointerCapture(e.pointerId);
      jump(e);
    });
    this.map.addEventListener('pointermove', e => { if (this.map.hasPointerCapture(e.pointerId)) jump(e); });
  }
}
