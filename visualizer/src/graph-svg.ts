/**
 * Client-side ELK graph SVG construction and zero-flicker in-place DOM patching.
 *
 * @module visualizer/graph-svg
 */

import { byId, esc, fmtCompact, fmtCost, trunc } from './dom.js';
import type {
  GraphEdge,
  GraphScope,
  StateVisualStyle,
  TaskGraphLayout,
  TaskGraphNode,
  UnitGraphLayout,
  UnitGraphNode,
  VisualizerConfig,
} from './types.js';

export interface UnitCardTexts {
  readonly total: number;
  readonly completed: number;
  readonly wipCount: number;
  readonly pubCount: number;
  readonly pct: number;
  readonly modeTag: string;
  readonly progressText: string;
  readonly footerRight: string;
}

export function buildClientEdgesSvg(
  edges: readonly GraphEdge[],
  prefix: string,
  animateActive: boolean,
  edgeColors: Readonly<Record<string, string>>,
): string {
  return edges
    .map((edge) => {
      const color = edgeColors[edge.state] ?? '#475569';
      const dash =
        edge.state === 'active'
          ? ' stroke-dasharray="6 4"'
          : edge.state === 'blocked'
            ? ' stroke-dasharray="4 4"'
            : '';
      const strokeW =
        edge.kind === 'unit'
          ? edge.state === 'active'
            ? '2.6'
            : '2.1'
          : edge.state === 'active'
            ? '2.0'
            : '1.5';
      const cls = animateActive && edge.state === 'active' ? 'dag-edge dag-edge-active' : 'dag-edge';
      return (
        `<path class="${cls}" data-edge-from="${esc(edge.from)}" data-edge-to="${esc(edge.to)}" `
        + `data-edge-kind="${edge.kind ?? 'task'}" data-edge-state="${edge.state}" d="${edge.path}" `
        + `fill="none" stroke="${color}" stroke-width="${strokeW}" stroke-linejoin="round" `
        + `stroke-linecap="round"${dash} marker-end="url(#${prefix}-arrow-${edge.state})" />`
      );
    })
    .join('\n');
}

export function computeTaskFooterText(node: TaskGraphNode): string {
  if (node.taskKind === 'spine') return 'SPINE · unit skeleton';
  if (node.taskKind === 'integrate') return 'INTEGRATE · unit finalize';
  const hasTel =
    (node.durationMs ?? 0) > 0 || (node.costUsd ?? 0) > 0 || (node.attempts ?? 0) > 0;
  if (hasTel) {
    const parts: string[] = [];
    if ((node.durationMs ?? 0) > 0) parts.push(fmtCompact(node.durationMs ?? 0));
    if ((node.attempts ?? 0) > 0) parts.push(`${node.attempts}x`);
    if ((node.costUsd ?? 0) > 0) parts.push(fmtCost(node.costUsd ?? 0));
    return parts.join(' · ');
  }
  const fb: string[] = [trunc(node.unitId, 14)];
  if (node.estimatedLines != null) fb.push(`~${node.estimatedLines}L`);
  if (node.difficulty) fb.push(node.difficulty);
  return fb.join(' · ');
}

function executionModeTag(mode: UnitGraphNode['executionMode']): string {
  if (mode === 'wide-unit') return 'wide';
  if (mode === 'unrecorded') return 'mode unrecorded';
  return 'serial';
}

