import { useEffect, useMemo, useRef, useState } from 'react';
import type { AttemptRecord } from '../../state/store.ts';
import { formatAttemptLabel } from './Inspector.tsx';

export interface TimelineViewProps {
  readonly attempts: readonly AttemptRecord[];
  readonly selectedAttemptId: number | null;
  readonly onSelectAttempt: (id: number) => void;
}

const ROW_HEIGHT = 28;
const LABEL_WIDTH = 210;
const HEADER_HEIGHT = 28;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 12;
const CHART_RIGHT_PAD = 24;

const kindColors: Record<string, string> = {
  plan: '#a371f7',
  replan: '#d2a8ff',
  scaffold: '#58a6ff',
  task: '#2ea043',
  check: '#d29922',
  repair: '#db6d28',
  review: '#8957e5',
  conflict: '#f85149',
  merge: '#3fb950',
  finalize: '#388bfd',
};

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

function attemptDurationMs(attempt: AttemptRecord): number {
  return attempt.endedAt !== null
    ? Math.max(attempt.endedAt - attempt.startedAt, 500)
    : Math.max(attempt.durationMs ?? 500, 500);
}

export function TimelineView({ attempts, selectedAttemptId, onSelectAttempt }: TimelineViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pendingScrollRef = useRef<number | null>(null);
  const [zoom, setZoom] = useState(1);
  const [paneWidth, setPaneWidth] = useState(900);
  const [hovered, setHovered] = useState<AttemptRecord | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 0) setPaneWidth(el.clientWidth);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const model = useMemo(() => {
    if (!attempts.length) return { lanes: [] as string[], minT: 0, maxT: 1, byLane: new Map<string, AttemptRecord[]>() };
    const lanes: string[] = [];
    const byLane = new Map<string, AttemptRecord[]>();
    let minT = Number.POSITIVE_INFINITY;
    let maxT = 0;
    for (const a of attempts) {
      const lane = a.taskId ? `${a.unitId ?? ''}/${a.taskId}` : (a.unitId ?? a.kind);
      if (!byLane.has(lane)) {
        lanes.push(lane);
        byLane.set(lane, []);
      }
      byLane.get(lane)!.push(a);
      if (a.startedAt < minT) minT = a.startedAt;
      const end = a.startedAt + attemptDurationMs(a);
      if (end > maxT) maxT = end;
    }
    return { lanes, minT, maxT: Math.max(maxT, minT + 1000), byLane };
  }, [attempts]);

  const baseChartWidth = Math.max(360, paneWidth - LABEL_WIDTH - CHART_RIGHT_PAD);
  const chartWidth = Math.round(baseChartWidth * zoom);
  const canvasWidth = chartWidth + CHART_RIGHT_PAD;
  const bodyHeight = Math.max(180, model.lanes.length * ROW_HEIGHT + 16);
  const span = Math.max(1, model.maxT - model.minT);

  const ticks = useMemo(() => {
    const count = Math.max(4, Math.min(12, Math.round(chartWidth / 140)));
    return Array.from({ length: count + 1 }, (_, i) => {
      const ratio = i / count;
      return {
        x: ratio * chartWidth,
        label: `${((span * ratio) / 1000).toFixed(1)}s`,
      };
    });
  }, [chartWidth, span]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && pendingScrollRef.current !== null) {
      el.scrollLeft = Math.max(0, pendingScrollRef.current);
      pendingScrollRef.current = null;
    }
  }, [zoom]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = canvasWidth * dpr;
    canvas.height = bodyHeight * dpr;
    canvas.style.width = `${canvasWidth}px`;
    canvas.style.height = `${bodyHeight}px`;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, canvasWidth, bodyHeight);

    ctx.strokeStyle = '#21262d';
    for (const tick of ticks) {
      ctx.beginPath();
      ctx.moveTo(tick.x, 0);
      ctx.lineTo(tick.x, bodyHeight);
      ctx.stroke();
    }

    const xOf = (t: number) => ((t - model.minT) / span) * chartWidth;

    model.lanes.forEach((lane, rowIndex) => {
      const y = rowIndex * ROW_HEIGHT;
      if (rowIndex % 2 === 1) {
        ctx.fillStyle = '#121821';
        ctx.fillRect(0, y, canvasWidth, ROW_HEIGHT);
      }

      for (const a of model.byLane.get(lane) ?? []) {
        const end = a.startedAt + attemptDurationMs(a);
        const x1 = xOf(a.startedAt);
        const w = Math.max(8, xOf(end) - x1);
        ctx.fillStyle = a.status === 'failed' ? '#f85149' : (kindColors[a.kind] ?? '#58a6ff');
        ctx.fillRect(x1, y + 5, w, ROW_HEIGHT - 10);
        if (a.id === selectedAttemptId || a.id === hovered?.id) {
          ctx.strokeStyle = a.id === selectedAttemptId ? '#ffffff' : '#c9d1d9';
          ctx.lineWidth = a.id === selectedAttemptId ? 2 : 1;
          ctx.strokeRect(x1, y + 5, w, ROW_HEIGHT - 10);
          ctx.lineWidth = 1;
        }
      }
    });
  }, [model, canvasWidth, bodyHeight, chartWidth, span, ticks, selectedAttemptId, hovered]);

  const applyZoom = (nextZoomRaw: number, anchorClientX?: number) => {
    const nextZoom = clampZoom(nextZoomRaw);
    const el = scrollRef.current;
    if (el && nextZoom !== zoom) {
      const rect = el.getBoundingClientRect();
      const chartOffsetX = anchorClientX !== undefined
        ? Math.max(0, anchorClientX - rect.left - LABEL_WIDTH)
        : Math.max(0, (el.clientWidth - LABEL_WIDTH) / 2);
      const ratio = (el.scrollLeft + chartOffsetX) / Math.max(1, chartWidth);
      const nextChartWidth = Math.round(baseChartWidth * nextZoom);
      pendingScrollRef.current = ratio * nextChartWidth - chartOffsetX;
    }
    setZoom(nextZoom);
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const factor = Math.exp(-event.deltaY * 0.004);
      applyZoom(zoom * factor, event.clientX);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  });

  const hitTest = (clientX: number, clientY: number): AttemptRecord | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    const rowIndex = Math.floor(my / ROW_HEIGHT);
    const lane = model.lanes[rowIndex];
    if (!lane) return null;
    for (const a of model.byLane.get(lane) ?? []) {
      const end = a.startedAt + attemptDurationMs(a);
      const x1 = ((a.startedAt - model.minT) / span) * chartWidth;
      const w = Math.max(8, ((end - model.minT) / span) * chartWidth - x1);
      if (mx >= x1 && mx <= x1 + w) return a;
    }
    return null;
  };

  if (!attempts.length) {
    return <div className="empty-pane">No attempts recorded yet.</div>;
  }

  return (
    <div className="timeline-pane">
      <div className="timeline-toolbar">
        <span>{attempts.length} attempts across {model.lanes.length} lanes · Ctrl/⌘ + scroll to zoom</span>
        <div className="timeline-zoom">
          <button type="button" onClick={() => applyZoom(zoom / 1.4)} aria-label="Zoom out">-</button>
          <button type="button" onClick={() => applyZoom(1)}>{zoom.toFixed(1)}x</button>
          <button type="button" onClick={() => applyZoom(zoom * 1.4)} aria-label="Zoom in">+</button>
        </div>
      </div>
      <div className="timeline-scroll" ref={scrollRef}>
        <div className="timeline-grid" style={{ width: LABEL_WIDTH + canvasWidth }}>
          <div className="timeline-header" style={{ height: HEADER_HEIGHT }}>
            <div className="timeline-corner" style={{ width: LABEL_WIDTH }}>Lane</div>
            <div className="timeline-axis" style={{ width: canvasWidth }}>
              {ticks.map((tick, i) => (
                <span
                  key={tick.x}
                  className={i === ticks.length - 1 ? 'timeline-tick last' : 'timeline-tick'}
                  style={{ left: tick.x }}
                >
                  {tick.label}
                </span>
              ))}
            </div>
          </div>
          <div className="timeline-body">
            <div className="timeline-labels" style={{ width: LABEL_WIDTH, height: bodyHeight }}>
              {model.lanes.map((lane, rowIndex) => (
                <div
                  key={lane}
                  className={rowIndex % 2 === 1 ? 'timeline-label alt' : 'timeline-label'}
                  style={{ height: ROW_HEIGHT }}
                  title={lane}
                >
                  {lane}
                </div>
              ))}
            </div>
            <canvas
              ref={canvasRef}
              className="timeline-canvas"
              style={{ cursor: hovered ? 'pointer' : 'default' }}
              title={hovered
                ? `${formatAttemptLabel(hovered)} (${((hovered.durationMs ?? attemptDurationMs(hovered)) / 1000).toFixed(1)}s, ${hovered.status})`
                : undefined}
              onMouseMove={event => setHovered(hitTest(event.clientX, event.clientY))}
              onMouseLeave={() => setHovered(null)}
              onClick={event => {
                const hit = hitTest(event.clientX, event.clientY);
                if (hit) onSelectAttempt(hit.id);
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
