import type { FlowNode, State, Usage } from '../model.ts';
import { count, coverage, duration, clock, dash, measured, money, plural, tone } from '../scene/format.ts';
import { loreFileId, loreModuleId, type LoreModel } from '../scene/lore.ts';
import { active, end, gateStatus, running, sessionState, summarizeSteps, wall, type Ctx, type StepOrdinal } from './context.ts';
import type { Details } from './details.ts';
import { clip, h } from './dom.ts';

export type Tab = 'overview' | 'attempts' | 'agents' | 'checks';

export interface Subject {
  id: string;
  kind: 'node' | 'group' | 'session' | 'lore-file' | 'lore-module';
  title: string;
  subtitle: string;
  state: State;
  outcome: string | null;
  attempts: number[];
  retries: number;
  findings: number;
  usage: Usage;
  started: number | null;
  ended: number | null;
}

export interface InspectorHost {
  pick(id: string, kind: 'node' | 'group' | 'lore-file' | 'lore-module'): void;
  close(): void;
}

const tabs: [Tab, string][] = [['overview', 'Overview'], ['attempts', 'Steps'], ['agents', 'Agents'], ['checks', 'Checks']];

const chip = (text: string, kind = 'neutral') => h('span', { class: `chip c-${kind}` }, text);
const stateChip = (state: string) => h('span', { class: `chip s-${state}` }, state);

function stat(label: string, value: string, note = '') {
  return h('div', { class: 'stat' }, h('span', { class: 'sl' }, label), h('strong', {}, value), note && h('small', {}, note));
}

function pre(text: string, label = '') {
  return h('div', { class: 'pre' }, label && h('span', { class: 'pl' }, label), h('pre', {}, text));
}

const json = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2);

const limit = 200;

interface Section { title: string | null; state?: State; ids: number[] }
interface Listed { id: number; label: string; note: string | null }

export class Inspector {
  readonly root: HTMLElement;
  private body: HTMLElement;
  private head: HTMLElement;
  private strip: HTMLElement;
  private tab: Tab = 'overview';
  private ctx!: Ctx;
  private loreModel: LoreModel | null = null;
  private subject: Subject | null = null;
  private fingerprint = '';
  private scroll = new Map<Tab, number>();

  private host: InspectorHost;
  private details: () => Details;

  constructor(host: InspectorHost, details: () => Details) {
    this.host = host;
    this.details = details;
    this.head = h('header', { class: 'ih' });
    this.strip = h('nav', { class: 'tabs', role: 'tablist' });
    this.body = h('div', { class: 'ib' });
    this.root = h('aside', { class: 'inspector', 'aria-label': 'Details', hidden: true }, this.head, this.strip, this.body);
  }

  show(ctx: Ctx, subject: Subject | null, loreModel: LoreModel | null = null) {
    this.ctx = ctx;
    this.loreModel = loreModel;
    const previous = this.subject?.id;
    this.subject = subject;
    this.root.hidden = !subject;
    if (!subject) return;
    const print = [
      ctx.run.id, ctx.run.revision, subject.id, subject.state, subject.outcome, subject.retries,
      subject.usage.cost.total, subject.usage.calls, subject.ended,
      subject.attempts.map(id => `${id}:${ctx.steps.get(id)?.outcome}:${ctx.steps.get(id)?.endedAt}`).join(','),
    ].join('|');
    if (print === this.fingerprint) return;
    this.fingerprint = print;
    if (previous !== subject.id) this.scroll.clear();
    this.render();
    void this.fetch();
  }

  setTab(tab: Tab) {
    this.scroll.set(this.tab, this.body.scrollTop);
    this.tab = tab;
    this.fingerprint = '';
    if (this.subject) this.show(this.ctx, this.subject, this.loreModel);
  }

  private async fetch() {
    const subject = this.subject;
    if (!subject || this.tab === 'overview') return;
    const ids = this.listed(subject, this.ctx).slice(0, limit).map(r => r.id);
    if (!ids.length) return;
    const open = new Set(ids.filter(id => {
      const s = this.ctx.steps.get(id);
      return s !== undefined && running(this.ctx, s);
    }));
    if (!await this.details().load(ids, open) || this.subject?.id !== subject.id) return;
    this.render();
    const details = this.details();
    if (ids.some(id => {
      const s = this.ctx.steps.get(id);
      return s !== undefined && details.provisional(id) && !running(this.ctx, s);
    })) void this.fetch();
  }

