/**
 * Server-side SVG rendering helpers for the AAMF ELK orthogonal dependency graph.
 *
 * Renders Compilation Unit cards (segmented progress bar, live sub-phase /
 * duration + cost, debt badges), Task cards (smart `displayName`, WIP badge,
 * duration/attempts/cost telemetry), collapsible Unit group containers, and
 * orthogonal edges with directional markers.
 *
 * @module observability/visualizer-ui/svg
 */

import {
  TASK_STATE_STYLES,
  UNIT_STATE_STYLES,
  type EdgeVisualState,
  type GraphEdge,
  type StateVisualStyle,
  type TaskGraphLayout,
  type TaskGraphNode,
  type UnitGraphLayout,
  type UnitGraphNode,
  type UnitGroupBox,
} from '../graph-layout.js';
import { formatCostUsd } from '../node-inspector.js';

export const EDGE_COLORS: Readonly<Record<EdgeVisualState, string>> = Object.freeze({
  satisfied: '#10b981',
  active: '#60a5fa',
  blocked: '#a855f7',
  pending: '#475569',
});

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function formatDuration(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalSec = Math.floor(safe / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${(safe / 1000).toFixed(1)}s`;
}

export function formatCompactDuration(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalSec = Math.floor(safe / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  if (mins > 0) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  return `${secs}s`;
}

function renderSvgDefs(prefix: string): string {
  const markers = (Object.entries(EDGE_COLORS) as [EdgeVisualState, string][])
    .map(
      ([state, color]) =>
        `<marker id="${prefix}-arrow-${state}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">`
        + `<path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${color}" />`
        + '</marker>',
    )
    .join('');
  return `<defs>${markers}</defs>`;
}

function renderEdgesSvg(
  edges: readonly GraphEdge[],
  prefix: string,
  animateActive = true,
): string {
  return edges
    .map((edge) => {
      const color = EDGE_COLORS[edge.state];
      const dash =
        edge.state === 'active'
          ? ' stroke-dasharray="6 4"'
          : edge.state === 'blocked'
            ? ' stroke-dasharray="4 4"'
            : '';
      const strokeW =
        edge.kind === 'unit'
          ? (edge.state === 'active' ? '2.6' : '2.1')
          : (edge.state === 'active' ? '2.0' : '1.5');
      const cls = animateActive && edge.state === 'active' ? 'dag-edge dag-edge-active' : 'dag-edge';
      return (
        `<path class="${cls}" data-edge-from="${escapeHtml(edge.from)}" data-edge-to="${escapeHtml(edge.to)}" `
        + `data-edge-kind="${edge.kind ?? 'task'}" data-edge-state="${edge.state}" d="${edge.path}" fill="none" stroke="${color}" `
        + `stroke-width="${strokeW}" stroke-linejoin="round" stroke-linecap="round"${dash} `
        + `marker-end="url(#${prefix}-arrow-${edge.state})" />`
      );
    })
    .join('\n');
}

