import {
  centerRegion, defaultLimits, fitRegion, pinchTransform, visibleBounds, wheelZoomFactor, zoomAround,
  type Bounds, type View, type ZoomLimits,
} from '../scene/viewport.ts';

interface PointerPos { x: number; y: number }

export interface ViewportHandlers {
  onChange(force: boolean): void;
  onClick(target: Element | null, event: PointerEvent): void;
  onFit(): void;
  limits?: ZoomLimits;
}

export class Viewport {
  view: View = { x: 0, y: 0, k: 1 };
  private readonly root: HTMLElement;
  private readonly svg: SVGSVGElement;
  private readonly world: SVGGElement;
  private readonly handlers: ViewportHandlers;
  private readonly limits: ZoomLimits;

  constructor(root: HTMLElement, svg: SVGSVGElement, world: SVGGElement, handlers: ViewportHandlers) {
    this.root = root;
    this.svg = svg;
    this.world = world;
    this.handlers = handlers;
    this.limits = handlers.limits ?? defaultLimits;
    this.listen();
  }

  visible(): Bounds {
    return visibleBounds(this.view, this.root.clientWidth, this.root.clientHeight);
  }

  apply(force = false) {
    const { x, y, k } = this.view;
    this.world.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${k.toFixed(4)})`);
    this.handlers.onChange(force);
  }

  fit(box: Bounds, pad = 48) {
    this.view = fitRegion(box, this.root.clientWidth, this.root.clientHeight, pad, this.limits);
    this.apply(true);
  }

  center(box: Bounds) {
    this.view = centerRegion(box, this.root.clientWidth, this.root.clientHeight, this.view.k);
    this.apply(true);
  }

  zoom(factor: number) {
    this.zoomAt(factor, this.root.clientWidth / 2, this.root.clientHeight / 2);
  }

  zoomAt(factor: number, cx: number, cy: number) {
    this.view = zoomAround(this.view, factor, cx, cy, this.limits);
    this.apply(false);
  }

  jumpTo(wx: number, wy: number) {
    const { k } = this.view;
    this.view = { k, x: this.root.clientWidth / 2 - wx * k, y: this.root.clientHeight / 2 - wy * k };
    this.apply(false);
  }

  bindMinimap(map: HTMLCanvasElement) {
    const jump = (e: PointerEvent) => {
      const s = Number(map.dataset.scale);
      if (!s) return;
      const rect = map.getBoundingClientRect();
      const wx = ((e.clientX - rect.left) * (map.width / rect.width) - Number(map.dataset.ox)) / s;
      const wy = ((e.clientY - rect.top) * (map.height / rect.height) - Number(map.dataset.oy)) / s;
      this.jumpTo(wx, wy);
    };
    map.addEventListener('pointerdown', e => {
      e.stopPropagation();
      map.setPointerCapture(e.pointerId);
      jump(e);
    });
    map.addEventListener('pointermove', e => {
      if (map.hasPointerCapture(e.pointerId)) jump(e);
    });
  }

  private listen() {
    const pointers = new Map<number, PointerPos>();
    let drag: { id: number; x: number; y: number; moved: boolean; target: Element | null } | null = null;
    let pinching = false;
    const localPoint = (e: PointerEvent): PointerPos => {
      const rect = this.root.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };
    this.svg.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const pos = localPoint(e);
      pointers.set(e.pointerId, pos);
      this.svg.setPointerCapture(e.pointerId);
      if (pointers.size === 2) {
        drag = null;
        pinching = true;
        this.root.classList.remove('panning');
      } else if (pointers.size === 1) {
        pinching = false;
        drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false,
          target: e.target instanceof Element ? e.target.closest('[data-id]') : null };
      }
    });
    this.svg.addEventListener('pointermove', e => {
      const prev = pointers.get(e.pointerId);
      if (!prev) return;
      const next = localPoint(e);
      if (pointers.size === 2) {
        const other = [...pointers.entries()].find(([id]) => id !== e.pointerId)?.[1];
        pointers.set(e.pointerId, next);
        if (other) {
          this.view = pinchTransform(this.view, [prev, other], [next, other], this.limits);
          this.apply(false);
        }
        return;
      }
      pointers.set(e.pointerId, next);
      if (!drag || drag.id !== e.pointerId) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      drag.x = e.clientX;
      drag.y = e.clientY;
      this.view.x += dx;
      this.view.y += dy;
      this.root.classList.add('panning');
      this.apply(false);
    });
    const release = (e: PointerEvent, cancelled: boolean) => {
      pointers.delete(e.pointerId);
      if (this.svg.hasPointerCapture(e.pointerId)) this.svg.releasePointerCapture(e.pointerId);
      const was = drag && drag.id === e.pointerId ? drag : null;
      if (was) drag = null;
      if (pointers.size === 0) {
        const wasPinch = pinching;
        pinching = false;
        this.root.classList.remove('panning');
        if (!wasPinch && was && !was.moved && !cancelled) this.handlers.onClick(was.target, e);
      }
    };
    this.svg.addEventListener('pointerup', e => { release(e, false); });
    this.svg.addEventListener('pointercancel', e => { release(e, true); });
    this.svg.addEventListener('wheel', e => {
      e.preventDefault();
      const rect = this.root.getBoundingClientRect();
      const factor = wheelZoomFactor(e.deltaY, e.deltaMode, this.root.clientHeight, e.ctrlKey || e.metaKey);
      if (factor !== 1) this.zoomAt(factor, e.clientX - rect.left, e.clientY - rect.top);
    }, { passive: false });
    this.root.addEventListener('keydown', e => {
      const step = 80;
      const moves: Record<string, [number, number]> = {
        ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step],
      };
      if (e.key in moves) {
        this.view.x += moves[e.key][0];
        this.view.y += moves[e.key][1];
        this.apply(false);
      } else if (e.key === '+' || e.key === '=') this.zoom(1.25);
      else if (e.key === '-') this.zoom(0.8);
      else if (e.key === '0') this.handlers.onFit();
      else return;
      e.preventDefault();
    });
  }
}
