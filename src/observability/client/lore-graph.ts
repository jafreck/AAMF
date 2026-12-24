import type { Point } from '../scene/layout.ts';
import type {
  LoreFileNode, LoreIndexScene, LoreMappingScene, LoreModel, LoreMode, LoreModuleFrame, LoreUnitSummary,
  PlacedLoreEdge, PlacedLoreFile, PlacedLoreModule, PlacedMappingSource, PlacedMappingTask,
  PlacedMappingUnit, PlacedMappingWire,
} from '../scene/lore.ts';
import { mergeBounds } from '../scene/viewport.ts';
import { clip, esc } from './dom.ts';
import { Viewport } from './viewport.ts';

export interface LoreHost {
  pick(id: string): void;
  clear(): void;
}

export interface LoreLook {
  selected: string | null;
  dimFile(file: LoreFileNode): boolean;
  dimUnit(unitId: string): boolean;
  dimTask(task: LoreUnitSummary['tasks'][number], unitId: string): boolean;
  edgeVisible(kinds: readonly string[], cycle: boolean, broken: boolean): boolean;
  mappingWireVisible(kind: PlacedMappingWire['kind']): boolean;
}

const corner = 6;

function orthoPath(points: readonly Point[]) {
  if (points.length < 2) return '';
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

function cubicPath(points: readonly Point[]) {
  if (points.length !== 4) return orthoPath(points);
  const at = (p: Point) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
  return `M${at(points[0])} C${at(points[1])} ${at(points[2])} ${at(points[3])}`;
}

export class LoreGraph {
  readonly root: HTMLElement;
  private svg: SVGSVGElement;
  private world: SVGGElement;
  private back: SVGGElement;
  private wires: SVGGElement;
  private front: SVGGElement;
  private map: HTMLCanvasElement;
  private notice: HTMLElement;
  private viewport: Viewport;
  private mode: LoreMode = 'index';
  private model: LoreModel | null = null;
  private indexScene: LoreIndexScene | null = null;
  private mappingScene: LoreMappingScene | null = null;
  private look: LoreLook = {
    selected: null,
    dimFile: () => false,
    dimUnit: () => false,
    dimTask: () => false,
    edgeVisible: () => true,
    mappingWireVisible: () => true,
  };
  private colors = new Map<string, string>();
  private colorTheme = '';
  private fittedKey = '';
  private host: LoreHost;

  constructor(host: LoreHost) {
    this.host = host;
    const ns = 'http://www.w3.org/2000/svg';
    this.root = document.createElement('div');
    this.root.className = 'graph lore-graph';
    this.root.tabIndex = 0;
    this.svg = document.createElementNS(ns, 'svg');
    this.svg.setAttribute('role', 'img');
    this.svg.setAttribute('aria-label', 'Lore source graph');
    this.svg.innerHTML = '<defs>'
      + '<marker id="lore-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6.5" markerHeight="6.5" orient="auto">'
      + '<path d="M0 0L8 4L0 8z" class="ah"/></marker>'
      + '<marker id="lore-arrow-cycle" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6.5" markerHeight="6.5" orient="auto">'
      + '<path d="M0 0L8 4L0 8z" class="ah-cycle"/></marker>'
      + '<marker id="lore-arrow-break" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6.5" markerHeight="6.5" orient="auto">'
      + '<path d="M0 0L8 4L0 8z" class="ah-break"/></marker>'
      + '</defs><g class="world"><g class="back"></g><g class="wires"></g><g class="front"></g></g>';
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
    this.viewport = new Viewport(this.root, this.svg, this.world, {
      onChange: () => { this.paintMap(); },
      onClick: target => {
        const id = target?.getAttribute('data-id');
        if (id) this.host.pick(id);
        else this.host.clear();
      },
      onFit: () => { this.fit(); },
    });
    this.viewport.bindMinimap(this.map);
    new ResizeObserver(() => { this.paintMap(); }).observe(this.root);
  }

  busy(on: boolean) {
    this.notice.className = `notice${on ? ' busy' : ''}`;
    this.notice.textContent = on ? 'Laying out Lore graph…' : '';
  }

  empty(message: string) {
    this.model = null;
    this.indexScene = null;
    this.mappingScene = null;
    this.back.innerHTML = '';
    this.wires.innerHTML = '';
    this.front.innerHTML = '';
    this.notice.className = 'notice shown';
    this.notice.textContent = message;
    this.paintMap();
  }

  fail(message: string) {
    this.notice.className = 'notice error';
    this.notice.textContent = `The Lore graph could not be laid out: ${message}`;
  }

  reset() {
    this.fittedKey = '';
  }

  showIndex(model: LoreModel, scene: LoreIndexScene, look: LoreLook, fitKey: string) {
    this.mode = 'index';
    this.model = model;
    this.indexScene = scene;
    this.mappingScene = null;
    this.look = look;
    this.notice.className = 'notice';
    this.notice.textContent = '';
    this.readColors();
    this.drawIndex(scene);
    if (this.fittedKey !== fitKey && this.root.clientWidth) {
      this.fit();
      this.fittedKey = fitKey;
    } else {
      this.paintMap();
    }
  }

  showMapping(model: LoreModel, scene: LoreMappingScene, look: LoreLook, fitKey: string) {
    this.mode = 'mapping';
    this.model = model;
    this.indexScene = null;
    this.mappingScene = scene;
    this.look = look;
    this.notice.className = 'notice';
    this.notice.textContent = '';
    this.readColors();
    this.drawMapping(scene);
    if (this.fittedKey !== fitKey && this.root.clientWidth) {
      this.fit();
      this.fittedKey = fitKey;
    } else {
      this.paintMap();
    }
  }

  fit() {
    const active = this.mode === 'index' ? this.indexScene : this.mappingScene;
    if (!active || !this.root.clientWidth) return;
    if (this.mode === 'index' && this.indexScene?.modules.length) {
      this.viewport.fit(mergeBounds(this.indexScene.modules.map(m => ({ left: m.x, top: m.y, right: m.x + m.w, bottom: m.y + m.h }))));
    } else if (active.width > 0 && active.height > 0) {
      this.viewport.fit({ left: 0, top: 0, right: active.width, bottom: active.height });
    }
  }

  center(id: string) {
    if (this.mode === 'index' && this.indexScene) {
      const target = this.indexScene.files.find(f => f.file.id === id)
        ?? this.indexScene.modules.find(m => m.module.id === id);
      if (target) this.viewport.center({ left: target.x, top: target.y, right: target.x + target.w, bottom: target.y + target.h });
      return;
    }
    if (this.mode === 'mapping' && this.mappingScene) {
      const target = this.mappingScene.sources.find(s => s.file.id === id)
        ?? this.mappingScene.units.find(u => u.unit.nodeId === id)
        ?? this.mappingScene.tasks.find(t => t.task.nodeId === id)
        ?? this.mappingScene.modules.find(m => m.module.id === id);
      if (target) this.viewport.center({ left: target.x, top: target.y, right: target.x + target.w, bottom: target.y + target.h });
    }
  }

  zoom(factor: number) {
    this.viewport.zoom(factor);
  }

  private readColors() {
    const theme = typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    if (this.colorTheme === theme && this.colors.size) return;
    this.colorTheme = theme;
    this.colors.clear();
    const style = getComputedStyle(this.root);
    for (const name of ['done', 'running', 'failed', 'interrupted', 'ready', 'waiting', 'accent', 'line', 'fg', 'muted']) {
      this.colors.set(name, style.getPropertyValue(`--${name}`).trim() || '#888');
    }
  }

  private drawIndex(scene: LoreIndexScene) {
    const selected = this.look.selected;
    const selectedFiles = new Set<string>();
    const neighbors = new Set<string>();
    if (selected && this.model) {
      if (selected.startsWith('lore:mod:')) {
        const mod = this.model.modules.find(item => item.id === selected);
        for (const file of mod?.files ?? []) selectedFiles.add(`lore:file:${file}`);
      } else if (selected.startsWith('lore:file:')) {
        selectedFiles.add(selected);
      }
      for (const edge of this.model.edges) {
        if (selectedFiles.has(edge.from)) neighbors.add(edge.to);
        if (selectedFiles.has(edge.to)) neighbors.add(edge.from);
      }
    }
    const back = scene.modules.map(m => this.moduleBox(m, scene.files)).join('');
    const wires = scene.edges.map(e => this.indexWire(e, selectedFiles)).join('');
    const front = scene.files.map(f => this.fileCard(f, selected, selectedFiles, neighbors)).join('');
    this.back.innerHTML = back;
    this.wires.innerHTML = wires;
    this.front.innerHTML = front;
  }

  private moduleBox(placed: PlacedLoreModule, files: readonly PlacedLoreFile[]) {
    const m: LoreModuleFrame = placed.module;
    const isSel = this.look.selected === m.id;
    const members = files.filter(item => item.file.moduleId === m.moduleId);
    const dim = members.length > 0 && members.every(item => this.look.dimFile(item.file));
    const cls = `lm${m.inCycle ? ' cycle' : ''}${isSel ? ' sel' : ''}${dim ? ' dim' : ''}`;
    const meta = [
      `${m.files.length} file${m.files.length === 1 ? '' : 's'}`,
      m.totalLines ? `${m.totalLines}L` : null,
      m.inCycle ? 'cycle' : null,
    ].filter(Boolean).join(' · ');
    return `<g class="${cls}" data-id="${esc(m.id)}" transform="translate(${placed.x.toFixed(1)} ${placed.y.toFixed(1)})">`
      + `<title>${esc(`${m.label} · ${meta}`)}</title>`
      + `<rect class="lmr" width="${placed.w.toFixed(1)}" height="${placed.h.toFixed(1)}" rx="10"/>`
      + `<rect class="lmh" width="${placed.w.toFixed(1)}" height="32" rx="10"/>`
      + `<text class="ft" x="12" y="21">${esc(clip(m.label, 18))}</text>`
      + `<text class="fs" x="${(placed.w - 12).toFixed(1)}" y="21" text-anchor="end">${esc(meta)}</text></g>`;
  }

  private fileCard(placed: PlacedLoreFile, selected: string | null, selectedFiles: ReadonlySet<string>, neighbors: ReadonlySet<string>) {
    const f = placed.file;
    const isSel = selected === f.id;
    const isLin = selectedFiles.has(f.id) && !isSel || neighbors.has(f.id);
    const dim = this.look.dimFile(f);
    const fade = selected !== null && !isSel && !isLin;
    const cls = `lf${f.inCycle ? ' cycle' : ''}${f.entryPoint ? ' entry' : ''}${isSel ? ' sel' : ''}${isLin ? ' lin' : ''}${dim || fade ? ' dim' : ''}`;
    const unitBadge = f.unitIds.length > 1 ? `${f.unitIds.length} units` : f.unitId;
    const badges = [
      f.entryPoint ? 'entry' : null,
      f.unresolved ? `?${f.unresolved}` : null,
      unitBadge,
    ].filter(Boolean).join(' · ');
    const meta = `${f.lines}L · ${f.declarations} decl`;
    return `<g class="${cls}" data-id="${esc(f.id)}" transform="translate(${placed.x.toFixed(1)} ${placed.y.toFixed(1)})">`
      + `<title>${esc(`${f.file} · ${meta}${f.unresolved ? ` · ${f.unresolved} unresolved` : ''}${f.unitIds.length ? ` · unit${f.unitIds.length > 1 ? 's' : ''} ${f.unitIds.join(', ')}` : ''}`)}</title>`
      + `<rect class="lfr" width="${placed.w.toFixed(1)}" height="${placed.h.toFixed(1)}" rx="8"/>`
      + `<rect class="bar" width="4" height="${placed.h.toFixed(1)}" rx="2"/>`
      + `<text class="nt" x="12" y="20">${esc(clip(f.label, 22))}</text>`
      + `<text class="fs" x="12" y="36">${esc(clip(f.dir || meta, 20))}</text>`
      + `<text class="fs lf-badge" x="${(placed.w - 8).toFixed(1)}" y="36" text-anchor="end">${esc(clip(badges || meta, 16))}</text></g>`;
  }

  private indexWire(placed: PlacedLoreEdge, selectedFiles: ReadonlySet<string>) {
    const { edge } = placed;
    if (!this.look.edgeVisible(edge.kinds, edge.cycle, edge.broken)) return '';
    const d = orthoPath(placed.points);
    if (!d) return '';
    const hasSel = selectedFiles.size > 0;
    const isHot = hasSel && (selectedFiles.has(edge.from) || selectedFiles.has(edge.to));
    const fade = hasSel && !isHot;
    const onlyType = edge.kinds.length === 1 && edge.kinds[0] === 'type';
    const marker = edge.broken ? 'lore-arrow-break' : edge.cycle ? 'lore-arrow-cycle' : 'lore-arrow';
    const cls = `lw${onlyType ? ' type' : ''}${edge.cycle ? ' cycle' : ''}${edge.broken ? ' broken' : ''}${isHot ? ' hot' : ''}${fade ? ' fade' : ''}`;
    const names = edge.seams.slice(0, 6).map(seam => `${seam.kind} ${seam.name}`).join(', ');
    return `<path class="${cls}" d="${d}" marker-end="url(#${marker})">`
      + `<title>${esc(`${edge.fromFile} → ${edge.toFile}: ${names}${edge.seams.length > 6 ? ` +${edge.seams.length - 6}` : ''}`)}</title></path>`;
  }

  private drawMapping(scene: LoreMappingScene) {
    const selected = this.look.selected;
    const linkedNodes = new Set<string>();
    const linkedWires = new Set<string>();
    if (selected) {
      linkedNodes.add(selected);
      if (selected.startsWith('lore:mod:')) {
        const mod = scene.modules.find(item => item.module.id === selected);
        const modFiles = new Set((mod?.module.files ?? []).map(file => `lore:file:${file}`));
        for (const id of modFiles) linkedNodes.add(id);
        for (const wire of scene.wires) {
          if (modFiles.has(wire.from)) {
            linkedWires.add(wire.id);
            linkedNodes.add(wire.to);
          }
        }
        for (const wire of scene.wires) {
          if (wire.kind === 'task' && linkedNodes.has(wire.from)) {
            linkedWires.add(wire.id);
            linkedNodes.add(wire.to);
          }
        }
      } else if (selected.startsWith('unit:')) {
        for (const wire of scene.wires) {
          if (wire.from === selected || wire.to === selected) {
            linkedWires.add(wire.id);
            linkedNodes.add(wire.from);
            linkedNodes.add(wire.to);
          }
        }
      } else if (selected.startsWith('task:')) {
        const parentUnit = scene.tasks.find(t => t.task.nodeId === selected)?.unitId;
        if (parentUnit) {
          const unitNode = `unit:${parentUnit}`;
          linkedNodes.add(unitNode);
          for (const wire of scene.wires) {
            if (wire.kind === 'task' && wire.to === selected) {
              linkedWires.add(wire.id);
            } else if (wire.to === unitNode && wire.kind !== 'seam-break') {
              linkedWires.add(wire.id);
              linkedNodes.add(wire.from);
            }
          }
        }
      } else {
        for (const wire of scene.wires) {
          if (wire.from === selected || wire.to === selected) {
            linkedWires.add(wire.id);
            linkedNodes.add(wire.from);
            linkedNodes.add(wire.to);
          }
        }
      }
    }
    const back = scene.modules.map(m => this.mappingModule(m, scene.sources, selected, linkedNodes)).join('');
    const wires = scene.wires.map(w => this.mappingWire(w, selected, linkedWires)).join('');
    const sources = scene.sources.map(s => this.mappingSource(s, selected, linkedNodes)).join('');
    const units = scene.units.map(u => this.mappingUnit(u, selected, linkedNodes)).join('');
    const tasks = scene.tasks.map(t => this.mappingTask(t, selected, linkedNodes)).join('');
    this.back.innerHTML = back;
    this.wires.innerHTML = wires;
    this.front.innerHTML = sources + units + tasks;
  }

  private mappingModule(
    placed: PlacedLoreModule,
    sources: readonly PlacedMappingSource[],
    selected: string | null,
    linked: ReadonlySet<string>,
  ) {
    const m = placed.module;
    const isSel = selected === m.id;
    const members = sources.filter(item => item.file.moduleId === m.moduleId);
    const dim = members.length > 0 && members.every(item => this.look.dimFile(item.file));
    const fade = selected !== null && !isSel && !members.some(item => linked.has(item.file.id));
    const cls = `lm${m.inCycle ? ' cycle' : ''}${isSel ? ' sel' : ''}${dim || fade ? ' dim' : ''}`;
    return `<g class="${cls}" data-id="${esc(m.id)}" transform="translate(${placed.x.toFixed(1)} ${placed.y.toFixed(1)})">`
      + `<rect class="lmr" width="${placed.w.toFixed(1)}" height="${placed.h.toFixed(1)}" rx="10"/>`
      + `<rect class="lmh" width="${placed.w.toFixed(1)}" height="32" rx="10"/>`
      + `<text class="ft" x="12" y="21">${esc(clip(m.label, 18))}</text>`
      + `<text class="fs" x="${(placed.w - 12).toFixed(1)}" y="21" text-anchor="end">${esc(`${m.files.length} files`)}</text></g>`;
  }

  private mappingSource(placed: PlacedMappingSource, selected: string | null, linked: ReadonlySet<string>) {
    const { file, mapping } = placed;
    const isSel = selected === file.id;
    const fade = selected !== null && !linked.has(file.id);
    const dim = this.look.dimFile(file);
    const split = mapping.ownerships.length > 0 || mapping.unitIds.length > 1;
    const cls = `lf${split ? ' split' : ''}${mapping.brokenSeams ? ' broken' : ''}${isSel ? ' sel' : ''}${dim || fade ? ' dim' : ''}`;
    const note = split
      ? (mapping.unitIds.length > 1 ? `${mapping.unitIds.length} units` : 'symbol ownership')
      : mapping.mappedPath ?? file.unitId ?? 'unmapped';
    return `<g class="${cls}" data-id="${esc(file.id)}" transform="translate(${placed.x.toFixed(1)} ${placed.y.toFixed(1)})">`
      + `<title>${esc(`${file.file} → ${mapping.targetPaths.join(', ') || 'unmapped'}`)}</title>`
      + `<rect class="lfr" width="${placed.w.toFixed(1)}" height="${placed.h.toFixed(1)}" rx="8"/>`
      + `<rect class="bar" width="4" height="${placed.h.toFixed(1)}" rx="2"/>`
      + `<text class="nt" x="12" y="20">${esc(clip(file.label, 22))}</text>`
      + `<text class="fs" x="12" y="36">${esc(clip(note, 28))}</text></g>`;
  }

  private mappingUnit(placed: PlacedMappingUnit, selected: string | null, linked: ReadonlySet<string>) {
    const { unit } = placed;
    const isSel = selected === unit.nodeId;
    const fade = selected !== null && !linked.has(unit.nodeId);
    const dim = this.look.dimUnit(unit.id);
    const state = unit.published || unit.retained ? 'done' : 'ready';
    const cls = `f s-${state}${isSel ? ' sel' : ''}${dim || fade ? ' dim' : ''}`;
    const meta = `${unit.sources.length} src · ${unit.tasks.length} task${unit.tasks.length === 1 ? '' : 's'}`
      + (unit.brokenCount ? ` · ⚠${unit.brokenCount}` : '');
    return `<g class="${cls}" data-id="${esc(unit.nodeId)}" transform="translate(${placed.x.toFixed(1)} ${placed.y.toFixed(1)})">`
      + `<title>${esc(`Unit ${unit.id} · ${unit.root} · ${meta}`)}</title>`
      + `<rect class="fr" width="${placed.w.toFixed(1)}" height="${placed.h.toFixed(1)}" rx="10"/>`
      + `<rect class="bar" width="6" height="${placed.h.toFixed(1)}" rx="3"/>`
      + `<text class="ft" x="14" y="24">${esc(clip(unit.id, 22))}</text>`
      + `<text class="fs" x="14" y="42">${esc(clip(unit.root, 26))}</text>`
      + `<text class="fs" x="${(placed.w - 10).toFixed(1)}" y="56" text-anchor="end">${esc(meta)}</text></g>`;
  }

  private mappingTask(placed: PlacedMappingTask, selected: string | null, linked: ReadonlySet<string>) {
    const { task, unitId } = placed;
    const isSel = selected === task.nodeId;
    const fade = selected !== null && !linked.has(task.nodeId);
    const dim = this.look.dimTask(task, unitId);
    const cls = `n s-${task.accepted ? 'done' : 'ready'}${isSel ? ' sel' : ''}${dim || fade ? ' dim' : ''}`;
    const where = task.paths[0] ?? '';
    return `<g class="${cls}" data-id="${esc(task.nodeId)}" transform="translate(${placed.x.toFixed(1)} ${placed.y.toFixed(1)})">`
      + `<title>${esc(`${task.id} · ${task.paths.join(', ')}`)}</title>`
      + `<rect class="card" width="${placed.w.toFixed(1)}" height="${placed.h.toFixed(1)}" rx="8"/>`
      + `<rect class="bar" width="4" height="${placed.h.toFixed(1)}" rx="2"/>`
      + `<text class="nt" x="12" y="18">${esc(clip(task.id, 22))}</text>`
      + `<text class="fs" x="12" y="33">${esc(clip(where, 28))}</text></g>`;
  }

  private mappingWire(wire: PlacedMappingWire, selected: string | null, linkedWires: ReadonlySet<string>) {
    if (!this.look.mappingWireVisible(wire.kind)) return '';
    const d = cubicPath(wire.points);
    if (!d) return '';
    const isHot = selected !== null && linkedWires.has(wire.id);
    const fade = selected !== null && !isHot;
    const marker = wire.kind === 'seam-break' ? 'lore-arrow-break' : 'lore-arrow';
    const cls = `mw mw-${wire.kind}${isHot ? ' hot' : ''}${fade ? ' fade' : ''}`;
    return `<path class="${cls}" d="${d}"${wire.kind === 'seam-break' ? ` marker-end="url(#${marker})"` : ''}>`
      + `${wire.label ? `<title>${esc(wire.label)}</title>` : ''}</path>`;
  }

  private paintMap() {
    const c = this.map.getContext('2d');
    const active = this.mode === 'index' ? this.indexScene : this.mappingScene;
    if (!c || !active || !active.width || !active.height) {
      if (c) c.clearRect(0, 0, this.map.width, this.map.height);
      return;
    }
    const { width: w, height: h } = this.map;
    c.clearRect(0, 0, w, h);
    const s = Math.min((w - 8) / active.width, (h - 8) / active.height);
    const ox = (w - active.width * s) / 2;
    const oy = (h - active.height * s) / 2;
    const accent = this.colors.get('accent') ?? '#6040e8';
    const cycle = this.colors.get('interrupted') ?? '#cc8010';
    const muted = this.colors.get('ready') ?? '#6f7d94';
    const done = this.colors.get('done') ?? '#17996a';
    c.globalAlpha = 0.35;
    for (const m of active.modules) {
      c.fillStyle = m.module.inCycle ? cycle : muted;
      c.fillRect(ox + m.x * s, oy + m.y * s, Math.max(1, m.w * s), Math.max(1, m.h * s));
    }
    c.globalAlpha = 0.95;
    if (this.mode === 'index' && this.indexScene) {
      for (const f of this.indexScene.files) {
        c.fillStyle = f.file.inCycle ? cycle : f.file.entryPoint ? accent : muted;
        c.fillRect(ox + f.x * s, oy + f.y * s, Math.max(1, f.w * s), Math.max(1, f.h * s));
      }
    } else if (this.mappingScene) {
      for (const src of this.mappingScene.sources) {
        c.fillStyle = src.mapping.ownerships.length > 0 || src.mapping.unitIds.length > 1 ? cycle : muted;
        c.fillRect(ox + src.x * s, oy + src.y * s, Math.max(1, src.w * s), Math.max(1, src.h * s));
      }
      for (const u of this.mappingScene.units) {
        c.fillStyle = u.unit.published || u.unit.retained ? done : accent;
        c.fillRect(ox + u.x * s, oy + u.y * s, Math.max(1, u.w * s), Math.max(1, u.h * s));
      }
    }
    c.globalAlpha = 1;
    const v = this.viewport.visible();
    c.strokeStyle = accent;
    c.lineWidth = 1.5;
    c.strokeRect(ox + v.left * s, oy + v.top * s, (v.right - v.left) * s, (v.bottom - v.top) * s);
    this.map.dataset.scale = String(s);
    this.map.dataset.ox = String(ox);
    this.map.dataset.oy = String(oy);
  }
}