  private render() {
    const s = this.subject!;
    const c = this.ctx;
    this.head.replaceChildren(
      h('div', { class: 'ih-row' }, h('h2', {}, s.title), h('button', { class: 'x', title: 'Close', 'aria-label': 'Close', onclick: () => { this.host.close(); } }, '×')),
      h('div', { class: 'ih-row sub' }, stateChip(s.state), s.outcome && chip(s.outcome, tone(s.outcome)), h('span', { class: 'muted' }, s.subtitle)),
    );
    const loreOnly = s.kind === 'lore-file' || s.kind === 'lore-module';
    this.strip.hidden = loreOnly;
    if (!loreOnly) {
      this.strip.replaceChildren(...tabs.map(([key, label]) => h('button', {
        role: 'tab', 'aria-selected': String(key === this.tab), class: key === this.tab ? 'on' : '',
        onclick: () => { this.setTab(key); },
      }, label, key === 'attempts' && s.attempts.length ? h('span', { class: 'count' }, s.attempts.length) : null)));
    }
    const view = loreOnly
      ? this.loreDetail(s, c)
      : { overview: () => this.overview(s, c), attempts: () => this.attempts(s, c), agents: () => this.agents(s, c), checks: () => this.checks(s, c) }[this.tab]();
    this.body.replaceChildren(view);
    this.body.scrollTop = this.scroll.get(this.tab) ?? 0;
  }

  private sections(s: Subject, c: Ctx): Section[] {
    if (s.kind === 'node') return [{ title: null, ids: s.attempts }];
    if (s.kind === 'group' && c.groups.get(s.id)?.kind !== 'stage') {
      return c.run.flow.nodes.filter(n => n.group === s.id && n.attempts.length)
        .map(n => ({ title: n.label, state: n.state, ids: n.attempts }));
    }
    const byName = Map.groupBy(s.attempts.map(id => c.steps.get(id)!).filter(Boolean), step => step.name);
    return [...byName].map(([name, rows]) => ({ title: name, ids: rows.map(r => r.id) }));
  }

  private note(text: string) {
    return h('p', { class: 'note' }, text);
  }

  private overview(s: Subject, c: Ctx) {
    const u = s.usage;
    const out = h('div', { class: 'pane' });
    const wallTime = wall(c, s);
    const counts = summarizeSteps(c, s.attempts);
    const attemptNote = [
      counts.retries ? plural(counts.retries, 'retry', 'retries') : 'no retries',
      counts.deterministic ? plural(counts.deterministic, 'deterministic step') : '',
    ].filter(Boolean).join(' · ');
    out.append(h('div', { class: 'stats' },
      stat('Wall time', duration(wallTime), s.started === null ? '' : `since ${clock(s.started)}`),
      stat('Active time', s.attempts.length ? duration(active(c, s.attempts)) : dash, 'sum of step spans'),
      stat('Cost', measured(u.cost, money), coverage(u.calls, u.cost)),
      stat('Tokens in / out', `${measured(u.input, count)} / ${measured(u.output, count)}`,
        [`cache ${measured(u.cacheRead, count)} read · ${measured(u.cacheWrite, count)} written`, coverage(u.calls, u.input, u.output, u.cacheRead, u.cacheWrite)].filter(Boolean).join(' · ')),
      stat('Agent calls', String(u.calls)),
      stat('Steps', String(counts.attempts), attemptNote),
      s.findings ? stat('Findings', String(s.findings)) : null,
    ));
    if (s.kind === 'node') out.append(...this.nodeDetail(c.nodes.get(s.id)!, c));
    else if (s.kind === 'group') out.append(...this.groupDetail(s.id, c));
    else out.append(...this.sessionDetail(s.id.slice(8), c));
    return out;
  }

