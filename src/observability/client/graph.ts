import type { FlowGroup, FlowNode } from '../model.ts';
import { duration, money, plural, tone } from '../scene/format.ts';
import { block, type Point } from '../scene/layout.ts';
import { lineage, markGroup, markNode, markRoute, type Lineage, type Mark } from '../scene/lineage.ts';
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

// Below half size only titles are drawn, scaled by the power of two nearest the
// inverse zoom so they keep about their normal size on screen. Sizes change only
// at those steps, so a zoom gesture rarely redraws.
const detailed = 0.5;
function growth(k: number) {
  return k >= detailed ? 1 : 2 ** Math.round(Math.log2(1 / k));
}
// From this growth on, wires inside groups are drawn only on the selected chain.
const bare = 8;

// Average advance of a glyph of the UI font, in ems.
const glyph = 0.62;

interface Title { scale: number; text: string }
// A title of normal size `base`, enlarged up to `most` times but only as far as
// `room` allows, and never below normal size, where it is clipped instead.
function title(text: string, room: number, base: number, most: number): Title {
  const fit = room / (glyph * base * text.length);
  const scale = Math.max(1, Math.min(most, fit));
  return { scale, text: scale <= fit ? text : clip(text, Math.floor(room / (glyph * base))) };
}
// Scaled rather than resized, so the font and its halo stay in the stylesheet.
function scaled(cls: string, x: number, y: number, t: Title) {
  return `<text class="${cls}" transform="translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${t.scale.toFixed(3)})">${esc(t.text)}</text>`;
}
const marked = (mark: Mark | 'hot', dim = false) => `${mark ? ` ${mark}` : ''}${dim ? ' dim' : ''}`;