function renderUnitGroupSvg(group: UnitGroupBox): string {
  const style = UNIT_STATE_STYLES[group.state];
  const modeTag = group.executionMode === 'wide-unit' ? 'wide' : 'serial';
  const maxTitleChars = Math.max(16, Math.floor((group.width - 290) / 7.2));
  const titleText = escapeHtml(truncateText(`${group.name} (${group.unitId})`, maxTitleChars));

  const rightParts: string[] = [`${group.completedTasks}/${group.totalTasks}`];
  if (group.wipCompletedTasks && group.wipCompletedTasks > 0) {
    rightParts.push(`+${group.wipCompletedTasks} WIP`);
  }
  rightParts.push(modeTag);
  if (group.activeWallMs && group.activeWallMs > 0) {
    rightParts.push(formatCompactDuration(group.activeWallMs));
  }
  if (group.costUsd && group.costUsd > 0) {
    rightParts.push(formatCostUsd(group.costUsd));
  }
  const rightMeta = rightParts.join(' · ');

  return [
    `<g class="dag-group" data-group-unit="${escapeHtml(group.unitId)}" data-unit-state="${group.state}" data-full-height="${group.height}" data-header-height="${group.headerHeight}" transform="translate(${group.x},${group.y})">`,
    `  <rect class="dag-group-bg" x="0" y="0" width="${group.width}" height="${group.height}" rx="12" ry="12" fill="#0d1527" fill-opacity="0.86" stroke="${style.stroke}" stroke-opacity="0.45" stroke-width="1.4" />`,
    `  <path class="dag-group-header-fill" d="M 12 0 H ${group.width - 12} Q ${group.width} 0 ${group.width} 12 V ${group.headerHeight} H 0 V 12 Q 0 0 12 0 Z" fill="${style.fill}" fill-opacity="0.78" />`,
    `  <line class="dag-group-divider" x1="0" y1="${group.headerHeight}" x2="${group.width}" y2="${group.headerHeight}" stroke="${style.stroke}" stroke-opacity="0.28" stroke-width="1" />`,
    `  <g class="dag-group-toggle" data-collapse-unit="${escapeHtml(group.unitId)}" role="button" tabindex="0" aria-label="Toggle unit ${escapeHtml(group.unitId)}">`,
    `    <rect class="dag-group-toggle-bg" x="8" y="10" width="22" height="22" rx="6" fill="#090e1a" fill-opacity="0.65" stroke="${style.stroke}" stroke-opacity="0.35" stroke-width="1" />`,
    `    <text class="dag-group-chevron" x="19" y="25" text-anchor="middle" font-size="11" font-weight="700" fill="#cbd5e1">▾</text>`,
    `  </g>`,
    `  <rect class="dag-group-badge-bg" x="36" y="11" width="78" height="20" rx="10" fill="${style.badgeBg}" />`,
    `  <text class="dag-group-badge-text" x="75" y="24.5" text-anchor="middle" font-size="10.5" font-weight="600" fill="${style.badgeText}">${style.symbol} ${escapeHtml(style.label)}</text>`,
    `  <text class="dag-group-title" x="122" y="25" font-size="12.5" font-weight="700" fill="#f1f5f9">${titleText}</text>`,
    `  <text class="dag-group-meta" x="${group.width - 14}" y="25" text-anchor="end" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">${escapeHtml(rightMeta)}</text>`,
    '</g>',
  ].join('\n');
}

function buildLeftAccentPath(height: number): string {
  const yBot = (height - 1.92).toFixed(2);
  return `M 5.6 1.92 A 9.2 9.2 0 0 0 0.8 10 V ${height - 10} A 9.2 9.2 0 0 0 5.6 ${yBot} Z`;
}

function renderNodeCardSvg(opts: {
  readonly id: string;
  readonly unitId: string;
  readonly state: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly style: StateVisualStyle;
  readonly badgeWidth: number;
  readonly title: string;
  readonly subtitle: string;
  readonly subtitleY: number;
  readonly ariaName: string;
  readonly extraClasses?: string;
  readonly dashedStroke?: string;
  readonly bodySvg: string;
}): string {
  const { style, width, height, badgeWidth } = opts;
  const badgeX = width - badgeWidth - 10;
  const badgeTextX = badgeX + badgeWidth / 2;
  return [
    `<g class="dag-node${opts.extraClasses ?? ''}" data-node-id="${escapeHtml(opts.id)}" data-unit-id="${escapeHtml(opts.unitId)}" data-state="${opts.state}" transform="translate(${opts.x},${opts.y})" role="button" tabindex="0" aria-label="${escapeHtml(opts.ariaName)} (${style.label})">`,
    `  <rect class="dag-node-bg" x="0" y="0" width="${width}" height="${height}" rx="10" ry="10" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1.6"${opts.dashedStroke ?? ''} />`,
    `  <path class="dag-node-accent" d="${buildLeftAccentPath(height)}" fill="${style.accent}" />`,
    `  <rect class="dag-badge-bg" x="${badgeX}" y="8" width="${badgeWidth}" height="19" rx="9.5" fill="${style.badgeBg}" />`,
    `  <text class="dag-badge-text" x="${badgeTextX}" y="21" text-anchor="middle" font-size="10" font-weight="650" fill="${style.badgeText}">${style.symbol} ${escapeHtml(style.label)}</text>`,
    `  <text class="dag-node-title" x="14" y="22.5" font-size="12" font-weight="650" fill="#f8fafc">${escapeHtml(opts.title)}</text>`,
    `  <text class="dag-node-sub" x="14" y="${opts.subtitleY}" font-size="10.2" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">${escapeHtml(opts.subtitle)}</text>`,
    opts.bodySvg,
    '</g>',
  ].join('\n');
}