  private link(id: string, kind: 'node' | 'group' | 'lore-file' | 'lore-module', text: string, state?: string) {
    return h('button', { class: 'link', onclick: () => { this.host.pick(id, kind); } }, state && h('i', { class: `sd s-${state}` }), text);
  }

  private loreDetail(s: Subject, c: Ctx) {
    const out = h('div', { class: 'pane' });
    const model = this.loreModel;
    if (!model) return this.note('No Lore index is loaded yet for this run.');
    if (s.kind === 'lore-file') {
      const file = model.files.find(item => item.id === s.id);
      const mapping = model.mappings.find(item => item.fileId === s.id);
      if (!file) return this.note('Source file not found in the Lore index.');
      out.append(h('div', { class: 'stats' },
        stat('Lines', String(file.lines)),
        stat('Declarations', String(file.declarations)),
        stat('Seams in / out', `${file.incoming} / ${file.outgoing}`),
        stat('Unresolved refs', String(file.unresolved)),
      ));
      const badges: HTMLElement[] = [];
      if (file.entryPoint) badges.push(chip('entry point', 'run'));
      if (file.inCycle) badges.push(chip('in cycle', 'warn'));
      if (file.moduleId !== null) badges.push(this.link(loreModuleId(file.moduleId), 'lore-module', `module ${file.moduleId}`));
      if (badges.length) out.append(h('section', {}, h('div', { class: 'chips' }, ...badges)));
      if (mapping && (mapping.unitIds.length || mapping.targetPaths.length || mapping.ownerships.length)) {
        const items: HTMLElement[] = [];
        if (mapping.unitIds.length) {
          items.push(h('div', { class: 'links' },
            mapping.unitIds.length > 1 ? 'Units: ' : 'Unit: ',
            ...mapping.unitIds.map(id => this.link(`unit:${id}`, 'group', id, c.groups.get(`unit:${id}`)?.state))));
        }
        if (mapping.mappedPath) items.push(h('p', { class: 'muted' }, `Mapped path: ${mapping.mappedPath}`));
        if (mapping.ownerships.length) {
          items.push(h('ul', { class: 'steps' }, ...mapping.ownerships.map(own => {
            const parts: string[] = [];
            if (own.symbolNames.length) parts.push(own.symbolNames.join(', '));
            if (own.ranges.length) parts.push(own.ranges.map(r => `${r.start}–${r.end}`).join(', '));
            if (own.includeRemainder) parts.push('+remainder');
            return h('li', {},
              this.link(`unit:${own.unitId}`, 'group', own.unitId, c.groups.get(`unit:${own.unitId}`)?.state),
              h('span', { class: 'muted' }, parts.join(' · ') || 'owned'));
          })));
        }
        if (mapping.tasks.length) items.push(h('div', { class: 'links' }, 'Tasks: ', ...mapping.tasks.map(t =>
          this.link(`task:${t.id}`, 'node', t.id, t.accepted ? 'done' : 'ready'))));
        out.append(h('section', {}, h('h3', {}, 'Target mapping'), ...items));
      }
      const incoming = model.edges.filter(edge => edge.to === file.id);
      const outgoing = model.edges.filter(edge => edge.from === file.id);
      const seamList = (title: string, edges: typeof incoming, target: 'from' | 'to') => edges.length
        ? h('section', {}, h('h3', {}, `${title} (${edges.length})`), h('ul', { class: 'steps' }, ...edges.slice(0, 40).map(edge => {
          const other = target === 'from' ? edge.fromFile : edge.toFile;
          const tags = [...edge.kinds, edge.cycle ? 'cycle' : null, edge.broken ? 'seam-break' : null, edge.crossUnit ? 'cross-unit' : null].filter(Boolean).join(', ');
          return h('li', {}, this.link(loreFileId(other), 'lore-file', other), h('span', { class: 'muted' }, `${edge.seams.length} · ${tags}`));
        })), edges.length > 40 ? h('p', { class: 'muted' }, `+${edges.length - 40} more`) : null)
        : null;
      const inBox = seamList('Incoming seams', incoming, 'from');
      const outBox = seamList('Outgoing seams', outgoing, 'to');
      if (inBox) out.append(inBox);
      if (outBox) out.append(outBox);
      return out;
    }
    const mod = model.modules.find(item => item.id === s.id);
    if (!mod) return this.note('Module not found in the Lore index.');
    out.append(h('div', { class: 'stats' },
      stat('Files', String(mod.files.length)),
      stat('Total lines', String(mod.totalLines)),
      stat('Symbols', String(mod.symbolCount)),
      stat('Status', mod.inCycle ? 'in cycle' : 'acyclic'),
    ));
    if (mod.symbols.length) {
      out.append(h('section', {}, h('h3', {}, 'Representative symbols'),
        h('div', { class: 'chips' }, ...mod.symbols.slice(0, 20).map(sym => chip(sym)))));
    }
    out.append(h('section', {}, h('h3', {}, 'Files'),
      h('ul', { class: 'steps' }, ...mod.files.map(file => h('li', {}, this.link(loreFileId(file), 'lore-file', file))))));
    if (mod.dependsOn.length) {
      out.append(h('section', {}, h('h3', {}, 'Depends on'),
        h('div', { class: 'links' }, ...mod.dependsOn.map(id => this.link(loreModuleId(id), 'lore-module', `module ${id}`)))));
    }
    if (mod.dependedOnBy.length) {
      out.append(h('section', {}, h('h3', {}, 'Depended on by'),
        h('div', { class: 'links' }, ...mod.dependedOnBy.map(id => this.link(loreModuleId(id), 'lore-module', `module ${id}`)))));
    }
    return out;
  }

