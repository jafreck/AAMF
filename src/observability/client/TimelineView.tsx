import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AttemptRecord } from '../../state/store.ts';
import { formatAttemptHighlights, formatAttemptLabel, formatDuration } from './format.ts';
import {
  attemptBarColor,
  attemptBarMetrics,
  attemptBarSegments,
  buildTimelineTicks,
  clampZoom,
  computeAnchoredScrollLeft,
  groupTimelineAttempts,
  isAttemptRunning,
  MAX_ZOOM,
  MIN_ZOOM,
  resolveTimelineModel,
  TIMELINE_LEGEND,
  timelineNowX,
} from './timeline-model.ts';

export interface TimelineViewProps {
  readonly attempts: readonly AttemptRecord[];
  readonly search?: string;
  readonly nowMs?: number;
  readonly isRunning?: boolean;
  readonly livePhase?: string | null;
  readonly liveDetail?: string | null;
  readonly selectedAttemptId: number | null;
  readonly onSelectAttempt: (id: number) => void;
}

const ROW_HEIGHT = 28;
const LABEL_WIDTH = 210;
const CHART_RIGHT_PAD = 24;
const TIMELINE_LANE_PAGE_SIZE = 100;

export function TimelineView({
  attempts,
  search = '',
  nowMs,
  isRunning = false,
  livePhase = null,
  liveDetail = null,
  selectedAttemptId,
  onSelectAttempt,
}: TimelineViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingScrollRef = useRef<number | null>(null);
  const [zoom, setZoom] = useState(1);
  const [paneWidth, setPaneWidth] = useState(900);
  const [lanePage, setLanePage] = useState(0);

  useEffect(() => {
    setLanePage(0);
  }, [search]);

  const grouped = useMemo(
    () => groupTimelineAttempts(attempts, search),
    [attempts, search],
  );
  const model = useMemo(
    () => resolveTimelineModel(grouped, { nowMs, isRunning }),
    [grouped, nowMs, isRunning],
  );
  const hasVisibleLanes = grouped.lanes.length > 0;
  const maxLanePage = Math.max(0, Math.ceil(grouped.lanes.length / TIMELINE_LANE_PAGE_SIZE) - 1);
  const safeLanePage = Math.min(lanePage, maxLanePage);
  const laneStart = safeLanePage * TIMELINE_LANE_PAGE_SIZE;
  const visibleLanes = useMemo(
    () => grouped.lanes.slice(laneStart, laneStart + TIMELINE_LANE_PAGE_SIZE),
    [grouped.lanes, laneStart],
  );
  const totalFilteredAttempts = grouped.count;

  useEffect(() => {
    if (!hasVisibleLanes) return;
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 0) setPaneWidth(el.clientWidth);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasVisibleLanes]);

  const baseChartWidth = Math.max(360, paneWidth - LABEL_WIDTH - CHART_RIGHT_PAD);
  const chartWidth = Math.round(baseChartWidth * zoom);
  const trackWidth = chartWidth + CHART_RIGHT_PAD;
  const bodyHeight = Math.max(180, visibleLanes.length * ROW_HEIGHT + 16);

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
  }, [trackWidth, zoom]);

  useEffect(() => {
    if (!hasVisibleLanes) return;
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
      if (nextChartWidth !== currentChartWidth) {
        pendingScrollRef.current = computeAnchoredScrollLeft({
          currentScrollLeft,
          anchorOffsetX,
          currentChartWidth,
          nextChartWidth,
        });
      }
      zoomStateRef.current = { zoom: nextZoom, baseChartWidth: baseWidth };
      setZoom(nextZoom);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [hasVisibleLanes]);

  const stepZoom = (factor: number) => {
    setZoom(current => clampZoom(factor === 1 ? 1 : current * factor));
  };

  if (!attempts.length) {
    if (isRunning) {
      return (
        <div className="empty-pane timeline-empty-live">
          <span className="status-dot" aria-hidden="true" />
          <span>{livePhase ?? 'running'}{liveDetail ? ` · ${liveDetail}` : ''} · waiting for first attempt…</span>
        </div>
      );
    }
    return <div className="empty-pane">No attempts recorded yet.</div>;
  }
  if (!hasVisibleLanes) {
    return <div className="empty-pane">No timeline lanes match the current filter.</div>;
  }

  const nowX = timelineNowX(model, chartWidth);
  const pageCount = Math.ceil(model.lanes.length / TIMELINE_LANE_PAGE_SIZE);

  return (
    <div className="timeline-pane">
      <div className="timeline-toolbar">
        <div className="timeline-toolbar-left">
          <span className="tabular-nums">{totalFilteredAttempts} attempts across {model.lanes.length} lanes</span>
          {model.lanes.length > TIMELINE_LANE_PAGE_SIZE ? (
            <div className="pager-actions tabular-nums">
              <button
                type="button"
                className="inspector-action"
                disabled={safeLanePage <= 0}
                onClick={() => setLanePage(safeLanePage - 1)}
              >
                Prev
              </button>
              <span>
                Lanes {laneStart + 1}-{Math.min(model.lanes.length, laneStart + visibleLanes.length)} ({safeLanePage + 1}/{pageCount})
              </span>
              <button
                type="button"
                className="inspector-action"
                disabled={safeLanePage + 1 >= pageCount}
                onClick={() => setLanePage(safeLanePage + 1)}
              >
                Next
              </button>
            </div>
          ) : null}
          {model.isLive ? (
            <span className="pill" data-status="running">
              <span className="status-dot" aria-hidden="true" />{' '}
              {model.runningCount > 0 ? `${model.runningCount} running` : (livePhase ?? 'running')}
            </span>
          ) : null}
        </div>
        <div className="timeline-toolbar-right">
          <div className="timeline-legend">
            {TIMELINE_LEGEND.map(item => (
              <span key={item.label} className="timeline-legend-item">
                <span
                  className={item.running ? 'timeline-swatch running' : 'timeline-swatch'}
                  style={{ backgroundColor: item.color }}
                />
                {item.label}
              </span>
            ))}
          </div>
          <div className="seg timeline-zoom" aria-label="Timeline zoom">
            <button
              type="button"
              disabled={zoom <= MIN_ZOOM}
              aria-label="Zoom out"
              onClick={() => stepZoom(0.75)}
            >
              −
            </button>
            <button
              type="button"
              className="tabular-nums"
              title="Reset zoom (Ctrl/Cmd + scroll to zoom)"
              onClick={() => stepZoom(1)}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              disabled={zoom >= MAX_ZOOM}
              aria-label="Zoom in"
              onClick={() => stepZoom(1.35)}
            >
              +
            </button>
          </div>
        </div>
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
              {visibleLanes.map((lane, rowIndex) => {
                const laneRunning = model.isLive && model.runningLanes.has(lane);
                const classes = [
                  'timeline-label',
                  rowIndex % 2 === 1 ? 'alt' : '',
                  laneRunning ? 'running' : '',
                ].filter(Boolean).join(' ');
                return (
                  <div key={lane} className={classes} title={lane}>
                    {laneRunning ? <span className="status-dot" aria-hidden="true" /> : null}
                    <span className="timeline-label-text">{lane}</span>
                  </div>
                );
              })}
            </div>
            <div className="timeline-tracks" style={{ width: trackWidth, height: bodyHeight }}>
              {ticks.map((tick, index) => (
                <div key={index} className="timeline-gridline" style={{ left: tick.x }} />
              ))}
              {nowX !== null ? (
                <div className="timeline-now-line" style={{ left: nowX }} aria-hidden="true" />
              ) : null}
              {visibleLanes.map((lane, rowIndex) => (
                <div
                  key={lane}
                  className={rowIndex % 2 === 1 ? 'timeline-row alt' : 'timeline-row'}
                >
                  {(model.byLane.get(lane) ?? []).map(attempt => {
                    const { left, width, durationMs } = attemptBarMetrics(attempt, model, chartWidth);
                    const running = model.isLive && isAttemptRunning(attempt);
                    const segments = running ? [] : attemptBarSegments(attempt);
                    const bg = attemptBarColor(attempt);
                    const label = formatAttemptLabel(attempt);
                    const highlights = formatAttemptHighlights(attempt).map(tag => tag.label).join(', ');
                    const elapsed = attempt.durationMs ?? durationMs;
                    const modelNote = running && attempt.model ? ` · ${attempt.model}` : '';
                    const suffix = `${modelNote}${highlights ? ` · ${highlights}` : ''}`;
                    const tooltip = elapsed !== null
                      ? `${label} (${formatDuration(elapsed)}, ${attempt.status}${suffix})`
                      : `${label} (${attempt.status}${suffix})`;
                    const classes = [
                      'timeline-bar',
                      running ? 'running' : '',
                      attempt.id === selectedAttemptId ? 'selected' : '',
                    ].filter(Boolean).join(' ');
                    return (
                      <button
                        key={attempt.id}
                        type="button"
                        className={classes}
                        style={{
                          left,
                          width,
                          ...(segments.length ? {} : { backgroundColor: bg }),
                        }}
                        title={tooltip}
                        aria-label={tooltip}
                        onClick={() => onSelectAttempt(attempt.id)}
                      >
                        {segments.length ? (
                          <span className="timeline-bar-segments">
                            {segments.map((seg, idx) => (
                              <span
                                key={`${seg.label}-${idx}`}
                                style={{ width: `${seg.ratio * 100}%`, backgroundColor: seg.color }}
                              />
                            ))}
                          </span>
                        ) : null}
                      </button>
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