function buildTaskFooter(node: TaskGraphNode): string {
  if (node.taskKind === 'spine') return 'SPINE · unit skeleton';
  if (node.taskKind === 'integrate') return 'INTEGRATE · unit finalize';
  const hasTelemetry =
    (node.durationMs !== undefined && node.durationMs > 0)
    || (node.costUsd !== undefined && node.costUsd > 0)
    || (node.attempts !== undefined && node.attempts > 0);
  if (hasTelemetry) {
    const parts: string[] = [];
    if (node.durationMs !== undefined && node.durationMs > 0) {
      parts.push(formatCompactDuration(node.durationMs));
    }
    if (node.attempts !== undefined && node.attempts > 0) {
      parts.push(`${node.attempts}x`);
    }
    if (node.costUsd !== undefined && node.costUsd > 0) {
      parts.push(formatCostUsd(node.costUsd));
    }
    return parts.join(' · ');
  }
  const fallback: string[] = [truncateText(node.unitId, 14)];
  if (node.estimatedLines !== undefined) fallback.push(`~${node.estimatedLines}L`);
  if (node.difficulty !== undefined) fallback.push(node.difficulty);
  return fallback.join(' · ');
}

function renderTaskNodeSvg(node: TaskGraphNode, animateActive = true): string {
  const style = TASK_STATE_STYLES[node.state];
  const label = node.displayName || node.name || node.taskId;
  const pulseClass = animateActive && node.state === 'running' ? ' dag-node-running' : '';
  const kindClass = node.taskKind && node.taskKind !== 'task' ? ` dag-node-${node.taskKind}` : '';
  const dashedStroke =
    node.state === 'blocked'
      ? ' stroke-dasharray="5 3"'
      : node.taskKind === 'spine' || node.taskKind === 'integrate'
        ? ' stroke-dasharray="7 2.5"'
        : '';

  const wipBadge = node.wipCompleted
    ? `<g class="dag-wip-badge"><rect x="${node.width - 42}" y="${node.height - 22}" width="32" height="15" rx="7.5" fill="#134e4a" stroke="#2dd4bf" stroke-width="0.8" /><text x="${node.width - 26}" y="${node.height - 11.5}" text-anchor="middle" font-size="9" font-weight="700" fill="#ccfbf1">WIP</text></g>`
    : '<g class="dag-wip-badge"></g>';

  return renderNodeCardSvg({
    id: node.id,
    unitId: node.unitId,
    state: node.state,
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height,
    style,
    badgeWidth: 74,
    title: truncateText(label, 20),
    subtitle: truncateText(node.taskId, 28),
    subtitleY: 40,
    ariaName: node.taskId,
    extraClasses: `${kindClass}${pulseClass}`,
    dashedStroke,
    bodySvg: [
      `  <text class="dag-task-footer-text" x="14" y="${node.height - 12}" font-size="10.2" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#cbd5e1">${escapeHtml(truncateText(buildTaskFooter(node), node.wipCompleted ? 24 : 31))}</text>`,
      `  ${wipBadge}`,
    ].join('\n'),
  });
}