  private nodeDetail(n: FlowNode, c: Ctx) {
    const parts: HTMLElement[] = [];
    const plan = c.run.activePlan?.plan;
    const task = plan?.units.flatMap(u => u.tasks.map(t => ({ unit: u, task: t }))).find(x => `task:${x.task.id}` === n.id);
    if (task) {
      parts.push(h('section', {}, h('h3', {}, 'Task'),
        h('p', { class: 'muted' }, task.task.paths.join(', ')),
        task.task.obligations.length ? h('p', {}, 'Obligations: ', task.task.obligations.join(', ')) : null));
      const spillovers = c.run.outOfScopeEdits.filter(e => e.unitId === task.unit.id && e.taskId === task.task.id);
      if (spillovers.length) {
        parts.push(h('section', {}, h('h3', {}, `Out-of-scope edits (${spillovers.length})`),
          h('ul', { class: 'steps' }, ...spillovers.map(e => h('li', {},
            chip(e.auditStatus, tone(e.auditStatus)),
            h('code', {}, e.path),
            h('span', { class: 'muted' }, e.justification ?? 'no justification'))))));
      }
    } else if (n.caption) parts.push(h('section', {}, h('h3', {}, n.kind), h('p', { class: 'muted' }, n.caption)));
    if (n.kind === 'source') {
      const src = c.run.source;
      parts.push(h('section', {}, h('h3', {}, 'Indexed source'), src
        ? h('ul', { class: 'steps' }, h('li', {}, h('code', { title: src.fingerprint }, clip(src.fingerprint, 16)),
          h('span', { class: 'muted', title: src.digest }, `digest ${clip(src.digest, 12)} · ${src.baseline ? 'oracle baseline captured' : 'no oracle baseline'}`)))
        : h('p', { class: 'muted' }, 'No source is indexed yet.')));
    }
    const upstream = c.run.flow.links.filter(l => l.to === n.id).map(l => c.nodes.get(l.from)!).filter(Boolean);
    const downstream = c.run.flow.links.filter(l => l.from === n.id).map(l => c.nodes.get(l.to)!).filter(Boolean);
    const list = (title: string, nodes: FlowNode[]) => nodes.length ? h('section', {}, h('h3', {}, title),
      h('div', { class: 'links' }, ...nodes.slice(0, 40).map(x => this.link(x.id, 'node', x.label, x.state)),
        nodes.length > 40 ? h('span', { class: 'muted' }, `+${nodes.length - 40} more`) : null)) : null;
    const before = list('After', upstream);
    const after = list('Before', downstream);
    if (before) parts.push(before);
    if (after) parts.push(after);
    if (n.acceptance !== null) parts.push(h('p', { class: 'muted' }, `Checkpoint #${n.acceptance}`));
    return parts;
  }