export function computeUnitCardTexts(node: UnitGraphNode): UnitCardTexts {
  const total = Math.max(0, node.totalTasks || 0);
  const completed = Math.min(total, Math.max(0, node.completedTasks || 0));
  const wipCount = Math.min(completed, Math.max(0, node.wipCompletedTasks ?? 0));
  const pubCount =
    node.publishedTasks != null
      ? Math.min(total, Math.max(0, node.publishedTasks))
      : Math.max(0, completed - wipCount);
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  const modeTag = executionModeTag(node.executionMode);
  const progressText =
    wipCount > 0
      ? `${completed}/${total} (${pct}%) · +${wipCount} WIP`
      : `${completed}/${total} tasks (${pct}%) · ${modeTag}`;
  const rightParts: string[] = [];
  if (node.activePhase && node.state === 'in-progress') {
    rightParts.push(`● ${node.activePhase}`);
  } else {
    if ((node.activeWallMs ?? 0) > 0) rightParts.push(fmtCompact(node.activeWallMs ?? 0));
    if ((node.costUsd ?? 0) > 0) rightParts.push(fmtCost(node.costUsd ?? 0));
  }
  return {
    total,
    completed,
    wipCount,
    pubCount,
    pct,
    modeTag,
    progressText,
    footerRight: rightParts.join(' · '),
  };
}

function getStyle(
  table: Readonly<Record<string, StateVisualStyle>>,
  key: string,
): StateVisualStyle {
  return (
    table[key]
    ?? table.pending
    ?? {
      state: key,
      label: key,
      symbol: '○',
      description: key,
      fill: '#111827',
      stroke: '#475569',
      accent: '#64748b',
      badgeBg: '#1e293b',
      badgeText: '#cbd5e1',
      edgeStroke: '#475569',
    }
  );
}

