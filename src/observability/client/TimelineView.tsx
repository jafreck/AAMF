import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AttemptRecord } from '../../state/store.ts';
import { formatAttemptLabel, formatDuration } from './format.ts';
import {
  attemptBarMetrics,
  buildTimelineModel,
  buildTimelineTicks,
  clampZoom,
  computeAnchoredScrollLeft,
} from './timeline-model.ts';

export interface TimelineViewProps {
  readonly attempts: readonly AttemptRecord[];
  readonly selectedAttemptId: number | null;
  readonly onSelectAttempt: (id: number) => void;
}

const ROW_HEIGHT = 28;
const LABEL_WIDTH = 210;
const CHART_RIGHT_PAD = 24;

const kindColors: Record<string, string> = {
  plan: 'var(--status-reviewing-border)',
  replan: 'var(--status-reviewing-text)',
  scaffold: '#58a6ff',
  task: 'var(--status-done-border)',
  check: 'var(--status-verifying-border)',
  repair: 'var(--status-paused-border)',
  review: '#8957e5',
  conflict: 'var(--status-failed-border)',
  merge: '#3fb950',
  finalize: 'var(--status-running-border)',
};

export function TimelineView({ attempts, selectedAttemptId, onSelectAttempt }: TimelineViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingScrollRef = useRef<number | null>(null);
  const [zoom, setZoom] = useState(1);
  const [paneWidth, setPaneWidth] = useState(900);
  const hasAttempts = attempts.length > 0;

  useEffect(() => {
    if (!hasAttempts) return;
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 0) setPaneWidth(el.clientWidth);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasAttempts]);

  const model = useMemo(() => buildTimelineModel(attempts), [attempts]);

  const baseChartWidth = Math.max(360, paneWidth - LABEL_WIDTH - CHART_RIGHT_PAD);
  const chartWidth = Math.round(baseChartWidth * zoom);
  const trackWidth = chartWidth + CHART_RIGHT_PAD;
  const bodyHeight = Math.max(180, model.lanes.length * ROW_HEIGHT + 16);

  const ticks = useMemo(() => buildTimelineTicks(chartWidth, model.span), [chartWidth, model.span]);

  const zoomStateRef = useRef({ zoom, baseChartWidth });
  useLayoutEffect(() => {
    zoomStateRef.current = { zoom, baseChartWidth };
  }, [zoom, baseChartWidth]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && pendingScrollRef.current !== null) {
      el.scrollLeft = pendingScrollRef.current;
      pendingScrollRef.current = null;
    }
  }, [trackWidth]);

  useEffect(() => {
    if (!hasAttempts) return;
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const { zoom: currentZoom, baseChartWidth: baseWidth } = zoomStateRef.current;
      const nextZoom = clampZoom(currentZoom * Math.exp(-event.deltaY * 0.004));
      if (nextZoom === currentZoom) return;
      const rect = el.getBoundingClientRect();
      const anchorOffsetX = Math.max(0, event.clientX - rect.left - LABEL_WIDTH);
      const currentScrollLeft = pendingScrollRef.current ?? el.scrollLeft;
      const currentChartWidth = Math.round(baseWidth * currentZoom);
      const nextChartWidth = Math.round(baseWidth * nextZoom);
      pendingScrollRef.current = computeAnchoredScrollLeft({
        currentScrollLeft,
        anchorOffsetX,
        currentChartWidth,
        nextChartWidth,
      });
      zoomStateRef.current = { zoom: nextZoom, baseChartWidth: baseWidth };
      setZoom(nextZoom);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [hasAttempts]);

  if (!hasAttempts) {
    return <div className="empty-pane">No attempts recorded yet.</div>;
  }

  return (
    <div className="timeline-pane">
      <div className="timeline-toolbar">
        <span>{attempts.length} attempts across {model.lanes.length} lanes</span>
      </div>
      <div className="timeline-scroll" ref={scrollRef}>
        <div className="timeline-grid" style={{ width: LABEL_WIDTH + trackWidth }}>
          <div className="timeline-header">
            <div className="timeline-corner" style={{ width: LABEL_WIDTH }}>Lane</div>
            <div className="timeline-axis" style={{ width: trackWidth }}>
              {ticks.map((tick, index) => (
                <span
                  key={index}
                  className={index === ticks.length - 1 ? 'timeline-tick last' : 'timeline-tick'}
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
                  title={lane}
                >
                  {lane}
                </div>
              ))}
            </div>
            <div className="timeline-tracks" style={{ width: trackWidth, height: bodyHeight }}>
              {ticks.map((tick, index) => (
                <div key={index} className="timeline-gridline" style={{ left: tick.x }} />
              ))}
              {model.lanes.map((lane, rowIndex) => (
                <div
                  key={lane}
                  className={rowIndex % 2 === 1 ? 'timeline-row alt' : 'timeline-row'}
                >
                  {(model.byLane.get(lane) ?? []).map(attempt => {
                    const { left, width, durationMs } = attemptBarMetrics(attempt, model, chartWidth);
                    const bg = attempt.status === 'failed'
                      ? 'var(--status-failed-border)'
                      : (kindColors[attempt.kind] ?? '#58a6ff');
                    const label = formatAttemptLabel(attempt);
                    const elapsed = attempt.durationMs ?? durationMs;
                    const tooltip = elapsed !== null
                      ? `${label} (${formatDuration(elapsed)}, ${attempt.status})`
                      : `${label} (${attempt.status})`;
                    return (
                      <button
                        key={attempt.id}
                        type="button"
                        className={attempt.id === selectedAttemptId ? 'timeline-bar selected' : 'timeline-bar'}
                        style={{ left, width, backgroundColor: bg }}
                        title={tooltip}
                        aria-label={tooltip}
                        onClick={() => onSelectAttempt(attempt.id)}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