  private groupDetail(id: string, c: Ctx) {
    const g = c.groups.get(id)!;
    const members = c.run.flow.nodes.filter(n => n.group === id);
    const parts: HTMLElement[] = [];
    const plan = c.run.activePlan?.plan;
    const unit = plan?.units.find(u => `unit:${u.id}` === id);
    if (unit) {
      const uState = c.run.unitStates.find(u => u.unitId === unit.id);
      const unitSources = [...new Set(unit.tasks.flatMap(task => task.sources))].sort();
      const breaks = plan?.seamBreaks?.filter(item => item.from === unit.id || item.to === unit.id) ?? [];
      parts.push(h('section', {}, h('h3', {}, 'Unit'),
        h('p', { class: 'muted' }, [unit.root, uState ? `phase: ${uState.phase}` : null, uState?.needsReverify ? 'needs reverify' : null].filter(Boolean).join(' · ')),
        unit.dependsOn.length ? h('div', { class: 'links' }, 'Needs ', ...unit.dependsOn.map(d => this.link(`unit:${d}`, 'group', d, c.groups.get(`unit:${d}`)?.state))) : h('p', { class: 'muted' }, 'No prerequisite units')));
      if (unitSources.length && this.loreModel) {
        parts.push(h('section', {}, h('h3', {}, 'Source files'),
          h('ul', { class: 'steps' }, ...unitSources.slice(0, 40).map(file => h('li', {}, this.link(loreFileId(file), 'lore-file', file)))),
          unitSources.length > 40 ? h('p', { class: 'muted' }, `+${unitSources.length - 40} more`) : null));
      }
      if (breaks.length) {
        parts.push(h('section', {}, h('h3', {}, 'Seam breaks'),
          h('ul', { class: 'steps' }, ...breaks.map(item => h('li', {}, h('span', {}, `${item.from} → ${item.to}`),
            h('span', { class: 'muted' }, `${item.seams.length} seam${item.seams.length === 1 ? '' : 's'} · ${item.obligation}`))))));
      }
      const spillovers = c.run.outOfScopeEdits.filter(e => e.unitId === unit.id);
      if (spillovers.length) {
        parts.push(h('section', {}, h('h3', {}, `Out-of-scope edits (${spillovers.length})`),
          h('ul', { class: 'steps' }, ...spillovers.slice(0, 20).map(e => h('li', {},
            chip(e.auditStatus, tone(e.auditStatus)),
            h('code', {}, e.path),
            h('span', { class: 'muted' }, e.justification ?? '—'))))));
      }
    }
    const counts = Map.groupBy(members, n => n.state);
    parts.push(h('section', {}, h('h3', {}, `Steps · ${g.done}/${g.total} done`),
      h('div', { class: 'chips' }, ...[...counts].map(([state, list]) => h('span', { class: `chip s-${state}` }, `${list.length} ${state}`)))));
    const ordered = [...members].sort((a, b) => Number(b.retries > 0 || b.state === 'failed') - Number(a.retries > 0 || a.state === 'failed'));
    parts.push(h('section', {}, h('h3', {}, 'Steps'),
      h('ul', { class: 'steps' }, ...ordered.slice(0, 80).map(n => h('li', {}, this.link(n.id, 'node', n.label, n.state),
        n.retries ? h('span', { class: 'b-retry' }, `↻${n.retries}`) : null,
        n.fanout ? h('span', { class: 'b-fan' }, `⑂${n.fanout}`) : null,
        h('span', { class: 'muted' }, [duration(wall(c, n)), n.usage.cost.total === null ? null : money(n.usage.cost.total)].filter(x => x !== dash && x !== null).join(' · '))))),
      ordered.length > 80 ? h('p', { class: 'muted' }, `+${ordered.length - 80} more steps. Use the graph or the filter.`) : null));
    return parts;
  }