export function buildClientGraphSvg(
  layout: UnitGraphLayout | TaskGraphLayout,
  scope: GraphScope,
  animateActive: boolean,
  config: Pick<VisualizerConfig, 'edgeColors' | 'unitStyles' | 'taskStyles'>,
): string {
  const isUnits = scope === 'units';
  const prefix = isUnits ? 'aamf-units' : 'aamf-tasks';
  const markers = Object.entries(config.edgeColors)
    .map(
      ([st, col]) =>
        `<marker id="${prefix}-arrow-${st}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${col}" /></marker>`,
    )
    .join('');

  let groupsSvg = '';
  if (!isUnits) {
    const taskLayout = layout as TaskGraphLayout;
    if (Array.isArray(taskLayout.groups) && taskLayout.groups.length > 0) {
      groupsSvg =
        '<g class="dag-groups">'
        + taskLayout.groups
          .map((g) => {
            const sty = getStyle(config.unitStyles, g.state);
            const modeTag = executionModeTag(g.executionMode);
            const maxChars = Math.max(16, Math.floor((g.width - 290) / 7.2));
            const title = esc(trunc(`${g.name} (${g.unitId})`, maxChars));
            const rp = [`${g.completedTasks}/${g.totalTasks}`];
            if ((g.wipCompletedTasks ?? 0) > 0) rp.push(`+${g.wipCompletedTasks} WIP`);
            rp.push(modeTag);
            if ((g.activeWallMs ?? 0) > 0) rp.push(fmtCompact(g.activeWallMs ?? 0));
            if ((g.costUsd ?? 0) > 0) rp.push(fmtCost(g.costUsd ?? 0));
            return (
              `<g class="dag-group" data-group-unit="${esc(g.unitId)}" data-unit-state="${g.state}" data-full-height="${g.height}" data-header-height="${g.headerHeight}" transform="translate(${g.x},${g.y})">`
              + `<rect class="dag-group-bg" x="0" y="0" width="${g.width}" height="${g.height}" rx="12" ry="12" fill="#0d1527" fill-opacity="0.86" stroke="${sty.stroke}" stroke-opacity="0.45" stroke-width="1.4" />`
              + `<path class="dag-group-header-fill" d="M 12 0 H ${g.width - 12} Q ${g.width} 0 ${g.width} 12 V ${g.headerHeight} H 0 V 12 Q 0 0 12 0 Z" fill="${sty.fill}" fill-opacity="0.78" />`
              + `<line class="dag-group-divider" x1="0" y1="${g.headerHeight}" x2="${g.width}" y2="${g.headerHeight}" stroke="${sty.stroke}" stroke-opacity="0.28" stroke-width="1" />`
              + `<g class="dag-group-toggle" data-collapse-unit="${esc(g.unitId)}" role="button" tabindex="0">`
              + `<rect class="dag-group-toggle-bg" x="8" y="10" width="22" height="22" rx="6" fill="#090e1a" fill-opacity="0.65" stroke="${sty.stroke}" stroke-opacity="0.35" stroke-width="1" />`
              + '<text class="dag-group-chevron" x="19" y="25" text-anchor="middle" font-size="11" font-weight="700" fill="#cbd5e1">▾</text></g>'
              + `<rect class="dag-group-badge-bg" x="36" y="11" width="78" height="20" rx="10" fill="${sty.badgeBg}" />`
              + `<text class="dag-group-badge-text" x="75" y="24.5" text-anchor="middle" font-size="10.5" font-weight="600" fill="${sty.badgeText}">${sty.symbol} ${esc(sty.label)}</text>`
              + `<text class="dag-group-title" x="122" y="25" font-size="12.5" font-weight="700" fill="#f1f5f9">${title}</text>`
              + `<text class="dag-group-meta" x="${g.width - 14}" y="25" text-anchor="end" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">${esc(rp.join(' · '))}</text>`
              + '</g>'
            );
          })
          .join('\n')
        + '</g>';
    }
  }

  const nodesSvg = isUnits
    ? (layout as UnitGraphLayout).nodes
        .map((n) => {
          const sty = getStyle(config.unitStyles, n.state);
          const info = computeUnitCardTexts(n);
          const barW = n.width - 28;
          const barY = n.height >= 92 ? 52 : 48;
          const pubW = info.total > 0 ? Math.round((barW * info.pubCount) / info.total) : 0;
          const wipW =
            info.total > 0
              ? Math.min(barW - pubW, Math.round((barW * info.wipCount) / info.total))
              : 0;
          const activeAgents = n.activeAgentCount ?? 0;
          const runW =
            info.total > 0 && activeAgents > 0
              ? Math.min(
                  barW - pubW - wipW,
                  Math.max(
                    4,
                    Math.round((barW * Math.min(activeAgents, info.total - info.completed)) / info.total),
                  ),
                )
              : 0;
          const failW =
            n.state === 'failed' && pubW + wipW + runW < barW
              ? Math.min(barW - pubW - wipW - runW, 18)
              : 0;
          const debt = n.openDebtCount ?? 0;
          const debtTip = `${debt} open Stage 3 audit-debt finding${debt === 1 ? '' : 's'} tracked for Stage 4 verification/oracle closure`;
          const debtBadge =
            debt > 0
              ? `<g class="dag-debt-badge"><title>${esc(debtTip)}</title><rect x="${n.width - 56}" y="30" width="46" height="15" rx="7.5" fill="#78350f" stroke="#fbbf24" stroke-width="0.7" /><text x="${n.width - 33}" y="40.5" text-anchor="middle" font-size="9" font-weight="700" fill="#fef3c7">▲ ${debt} debt</text></g>`
              : '<g class="dag-debt-badge"></g>';
          const showTwo = n.height >= 92 && info.footerRight.length > 0;
          const bx = n.width - 92;
          return (
            `<g class="dag-node${animateActive && n.state === 'in-progress' ? ' dag-node-running' : ''}" data-node-id="${esc(n.id)}" data-unit-id="${esc(n.unitId)}" data-state="${n.state}" transform="translate(${n.x},${n.y})" role="button" tabindex="0">`
            + `<rect class="dag-node-bg" x="0" y="0" width="${n.width}" height="${n.height}" rx="10" ry="10" fill="${sty.fill}" stroke="${sty.stroke}" stroke-width="1.6" />`
            + `<path class="dag-node-accent" d="M 5.6 1.92 A 9.2 9.2 0 0 0 0.8 10 V ${n.height - 10} A 9.2 9.2 0 0 0 5.6 ${(n.height - 1.92).toFixed(2)} Z" fill="${sty.accent}" />`
            + `<rect class="dag-badge-bg" x="${bx}" y="8" width="82" height="19" rx="9.5" fill="${sty.badgeBg}" />`
            + `<text class="dag-badge-text" x="${bx + 41}" y="21" text-anchor="middle" font-size="10" font-weight="650" fill="${sty.badgeText}">${sty.symbol} ${esc(sty.label)}</text>`
            + `<text class="dag-node-title" x="14" y="22.5" font-size="12" font-weight="650" fill="#f8fafc">${esc(trunc(n.name, 18))}</text>`
            + `<text class="dag-node-sub" x="14" y="40" font-size="10.2" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">${esc(trunc(n.targetPath || n.unitId, debt > 0 ? 20 : 28))}</text>`
            + debtBadge
            + `<rect x="14" y="${barY}" width="${barW}" height="7" rx="3.5" fill="#090e1a" stroke="#334155" stroke-width="0.7" />`
            + `<rect class="dag-bar-pub" x="14" y="${barY}" width="${pubW}" height="7" rx="3.5" fill="#10b981" />`
            + `<rect class="dag-bar-wip" x="${14 + pubW}" y="${barY}" width="${wipW}" height="7" rx="2" fill="#14b8a6" />`
            + `<rect class="dag-bar-run" x="${14 + pubW + wipW}" y="${barY}" width="${runW}" height="7" rx="2" fill="#3b82f6" />`
            + `<rect class="dag-bar-fail" x="${14 + pubW + wipW + runW}" y="${barY}" width="${failW}" height="7" rx="2" fill="#ef4444" />`
            + `<text class="dag-unit-progress-text" x="14" y="${barY + 20}" font-size="10.2" fill="#cbd5e1">${esc(showTwo ? info.progressText : trunc(info.footerRight ? `${info.completed}/${info.total} (${info.pct}%) · ${info.footerRight}` : info.progressText, 34))}</text>`
            + `<text class="dag-unit-footer-text" x="14" y="${n.height - 9}" font-size="10" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">${esc(showTwo ? trunc(`${info.modeTag} · ${info.footerRight}`, 32) : '')}</text>`
            + '</g>'
          );
        })
        .join('\n')
    : (layout as TaskGraphLayout).nodes
        .map((n) => {
          const sty = getStyle(config.taskStyles, n.state);
          const label = n.displayName || n.name || n.taskId;
          const pulse = animateActive && n.state === 'running' ? ' dag-node-running' : '';
          const kindCls = n.taskKind && n.taskKind !== 'task' ? ` dag-node-${n.taskKind}` : '';
          const dash =
            n.state === 'blocked'
              ? ' stroke-dasharray="5 3"'
              : n.taskKind === 'spine' || n.taskKind === 'integrate'
                ? ' stroke-dasharray="7 2.5"'
                : '';
          const bx = n.width - 84;
          const wip = n.wipCompleted
            ? `<g class="dag-wip-badge"><rect x="${n.width - 42}" y="${n.height - 22}" width="32" height="15" rx="7.5" fill="#134e4a" stroke="#2dd4bf" stroke-width="0.8" /><text x="${n.width - 26}" y="${n.height - 11.5}" text-anchor="middle" font-size="9" font-weight="700" fill="#ccfbf1">WIP</text></g>`
            : '<g class="dag-wip-badge"></g>';
          return (
            `<g class="dag-node${kindCls}${pulse}" data-node-id="${esc(n.id)}" data-unit-id="${esc(n.unitId)}" data-state="${n.state}" transform="translate(${n.x},${n.y})" role="button" tabindex="0">`
            + `<rect class="dag-node-bg" x="0" y="0" width="${n.width}" height="${n.height}" rx="10" ry="10" fill="${sty.fill}" stroke="${sty.stroke}" stroke-width="1.6"${dash} />`
            + `<path class="dag-node-accent" d="M 5.6 1.92 A 9.2 9.2 0 0 0 0.8 10 V ${n.height - 10} A 9.2 9.2 0 0 0 5.6 ${(n.height - 1.92).toFixed(2)} Z" fill="${sty.accent}" />`
            + `<rect class="dag-badge-bg" x="${bx}" y="8" width="74" height="19" rx="9.5" fill="${sty.badgeBg}" />`
            + `<text class="dag-badge-text" x="${bx + 37}" y="21" text-anchor="middle" font-size="10" font-weight="650" fill="${sty.badgeText}">${sty.symbol} ${esc(sty.label)}</text>`
            + `<text class="dag-node-title" x="14" y="22.5" font-size="12" font-weight="650" fill="#f8fafc">${esc(trunc(label, 20))}</text>`
            + `<text class="dag-node-sub" x="14" y="40" font-size="10.2" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">${esc(trunc(n.taskId, 28))}</text>`
            + `<text class="dag-task-footer-text" x="14" y="${n.height - 12}" font-size="10.2" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#cbd5e1">${esc(trunc(computeTaskFooterText(n), n.wipCompleted ? 24 : 31))}</text>`
            + wip
            + '</g>'
          );
        })
        .join('\n');

  return (
    `<svg class="dag-svg" id="dag-svg" xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}">`
    + `<defs>${markers}</defs>`
    + groupsSvg
    + `<g class="dag-edges">${buildClientEdgesSvg(layout.edges, prefix, animateActive, config.edgeColors)}</g>`
    + `<g class="dag-nodes">${nodesSvg}</g>`
    + '</svg>'
  );
}