function renderUnitNodeSvg(node: UnitGraphNode, animateActive = true): string {
  const style = UNIT_STATE_STYLES[node.state];
  const total = Math.max(0, node.totalTasks);
  const completed = Math.min(total, Math.max(0, node.completedTasks));
  const wipCount = Math.min(completed, Math.max(0, node.wipCompletedTasks ?? 0));
  const publishedCount =
    node.publishedTasks !== undefined
      ? Math.min(total, Math.max(0, node.publishedTasks))
      : Math.max(0, completed - wipCount);
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;

  const barWidth = node.width - 28;
  const barY = node.height >= 92 ? 52 : 48;
  const pubW = total > 0 ? Math.round((barWidth * publishedCount) / total) : 0;
  const wipW = total > 0 ? Math.min(barWidth - pubW, Math.round((barWidth * wipCount) / total)) : 0;
  const activeCount = node.activeAgentCount ?? 0;
  const runW =
    total > 0 && activeCount > 0
      ? Math.min(barWidth - pubW - wipW, Math.max(4, Math.round((barWidth * Math.min(activeCount, total - completed)) / total)))
      : 0;
  const failW = node.state === 'failed' && pubW + wipW + runW < barWidth ? Math.min(barWidth - pubW - wipW - runW, 18) : 0;

  const modeTag = node.executionMode === 'wide-unit' ? 'wide' : 'serial';
  const progressText =
    wipCount > 0
      ? `${completed}/${total} (${pct}%) · +${wipCount} WIP`
      : `${completed}/${total} tasks (${pct}%) · ${modeTag}`;

  const rightParts: string[] = [];
  if (node.activePhase && node.state === 'in-progress') {
    rightParts.push(`● ${node.activePhase}`);
  } else {
    if (node.activeWallMs !== undefined && node.activeWallMs > 0) {
      rightParts.push(formatCompactDuration(node.activeWallMs));
    }
    if (node.costUsd !== undefined && node.costUsd > 0) {
      rightParts.push(formatCostUsd(node.costUsd));
    }
  }
  const footerRight = rightParts.join(' · ');

  const debtCount = node.openDebtCount ?? 0;
  const debtTip = `${debtCount} open Stage 3 audit-debt finding${debtCount === 1 ? '' : 's'} tracked for Stage 4 verification/oracle closure`;
  const debtBadge =
    debtCount > 0
      ? `<g class="dag-debt-badge"><title>${escapeHtml(debtTip)}</title><rect x="${node.width - 56}" y="30" width="46" height="15" rx="7.5" fill="#78350f" stroke="#fbbf24" stroke-width="0.7" /><text x="${node.width - 33}" y="40.5" text-anchor="middle" font-size="9" font-weight="700" fill="#fef3c7">▲ ${debtCount} debt</text></g>`
      : '<g class="dag-debt-badge"></g>';

  const row1Y = barY + 20;
  const row2Y = node.height - 9;
  const showSecondRow = node.height >= 92 && footerRight.length > 0;

  return renderNodeCardSvg({
    id: node.id,
    unitId: node.unitId,
    state: node.state,
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height,
    style,
    badgeWidth: 82,
    title: truncateText(node.name, 18),
    subtitle: truncateText(node.targetPath ?? node.unitId, debtCount > 0 ? 20 : 28),
    subtitleY: 40,
    ariaName: node.unitId,
    extraClasses: animateActive && node.state === 'in-progress' ? ' dag-node-running' : '',
    bodySvg: [
      `  ${debtBadge}`,
      `  <rect x="14" y="${barY}" width="${barWidth}" height="7" rx="3.5" fill="#090e1a" stroke="#334155" stroke-width="0.7" />`,
      `  <rect class="dag-bar-pub" x="14" y="${barY}" width="${pubW}" height="7" rx="3.5" fill="#10b981" />`,
      `  <rect class="dag-bar-wip" x="${14 + pubW}" y="${barY}" width="${wipW}" height="7" rx="2" fill="#14b8a6" />`,
      `  <rect class="dag-bar-run" x="${14 + pubW + wipW}" y="${barY}" width="${runW}" height="7" rx="2" fill="#3b82f6" />`,
      `  <rect class="dag-bar-fail" x="${14 + pubW + wipW + runW}" y="${barY}" width="${failW}" height="7" rx="2" fill="#ef4444" />`,
      showSecondRow
        ? `  <text class="dag-unit-progress-text" x="14" y="${row1Y}" font-size="10.2" fill="#cbd5e1">${escapeHtml(progressText)}</text>\n`
          + `  <text class="dag-unit-footer-text" x="14" y="${row2Y}" font-size="10" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">${escapeHtml(truncateText(`${modeTag} · ${footerRight}`, 32))}</text>`
        : `  <text class="dag-unit-progress-text" x="14" y="${row1Y}" font-size="10.2" fill="#cbd5e1">${escapeHtml(truncateText(footerRight ? `${completed}/${total} (${pct}%) · ${footerRight}` : progressText, 34))}</text>`
          + `\n  <text class="dag-unit-footer-text" x="14" y="${row2Y}" font-size="10" fill="#94a3b8"></text>`,
    ].join('\n'),
  });
}

/**
 * Render a left-to-right task or unit dependency graph as an inline `<svg>`.
 */
export function renderGraphSvg(
  layout: TaskGraphLayout | UnitGraphLayout,
  mode: 'tasks' | 'units',
  animateActive = true,
): string {
  const prefix = `aamf-${mode}`;
  const groupsSvg =
    mode === 'tasks' && (layout as TaskGraphLayout).groups.length > 0
      ? `<g class="dag-groups">${(layout as TaskGraphLayout).groups.map((g) => renderUnitGroupSvg(g)).join('\n')}</g>`
      : '';
  const nodesSvg =
    mode === 'tasks'
      ? (layout as TaskGraphLayout).nodes.map((n) => renderTaskNodeSvg(n, animateActive)).join('\n')
      : (layout as UnitGraphLayout).nodes.map((n) => renderUnitNodeSvg(n, animateActive)).join('\n');

  return [
    `<svg class="dag-svg" id="dag-svg" xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" role="img" aria-label="Migration ${mode} dependency graph flowing left to right">`,
    renderSvgDefs(prefix),
    ...(groupsSvg ? [groupsSvg] : []),
    `<g class="dag-edges">${renderEdgesSvg(layout.edges, prefix, animateActive)}</g>`,
    `<g class="dag-nodes">${nodesSvg}</g>`,
    '</svg>',
  ].join('\n');
}