  private sessionDetail(id: string, c: Ctx) {
    const s = c.sessions.get(id)!;
    const state = sessionState(c, s);
    const parts: HTMLElement[] = [h('section', {}, h('h3', {}, 'Session'),
      h('p', { class: 'muted' }, [`started ${clock(s.started)}`, s.ended !== null ? `ended ${clock(s.ended)}`
        : state === 'running' ? 'running'
        : state === 'unknown' ? 'liveness unknown' : 'end not recorded'].join(' · ')),
      h('p', { class: 'muted' }, h('code', {}, s.id)))];
    if (s.interruptedAt !== null) parts.push(this.note(`Found open when a later session started at ${clock(s.interruptedAt)}.`));
    if (s.error) parts.push(pre(s.error, 'Session error'));
    for (const g of c.run.exports.filter(e => e.kind !== 'export' && e.session === id)) {
      parts.push(h('section', {}, h('h3', {}, `Started generation ${g.generation}`),
        h('p', {}, `${g.kind} to ${g.boundary ?? g.source ?? 'head'}`)));
    }
    return parts;
  }

  private attempts(s: Subject, c: Ctx) {
    const out = h('div', { class: 'pane' });
    const sections = this.sections(s, c);
    if (!sections.length) return this.note('No steps yet.');
    if (!this.details().available) out.append(this.note('Live step detail is fetched on demand from "aamf visualize".'));
    let budget = limit;
    for (const section of sections) {
      if (budget <= 0) break;
      const ids = section.ids.slice(0, budget);
      budget -= ids.length;
      const counts = summarizeSteps(c, section.ids);
      const body = h('ol', { class: 'timeline' });
      let longest = 1;
      for (const id of ids) {
        const step = c.steps.get(id);
        const to = step && end(c, step);
        if (step && to !== null && to !== undefined) longest = Math.max(longest, to - step.startedAt);
      }
      ids.forEach((id, i) => body.append(this.stepRow(id, counts.steps[i], longest, c)));
      if (section.title === null) out.append(body);
      else {
        const retried = counts.retries > 0;
        const summary = [
          counts.attempts > 0 || !counts.deterministic ? plural(counts.attempts, 'step') : '',
          counts.deterministic ? plural(counts.deterministic, 'deterministic step') : '',
        ].filter(Boolean).join(' · ');
        out.append(h('details', { class: 'sec', open: sections.length < 4 || retried || section.state === 'failed' }, h('summary', {},
          section.state && h('i', { class: `sd s-${section.state}` }), section.title, h('span', { class: 'muted' }, ` ${summary}`)), body));
      }
    }
    const total = sections.reduce((n, section) => n + section.ids.length, 0);
    if (total > limit) out.append(this.note(`Showing the first ${limit} of ${total} steps.`));
    return out;
  }

  private stepRow(id: number, ordinal: StepOrdinal, longest: number, c: Ctx) {
    const s = c.steps.get(id);
    const li = h('li', { class: 'at' });
    if (!s) return li;
    const live = running(c, s);
    const outcome = s.outcome ?? (live ? 'open' : 'interrupted');
    const kind = tone(outcome);
    const to = end(c, s);
    const span = to === null ? null : to - s.startedAt;
    const calls = c.invocations.get(id) ?? [];
    const cost = calls.reduce((sum, call) => sum + (call.cost ?? 0), 0);
    const priced = calls.some(call => call.cost !== null);
    const deterministic = ordinal.kind === 'deterministic';
    li.className = `at t-${kind}${deterministic ? ' at-det' : ''}`;
    li.append(h('div', { class: 'at-head' }, h('i', { class: `rail t-${kind}${deterministic ? ' det' : ''}` }),
      h('strong', {}, ordinal.label),
      deterministic ? chip('deterministic', 'neutral') : null,
      ordinal.note && h('span', { class: 'muted' }, ordinal.note),
      chip(outcome, kind),
      h('span', { class: 'muted' }, [`#${id}`, span === null ? 'end not recorded' : duration(span), priced ? money(cost) : null].filter(Boolean).join(' · ')),
      h('span', { class: 'meter' }, h('i', { style: `width:${span === null ? 0 : Math.max(2, Math.round(100 * span / longest))}%` }))));
    const chips: HTMLElement[] = [];
    for (const call of calls) {
      const label = call.job ? `${call.role}.${call.job}` : call.role;
      const st = call.output?.status;
      chips.push(chip(`${label}${st ? ` ${st}` : ''}`, st === 'pass' ? 'ok' : st === 'failed' ? 'bad' : 'neutral'));
    }
    for (const g of c.gateRuns.get(id) ?? []) {
      const status = gateStatus(g);
      chips.push(chip(g.skipped ? `${g.gateName} skipped` : `${g.gateName} ${g.passed ? '✓' : '✗'}`, status.tone));
    }
    const found = c.findings.get(id) ?? [];
    if (found.length) chips.push(chip(`${found.length} finding${found.length === 1 ? '' : 's'}`, 'warn'));
    const spillovers = c.outOfScopeEdits.get(id) ?? [];
    if (spillovers.length) chips.push(chip(`${spillovers.length} spillover${spillovers.length === 1 ? '' : 's'}`, 'warn'));
    if (chips.length) li.append(h('div', { class: 'chips' }, ...chips));
    const detail = this.details().get(id);
    if (detail?.step.error) li.append(pre(detail.step.error, 'Step error'));
    else if (s.summary) li.append(h('p', { class: 'summary' }, s.summary));
    return li;
  }