export function patchGraphSvgInPlace(
  layout: UnitGraphLayout | TaskGraphLayout,
  scope: GraphScope,
  animateActive: boolean,
  config: Pick<VisualizerConfig, 'edgeColors' | 'unitStyles' | 'taskStyles'>,
): boolean {
  const svg = byId('dag-svg');
  if (!svg) return false;
  const isUnits = scope === 'units';
  const prefix = isUnits ? 'aamf-units' : 'aamf-tasks';
  const nodeMap = new Map<string, UnitGraphNode | TaskGraphNode>(
    layout.nodes.map((n) => [n.id, n]),
  );
  const nodeEls = svg.querySelectorAll<SVGElement>('.dag-node[data-node-id]');
  if (nodeEls.length !== layout.nodes.length) return false;

  nodeEls.forEach((el) => {
    const id = el.dataset.nodeId;
    const n = id ? nodeMap.get(id) : undefined;
    if (!n) return;
    const sty = getStyle(isUnits ? config.unitStyles : config.taskStyles, n.state);
    el.dataset.state = n.state;
    el.classList.toggle(
      'dag-node-running',
      animateActive && (isUnits ? n.state === 'in-progress' : n.state === 'running'),
    );
    const bg = el.querySelector('.dag-node-bg');
    if (bg) {
      bg.setAttribute('fill', sty.fill);
      bg.setAttribute('stroke', sty.stroke);
      if (n.state === 'blocked') {
        bg.setAttribute('stroke-dasharray', '5 3');
      } else if (!isUnits && ((n as TaskGraphNode).taskKind === 'spine' || (n as TaskGraphNode).taskKind === 'integrate')) {
        bg.setAttribute('stroke-dasharray', '7 2.5');
      } else {
        bg.removeAttribute('stroke-dasharray');
      }
    }
    const acc = el.querySelector('.dag-node-accent');
    if (acc) acc.setAttribute('fill', sty.accent);
    const bbg = el.querySelector('.dag-badge-bg');
    if (bbg) bbg.setAttribute('fill', sty.badgeBg);
    const btxt = el.querySelector('.dag-badge-text');
    if (btxt) {
      btxt.setAttribute('fill', sty.badgeText);
      btxt.textContent = `${sty.symbol} ${sty.label}`;
    }

    if (isUnits) {
      const unitNode = n as UnitGraphNode;
      const info = computeUnitCardTexts(unitNode);
      const barW = unitNode.width - 28;
      const pubW = info.total > 0 ? Math.round((barW * info.pubCount) / info.total) : 0;
      const wipW =
        info.total > 0
          ? Math.min(barW - pubW, Math.round((barW * info.wipCount) / info.total))
          : 0;
      const activeAgents = unitNode.activeAgentCount ?? 0;
      const runW =
        info.total > 0 && activeAgents > 0
          ? Math.min(
              barW - pubW - wipW,
              Math.max(
                4,
                Math.round((barW * Math.min(activeAgents, info.total - info.completed)) / info.total),
              ),
            )
          : 0;
      const failW =
        unitNode.state === 'failed' && pubW + wipW + runW < barW
          ? Math.min(barW - pubW - wipW - runW, 18)
          : 0;

      const pEl = el.querySelector('.dag-bar-pub');
      if (pEl) pEl.setAttribute('width', String(pubW));
      const wEl = el.querySelector('.dag-bar-wip');
      if (wEl) {
        wEl.setAttribute('x', String(14 + pubW));
        wEl.setAttribute('width', String(wipW));
      }
      const rEl = el.querySelector('.dag-bar-run');
      if (rEl) {
        rEl.setAttribute('x', String(14 + pubW + wipW));
        rEl.setAttribute('width', String(runW));
      }
      const fEl = el.querySelector('.dag-bar-fail');
      if (fEl) {
        fEl.setAttribute('x', String(14 + pubW + wipW + runW));
        fEl.setAttribute('width', String(failW));
      }
      const showTwo = unitNode.height >= 92 && info.footerRight.length > 0;
      const ptEl = el.querySelector('.dag-unit-progress-text');
      if (ptEl) {
        ptEl.textContent = showTwo
          ? info.progressText
          : trunc(
              info.footerRight
                ? `${info.completed}/${info.total} (${info.pct}%) · ${info.footerRight}`
                : info.progressText,
              34,
            );
      }
      const ftEl = el.querySelector('.dag-unit-footer-text');
      if (ftEl) {
        ftEl.textContent = showTwo ? trunc(`${info.modeTag} · ${info.footerRight}`, 32) : '';
      }
      const debt = unitNode.openDebtCount ?? 0;
      const debtEl = el.querySelector('.dag-debt-badge');
      if (debtEl) {
        const debtTip = `${debt} open Stage 3 audit-debt finding${debt === 1 ? '' : 's'} tracked for Stage 4 verification/oracle closure`;
        debtEl.innerHTML =
          debt > 0
            ? `<title>${esc(debtTip)}</title><rect x="${unitNode.width - 56}" y="30" width="46" height="15" rx="7.5" fill="#78350f" stroke="#fbbf24" stroke-width="0.7" /><text x="${unitNode.width - 33}" y="40.5" text-anchor="middle" font-size="9" font-weight="700" fill="#fef3c7">▲ ${debt} debt</text>`
            : '';
      }
      const subEl = el.querySelector('.dag-node-sub');
      if (subEl) {
        subEl.textContent = trunc(unitNode.targetPath || unitNode.unitId, debt > 0 ? 20 : 28);
      }
    } else {
      const taskNode = n as TaskGraphNode;
      const ftEl = el.querySelector('.dag-task-footer-text');
      if (ftEl) {
        ftEl.textContent = trunc(
          computeTaskFooterText(taskNode),
          taskNode.wipCompleted ? 24 : 31,
        );
      }
      const wipEl = el.querySelector('.dag-wip-badge');
      if (wipEl) {
        wipEl.innerHTML = taskNode.wipCompleted
          ? `<rect x="${taskNode.width - 42}" y="${taskNode.height - 22}" width="32" height="15" rx="7.5" fill="#134e4a" stroke="#2dd4bf" stroke-width="0.8" /><text x="${taskNode.width - 26}" y="${taskNode.height - 11.5}" text-anchor="middle" font-size="9" font-weight="700" fill="#ccfbf1">WIP</text>`
          : '';
      }
    }
  });

  const edgeMap = new Map(layout.edges.map((e) => [`${e.from}->${e.to}`, e]));
  svg.querySelectorAll<SVGElement>('.dag-edge[data-edge-from]').forEach((el) => {
    const edge = edgeMap.get(`${el.dataset.edgeFrom ?? ''}->${el.dataset.edgeTo ?? ''}`);
    if (!edge) return;
    const color = config.edgeColors[edge.state] ?? '#475569';
    const edgeKind = edge.kind ?? el.dataset.edgeKind ?? (isUnits ? 'unit' : 'task');
    const strokeW =
      edgeKind === 'unit'
        ? edge.state === 'active'
          ? '2.6'
          : '2.1'
        : edge.state === 'active'
          ? '2.0'
          : '1.5';
    el.dataset.edgeState = edge.state;
    el.setAttribute('stroke', color);
    el.setAttribute('stroke-width', strokeW);
    el.setAttribute('marker-end', `url(#${prefix}-arrow-${edge.state})`);
    if (edge.state === 'active') el.setAttribute('stroke-dasharray', '6 4');
    else if (edge.state === 'blocked') el.setAttribute('stroke-dasharray', '4 4');
    else el.removeAttribute('stroke-dasharray');
    el.classList.toggle('dag-edge-active', animateActive && edge.state === 'active');
  });

  if (!isUnits) {
    const taskLayout = layout as TaskGraphLayout;
    if (Array.isArray(taskLayout.groups)) {
      const groupMap = new Map(taskLayout.groups.map((g) => [g.unitId, g]));
      svg.querySelectorAll<SVGElement>('.dag-group[data-group-unit]').forEach((el) => {
        const g = el.dataset.groupUnit ? groupMap.get(el.dataset.groupUnit) : undefined;
        if (!g) return;
        const sty = getStyle(config.unitStyles, g.state);
        el.dataset.unitState = g.state;
        const bg = el.querySelector('.dag-group-bg');
        if (bg) bg.setAttribute('stroke', sty.stroke);
        const hf = el.querySelector('.dag-group-header-fill');
        if (hf) hf.setAttribute('fill', sty.fill);
        const div = el.querySelector('.dag-group-divider');
        if (div) div.setAttribute('stroke', sty.stroke);
        const togRect = el.querySelector('.dag-group-toggle-bg, .dag-group-toggle rect');
        if (togRect) togRect.setAttribute('stroke', sty.stroke);
        const bbg = el.querySelector('.dag-group-badge-bg');
        if (bbg) bbg.setAttribute('fill', sty.badgeBg);
        const btxt = el.querySelector('.dag-group-badge-text');
        if (btxt) {
          btxt.setAttribute('fill', sty.badgeText);
          btxt.textContent = `${sty.symbol} ${sty.label}`;
        }
        const rp = [`${g.completedTasks}/${g.totalTasks}`];
        if ((g.wipCompletedTasks ?? 0) > 0) rp.push(`+${g.wipCompletedTasks} WIP`);
        rp.push(executionModeTag(g.executionMode));
        if ((g.activeWallMs ?? 0) > 0) rp.push(fmtCompact(g.activeWallMs ?? 0));
        if ((g.costUsd ?? 0) > 0) rp.push(fmtCost(g.costUsd ?? 0));
        const metaEl = el.querySelector('.dag-group-meta');
        if (metaEl) metaEl.textContent = rp.join(' · ');
      });
    }
  }
  return true;
}
