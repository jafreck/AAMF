import { useEffect, useMemo, useRef, useState } from 'react';
import type { AttemptRecord } from '../../state/store.ts';

export interface TimelineViewProps {
  readonly attempts: readonly AttemptRecord[];
  readonly selectedAttemptId: number | null;
  readonly onSelectAttempt: (id: number) => void;
}

const ROW_HEIGHT = 28;
const LABEL_WIDTH = 170;
const HEADER_HEIGHT = 28;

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

export function TimelineView({ attempts, selectedAttemptId, onSelectAttempt }: TimelineViewProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [zoom, setZoom] = useState(1);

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
      const end = a.endedAt ?? (a.startedAt + Math.max(a.durationMs ?? 500, 500));
      if (end > maxT) maxT = end;
    }
    return { lanes, minT, maxT: Math.max(maxT, minT + 1000), byLane };
  }, [attempts]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const width = Math.max(820, Math.round(900 * zoom));
    const height = Math.max(220, HEADER_HEIGHT + model.lanes.length * ROW_HEIGHT + 24);
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, width, height);

    const span = Math.max(1, model.maxT - model.minT);
    const chartW = width - LABEL_WIDTH - 24;
    const xOf = (t: number) => LABEL_WIDTH + ((t - model.minT) / span) * chartW;

    ctx.strokeStyle = '#21262d';
    ctx.fillStyle = '#8b949e';
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (let i = 0; i <= 5; i++) {
      const t = model.minT + (span * i) / 5;
      const x = xOf(t);
      ctx.beginPath();
      ctx.moveTo(x, HEADER_HEIGHT);
      ctx.lineTo(x, height);
      ctx.stroke();
      ctx.fillText(`${((t - model.minT) / 1000).toFixed(1)}s`, x + 3, 18);
    }

    model.lanes.forEach((lane, rowIndex) => {
      const y = HEADER_HEIGHT + rowIndex * ROW_HEIGHT;
      if (rowIndex % 2 === 1) {
        ctx.fillStyle = '#121821';
        ctx.fillRect(0, y, width, ROW_HEIGHT);
      }
      ctx.fillStyle = '#c9d1d9';
      ctx.fillText(lane.slice(0, 22), 8, y + 18);

      for (const a of model.byLane.get(lane) ?? []) {
        const end = a.endedAt ?? (a.startedAt + Math.max(a.durationMs ?? 500, 500));
        const x1 = xOf(a.startedAt);
        const w = Math.max(8, xOf(end) - x1);
        ctx.fillStyle = a.status === 'failed' ? '#f85149' : (kindColors[a.kind] ?? '#58a6ff');
        ctx.fillRect(x1, y + 5, w, ROW_HEIGHT - 10);
        if (a.id === selectedAttemptId) {
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 2;
          ctx.strokeRect(x1, y + 5, w, ROW_HEIGHT - 10);
          ctx.lineWidth = 1;
        }
      }
    });
  }, [model, zoom, selectedAttemptId]);

  if (!attempts.length) {
    return <div className="empty-pane">No attempts recorded yet.</div>;
  }

  return (
    <div className="timeline-pane">
      <div className="timeline-toolbar">
        <span>{attempts.length} attempts across {model.lanes.length} lanes</span>
        <div className="timeline-zoom">
          <button type="button" onClick={() => setZoom(z => Math.max(0.5, z / 1.4))}>-</button>
          <button type="button" onClick={() => setZoom(1)}>1x</button>
          <button type="button" onClick={() => setZoom(z => Math.min(8, z * 1.4))}>+</button>
        </div>
      </div>
      <div className="timeline-scroll">
        <canvas
          ref={canvasRef}
          onClick={event => {
            const rect = event.currentTarget.getBoundingClientRect();
            const mx = event.clientX - rect.left;
            const my = event.clientY - rect.top;
            const rowIndex = Math.floor((my - HEADER_HEIGHT) / ROW_HEIGHT);
            const lane = model.lanes[rowIndex];
            if (!lane) return;
            const span = Math.max(1, model.maxT - model.minT);
            const chartW = rect.width - LABEL_WIDTH - 24;
            for (const a of model.byLane.get(lane) ?? []) {
              const end = a.endedAt ?? (a.startedAt + Math.max(a.durationMs ?? 500, 500));
              const x1 = LABEL_WIDTH + ((a.startedAt - model.minT) / span) * chartW;
              const w = Math.max(8, LABEL_WIDTH + ((end - model.minT) / span) * chartW - x1);
              if (mx >= x1 && mx <= x1 + w) {
                onSelectAttempt(a.id);
                return;
              }
            }
          }}
        />
      </div>
    </div>
  );
}