  private rows(s: Subject, c: Ctx): Listed[] {
    return this.sections(s, c).flatMap(section => {
      const { steps } = summarizeSteps(c, section.ids);
      return section.ids.map((id, i) => ({
        id, label: `${section.title ? `${section.title} · ` : ''}${steps[i].label}`, note: steps[i].note,
      }));
    });
  }

  private listed(s: Subject, c: Ctx): Listed[] {
    const rows = this.rows(s, c);
    if (this.tab === 'agents') return rows.filter(r => (c.invocations.get(r.id) ?? []).length > 0);
    if (this.tab === 'checks') return rows.filter(r => (c.gateRuns.get(r.id) ?? []).length > 0 || (c.findings.get(r.id) ?? []).length > 0);
    return rows;
  }

  private privateNote() {
    const d = this.details();
    if (!d.available) return this.note('Detailed step output is served on demand by the live "aamf visualize" server.');
    if (d.broken) return this.note('Could not load step detail from the server.');
    return null;
  }

  private agents(s: Subject, c: Ctx) {
    const out = h('div', { class: 'pane' });
    const note = this.privateNote();
    if (note) out.append(note);
    else out.append(this.note('Recorded per agent call: role, job, brief, structured result, usage, and errors.'));
    const rows = this.listed(s, c);
    if (!rows.length) return this.note('No agent calls yet.');
    rows.slice(0, limit).forEach((row, i) => {
      const step = c.steps.get(row.id)!;
      const detail = this.details().get(row.id);
      const calls = detail?.invocations ?? c.invocations.get(row.id) ?? [];
      const status = step.outcome ?? (running(c, step) ? 'open' : 'interrupted');
      const box = h('details', { class: 'sec', open: rows.length <= 3 || i < 1 }, h('summary', {}, row.label,
        h('span', { class: 'muted' }, ` ${[row.note, plural(calls.length, 'call'), status].filter(Boolean).join(' · ')}`)));
      for (const call of calls) {
        const label = call.job ? `${call.role}.${call.job}` : call.role;
        const st = call.output?.status;
        const card = h('div', { class: 'agent' },
          h('div', { class: 'ag-head' }, h('strong', {}, label), st && chip(st, st === 'pass' ? 'ok' : st === 'failed' ? 'bad' : 'neutral')));
        const cached = (call.cacheRead ?? 0) > 0 ? ` · cache ${count(call.cacheRead)}` : '';
        card.append(h('div', { class: 'call' }, h('span', { class: 'muted' }, [
          call.model,
          `${count(call.inputTokens)} in / ${count(call.outputTokens)} out${cached}`,
          money(call.cost),
          call.endedAt !== null ? duration(call.endedAt - call.startedAt) : null,
        ].filter(Boolean).join(' · ')), call.error ? chip('error', 'bad') : null));
        if (call.error) card.append(pre(call.error, 'Error'));
        if (call.output?.summary) card.append(h('p', { class: 'summary' }, call.output.summary));
        if (call.diagnostics) card.append(h('details', { class: 'raw' }, h('summary', {}, 'Diagnostics'), pre(json(call.diagnostics))));
        if (call.metadata) card.append(h('details', { class: 'raw' }, h('summary', {}, 'Metadata'), pre(json(call.metadata))));
        if (call.usage) card.append(h('details', { class: 'raw' }, h('summary', {}, 'Usage'), pre(json(call.usage))));
        if (call.output) card.append(h('details', { class: 'raw' }, h('summary', {}, 'Result'), pre(json(call.output))));
        if (call.input !== null) card.append(h('details', { class: 'raw' }, h('summary', {}, 'Brief'), pre(json(call.input))));
        box.append(card);
      }
      out.append(box);
    });
    if (rows.length > limit) out.append(this.note(`Showing the first ${limit} of ${rows.length} steps.`));
    return out;
  }