interface Part { shape: string; label: string }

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
  private labels: SVGGElement;
  private map: HTMLCanvasElement;
  private notice: HTMLElement;
  private view = { x: 0, y: 0, k: 1 };
  private scene: Scene = empty;
  private boxes: Box[] = [];
  private ctx!: Ctx;
  private look: Look = { selected: null, dim: () => false, toggles: false };
  private chain: Lineage | null = null;
  private drawn: (Box & { grow: number }) | null = null;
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
      + '<path d="M0 0L8 4L0 8z" class="ah"/></marker></defs><g class="world"><g class="back"></g><g class="wires"></g><g class="front"></g><g class="labels"></g></g>';
    this.root.append(this.svg);
    this.world = this.svg.querySelector('.world')!;
    this.back = this.svg.querySelector('.back')!;
    this.wires = this.svg.querySelector('.wires')!;
    this.front = this.svg.querySelector('.front')!;
    this.labels = this.svg.querySelector('.labels')!;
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
    this.chain = look.selected === null ? null : lineage(ctx.run.flow, look.selected);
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

  // Discrete changes redraw at once; panning and zooming coalesce into animation frames.
  private schedule(force = false) {
    const need = !this.drawn || this.drawn.grow !== growth(this.view.k) || this.leaving();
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
    const grow = growth(this.view.k);
    this.drawn = { ...area, grow };
    const hit = (x: number, y: number, w: number, h: number) =>
      x < area.right && x + w > area.left && y < area.bottom && y + h > area.top;

    let back = '';
    let labels = '';
    const add = (part: Part) => {
      back += part.shape;
      labels += part.label;
    };
    for (const l of this.scene.lots) if (!l.inner && hit(l.x, l.y, l.w, l.h)) back += this.lot(l, grow);
    for (const f of this.scene.frames) if (hit(f.x, f.y, f.w, f.h)) add(this.box(f, grow));
    for (const l of this.scene.lots) if (l.inner && hit(l.x, l.y, l.w, l.h)) back += this.lot(l, grow);
    // The chain is drawn last, over the wires it crosses.
    let wires = '';
    let chain = '';
    this.scene.wires.forEach((w, i) => {
      const b = this.boxes[i];
      if (b.left > area.right || b.right < area.left || b.top > area.bottom || b.bottom < area.top) return;
      const mark = this.chain ? markRoute(this.chain, w.from, w.to, w.inner ? this.ctx.nodes.get(w.from[0])?.group ?? '' : null) : '';
      if (mark === 'hot') chain += this.wire(w, mark);
      else if (!w.inner || grow < bare) wires += this.wire(w, mark);
    });
    let front = '';
    for (const p of this.scene.nodes) if (hit(p.x, p.y, p.w, p.h)) front += this.node(p, grow);
    this.back.innerHTML = back;
    this.wires.innerHTML = wires + chain;
    this.front.innerHTML = front;
    this.labels.innerHTML = labels;
    this.paintMap();
  }

  private wire(w: Wire, mark: Mark | 'hot') {
    if (w.points.length < 2) return '';
    const done = w.from.every(id => (this.ctx.nodes.get(id)?.state ?? this.ctx.groups.get(id)?.state) === 'done');
    return `<path class="w${w.inner ? ' in' : ''}${marked(mark)}${done ? '' : ' open'}" d="${path(w.points)}" marker-end="url(#arrow)"/>`;
  }

  // Off the chain only when every member is. The title grows only within the
  // block's header, so it never covers a member.
  private lot(l: Lot, grow: number) {
    const chain = this.chain;
    const off = chain !== null && l.members.every(id => (l.inner
      ? markNode(chain, id, this.ctx.nodes.get(id)?.group ?? '')
      : markGroup(chain, id, true)) === 'fade');
    const n = l.members.length;
    const t = title(`${n} siblings`, l.w - 2 * block.pad, 11, Math.min(grow, (block.head - 6) / 11));
    return `<g class="lot${off ? ' fade' : ''}"><title>${esc(`${n} ${l.inner ? 'steps' : 'groups'} with the same prerequisites and dependents`)}</title>`
      + `<rect class="lr" x="${l.x.toFixed(1)}" y="${l.y.toFixed(1)}" width="${l.w.toFixed(1)}" height="${l.h.toFixed(1)}" rx="10"/>`
      + `${scaled('lt', l.x + block.pad, l.y + block.head - 7, t)}</g>`;
  }

  private stats(item: { usage: { cost: { total: number | null } }; state: string; started: number | null; ended: number | null }) {
    const span = wall(this.ctx, item);
    return [span === null ? null : duration(span), item.usage.cost.total === null ? null : money(item.usage.cost.total)].filter(Boolean).join(' · ');
  }

  private box(f: Frame, grow: number): Part {
    const g = f.group;
    const mark = marked(this.chain ? markGroup(this.chain, g.id, f.open) : '', this.look.dim(g));
    const open = `<g class="f s-${g.state}${f.open ? ' open' : ''}${mark}" data-k="group" data-id="${esc(g.id)}" transform="translate(${f.x.toFixed(1)} ${f.y.toFixed(1)})">`
      + `<title>${esc(`${g.label} · ${g.state} · ${g.done}/${g.total} done · ${plural(g.attempts.length, 'attempt')}, ${plural(g.retries, 'retry', 'retries')}`)}</title>`
      + `<rect class="fr" width="${f.w}" height="${f.h}" rx="12"/>`;
    const track = f.w - 28;
    const fill = g.total ? track * g.done / g.total : g.state === 'done' ? track : 0;
    const chevron = this.look.toggles && g.total
      ? `<g class="tg" data-k="toggle" data-id="${esc(g.id)}"><rect x="${f.w - 34}" y="8" width="24" height="22" rx="5"/><text x="${f.w - 22}" y="24" text-anchor="middle">${f.open ? '▾' : '▸'}</text></g>`
      : '';
    if (f.open) {
      const header = `${open}<rect class="fh" width="${f.w}" height="${size.head}" rx="12"/>`;
      const progress = `<rect class="pt" x="14" y="${size.head - 4}" width="${f.w - 28}" height="3" rx="1.5"/>`
        + `<rect class="pf" x="14" y="${size.head - 4}" width="${(f.w - 28) * (g.total ? g.done / g.total : 0)}" height="3" rx="1.5"/>${chevron}</g>`;
      if (grow > 1) {
        // Drawn above the nodes, which the enlarged title overlaps.
        const t = title(g.label, f.w - 28 - (chevron ? 34 : 0), 13, Math.min(grow, f.h * 0.5 / 13));
        return { shape: header + progress, label: scaled(`ft lab${mark}`, f.x + 14, f.y + 10 + 13 * t.scale * 0.8, t) };
      }
      const retries = g.retries ? ` · ↻${g.retries}` : '';
      return {
        shape: `${header}<text class="ft" x="14" y="24">${esc(clip(g.label, 40))}</text>`
          + `<text class="fs" x="${f.w - 44}" y="24" text-anchor="end">${esc(`${g.done}/${g.total}${retries}${this.stats(g) ? ` · ${this.stats(g)}` : ''}`)}</text>${progress}`,
        label: '',
      };
    }
    const bar = `<rect class="bar" width="6" height="${f.h}" rx="3"/>`;
    if (grow > 1) {
      const t = title(g.label, f.w - 28 - (chevron ? 30 : 0), 13, Math.min(grow, f.h * 0.5 / 13));
      return {
        shape: `${open}${bar}${scaled('ft', 16, (f.h - 12) / 2 + 13 * t.scale * 0.36, t)}`
          + `<rect class="pt" x="16" y="${f.h - 18}" width="${track - 4}" height="6" rx="3"/><rect class="pf" x="16" y="${f.h - 18}" width="${Math.max(0, fill - 4)}" height="6" rx="3"/>${chevron}</g>`,
        label: '',
      };
    }
    return {
      shape: `${open}${bar}<text class="ft" x="16" y="26">${esc(clip(g.label, 22))}</text>`
        + `<text class="st" x="${f.w - (chevron ? 42 : 12)}" y="26" text-anchor="end">${esc(g.state)}</text>`
        + `<text class="fs" x="16" y="45">${esc(clip(g.caption || (g.kind === 'stage' ? `stage ${g.stage}` : ''), 34))}</text>`
        + `<rect class="pt" x="16" y="56" width="${track - 4}" height="6" rx="3"/><rect class="pf" x="16" y="56" width="${Math.max(0, fill - 4)}" height="6" rx="3"/>`
        + `<text class="fs" x="16" y="82">${esc(`${g.done}/${g.total} steps${g.retries ? ` · ↻${g.retries}` : ''}`)}</text>`
        + `<text class="fs" x="${f.w - 12}" y="82" text-anchor="end">${esc(this.stats(g))}</text>${chevron}</g>`,
      label: '',
    };
  }

  private node(p: Placed, grow: number) {
    const n = p.node;
    const cls = `n s-${n.state}${marked(this.chain ? markNode(this.chain, n.id, n.group) : '', this.look.dim(n))}`;
    const out = `<g class="${cls}" data-k="node" data-id="${esc(n.id)}" transform="translate(${p.x.toFixed(1)} ${p.y.toFixed(1)})">`
      + `<title>${esc(`${n.label} · ${n.state}${n.outcome ? ` (${n.outcome})` : ''} · ${plural(n.attempts.length, 'attempt')}, ${plural(n.retries, 'retry', 'retries')}${n.fanout ? `, ${plural(n.fanout, 'repair package')}` : ''}`)}</title>`
      + `<rect class="card" width="${p.w}" height="${p.h}" rx="8"/><rect class="bar" width="5" height="${p.h}" rx="2.5"/>`;
    if (grow > 1) {
      const t = title(n.label, p.w - 22, 12.5, Math.min(grow, p.h * 0.6 / 12.5));
      return `${out}${scaled('nt', 14, p.h / 2 + 12.5 * t.scale * 0.36, t)}</g>`;
    }
    const badges = (n.retries ? `<tspan class="b-retry">↻${n.retries}</tspan>` : '') + (n.fanout ? `<tspan class="b-fan"> ⑂${n.fanout}</tspan>` : '');
    const shown = n.attempts.slice(-maxDots);
    let dots = '';
    shown.forEach((id, i) => {
      const a = this.ctx.attempts.get(id);
      const t = a ? tone(a.outcome ?? (running(this.ctx, a) ? null : 'interrupted')) : 'warn';
      dots += `<circle class="d t-${t}" cx="${16 + i * 10}" cy="${p.h - 10}" r="3.4"/>`;
    });
    if (n.attempts.length > maxDots) dots += `<text class="fs" x="${16 + shown.length * 10}" y="${p.h - 7}">+${n.attempts.length - maxDots}</text>`;
    const meta = this.stats(n);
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
