import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import type { Ctx } from './context.ts';
import type { Look } from './graph-types.ts';
import { Timeline } from './timeline.ts';

export interface TimelineHandle {
  fit(): void;
  zoom(factor: number): void;
  center(id: string): void;
  reset(): void;
}

export interface TimelineViewProps {
  ctx: Ctx;
  look: Look;
  hidden: boolean;
  onPick: (id: string) => void;
  ref?: Ref<TimelineHandle>;
}

export function TimelineView({ ctx, look, hidden, onPick, ref }: TimelineViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const timelineRef = useRef<Timeline | null>(null);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;
    const instance = new Timeline({ pick: id => { onPickRef.current(id); } });
    timelineRef.current = instance;
    container.replaceChildren(instance.root);
    return () => {
      timelineRef.current = null;
      container.replaceChildren();
    };
  }, []);

  useEffect(() => {
    if (!hidden) timelineRef.current?.show(ctx, look);
  }, [ctx, look, hidden]);

  useImperativeHandle(ref, () => ({
    fit: () => { timelineRef.current?.fit(); },
    zoom: factor => { timelineRef.current?.zoom(factor); },
    center: id => { timelineRef.current?.center(id); },
    reset: () => { timelineRef.current?.reset(); },
  }), []);

  return <div ref={hostRef} className="timeline-host" hidden={hidden} />;
}