  private checks(s: Subject, c: Ctx) {
    const out = h('div', { class: 'pane' });
    const note = this.privateNote();
    if (note) out.append(note);
    const rows = this.listed(s, c);
    if (!rows.length) return h('div', { class: 'pane' }, note, this.note('No build, lint, test checks, or findings were recorded for this selection.'));
    rows.slice(0, limit).forEach((row, i) => {
      const detail = this.details().get(row.id);
      const gates = detail?.gateRuns ?? c.gateRuns.get(row.id) ?? [];
      const findings = detail?.findings ?? c.findings.get(row.id) ?? [];
      const failed = gates.filter(g => !g.skipped && !g.passed).length;
      const skipped = gates.filter(g => g.skipped).length;
      const passed = gates.length - failed - skipped;
      const summary = gates.length
        ? (failed
          ? ` ${failed} failed${skipped ? ` · ${skipped} skipped` : ''}`
          : skipped && !passed
            ? ` ${skipped} skipped`
            : skipped
              ? ` ${passed} passed · ${skipped} skipped`
              : ' all passed')
        : ` ${plural(findings.length, 'finding')}`;
      const box = h('details', { class: 'sec', open: rows.length <= 3 || (failed > 0 && i < 4) }, h('summary', {},
        row.label, row.note && h('span', { class: 'muted' }, ` · ${row.note}`), h('span', { class: failed ? 'b-retry' : 'muted' }, summary)));
      for (const g of gates) {
        const status = gateStatus(g);
        const meta = [
          g.severity,
          g.skipped ? null : duration(g.durationMs),
          g.exitCode === null ? null : `exit ${g.exitCode}`,
        ].filter(Boolean).join(' · ');
        box.append(h('div', { class: 'gate' }, h('div', { class: 'ag-head' }, chip(status.label, status.tone), h('strong', {}, g.gateName),
          meta && h('span', { class: 'muted' }, meta)),
          g.diagnostics ? pre(g.diagnostics, g.skipped ? 'Reason' : 'Output (last 32 KB)') : null));
      }
      if (detail?.truncated) box.append(this.note('Step detail was truncated to stay within inspection limits.'));
      if (findings.length) {
        const list = h('div', { class: 'gate' }, h('div', { class: 'ag-head' }, h('strong', {}, `Findings (${findings.length})`)));
        for (const f of findings) {
          list.append(h('div', { class: 'call' },
            f.severity ? chip(f.severity, f.severity === 'critical' || f.severity === 'major' ? 'bad' : 'neutral') : null,
            chip(f.status, tone(f.status)),
            f.repairGroup ? chip(f.repairGroup, 'neutral') : null,
            f.deferredToStage ? chip(`stage ${f.deferredToStage}`, 'warn') : null,
            h('strong', {}, f.code),
            f.category ? h('span', { class: 'muted' }, f.category) : null,
            h('p', { class: 'summary' }, f.message)));
        }
        box.append(list);
      }
      out.append(box);
    });
    if (rows.length > limit) out.append(this.note(`Showing the first ${limit} of ${rows.length} steps.`));
    return out;
  }
}
