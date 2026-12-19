import type { FlowNode, State, Usage } from '../model.ts';
import { count, coverage, duration, clock, dash, measured, money, plural, tone } from '../scene/format.ts';
import { active, end, ordinals, running, sessionState, wall, type Ctx } from './context.ts';
import type { Details } from './details.ts';
import { clip, h } from './dom.ts';

export type Tab = 'overview' | 'attempts' | 'agents' | 'checks';

export interface Subject {
  id: string;
  kind: 'node' | 'group' | 'session';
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
  pick(id: string, kind: 'node' | 'group'): void;
  close(): void;
}

const tabs: [Tab, string][] = [['overview', 'Overview'], ['attempts', 'Attempts'], ['agents', 'Agents'], ['checks', 'Checks']];

const chip = (text: string, kind = 'neutral') => h('span', { class: `chip c-${kind}` }, text);
const stateChip = (state: string) => h('span', { class: `chip s-${state}` }, state);

function stat(label: string, value: string, note = '') {
  return h('div', { class: 'stat' }, h('span', { class: 'sl' }, label), h('strong', {}, value), note && h('small', {}, note));
}

function pre(text: string, label = '') {
  return h('div', { class: 'pre' }, label && h('span', { class: 'pl' }, label), h('pre', {}, text));
}

const json = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2);

// A tab lists at most this many attempts, so a selection never fetches more detail.
const limit = 200;

// What a section of attempts is called, and which attempts it holds.
interface Section { title: string | null; state?: State; ids: number[] }
interface Listed { id: number; label: string; note: string | null }

export class Inspector {
  readonly root: HTMLElement;
  private body: HTMLElement;
  private head: HTMLElement;
  private strip: HTMLElement;
  private tab: Tab = 'overview';
  private ctx!: Ctx;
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

  show(ctx: Ctx, subject: Subject | null) {
    this.ctx = ctx;
    const previous = this.subject?.id;
    this.subject = subject;
    this.root.hidden = !subject;
    if (!subject) return;
    // Skip work when nothing this subject shows has changed, so reading is not interrupted.
    const print = [subject.id, subject.state, subject.outcome, subject.retries, subject.usage.cost.total, subject.usage.calls,
      subject.ended, subject.attempts.map(id => `${id}:${ctx.attempts.get(id)?.outcome}:${ctx.attempts.get(id)?.ended}`).join(',')].join('|');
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
    if (this.subject) this.show(this.ctx, this.subject);
  }

  private async fetch() {
    const subject = this.subject;
    if (!subject || this.tab === 'overview') return;
    const ids = this.listed(subject, this.ctx).slice(0, limit).map(r => r.id);
    if (!ids.length) return;
    const open = new Set(ids.filter(id => {
      const a = this.ctx.attempts.get(id);
      return a !== undefined && running(this.ctx, a);
    }));
    if (!await this.details().load(ids, open) || this.subject?.id !== subject.id) return;
    this.render();
    // A detail read while its attempt ran can arrive after the attempt closed; then read the final one.
    const details = this.details();
    if (ids.some(id => {
      const a = this.ctx.attempts.get(id);
      return a !== undefined && details.provisional(id) && !running(this.ctx, a);
    })) void this.fetch();
  }

  private render() {
    const s = this.subject!;
    const c = this.ctx;
    this.head.replaceChildren(
      h('div', { class: 'ih-row' }, h('h2', {}, s.title), h('button', { class: 'x', title: 'Close', 'aria-label': 'Close', onclick: () => { this.host.close(); } }, '×')),
      h('div', { class: 'ih-row sub' }, stateChip(s.state), s.outcome && chip(s.outcome, tone(s.outcome)), h('span', { class: 'muted' }, s.subtitle)),
    );
    this.strip.replaceChildren(...tabs.map(([key, label]) => h('button', {
      role: 'tab', 'aria-selected': String(key === this.tab), class: key === this.tab ? 'on' : '',
      onclick: () => { this.setTab(key); },
    }, label, key === 'attempts' && s.attempts.length ? h('span', { class: 'count' }, s.attempts.length) : null)));
    const view = { overview: () => this.overview(s, c), attempts: () => this.attempts(s, c), agents: () => this.agents(s, c), checks: () => this.checks(s, c) }[this.tab]();
    this.body.replaceChildren(view);
    this.body.scrollTop = this.scroll.get(this.tab) ?? 0;
  }

  private sections(s: Subject, c: Ctx): Section[] {
    if (s.kind === 'node') return [{ title: null, ids: s.attempts }];
    // Setup and unit steps each own their attempts; a stage group lists its attempts by name.
    if (s.kind === 'group' && c.groups.get(s.id)?.kind !== 'stage') {
      return c.run.flow.nodes.filter(n => n.group === s.id && n.attempts.length)
        .map(n => ({ title: n.label, state: n.state, ids: n.attempts }));
    }
    const byName = Map.groupBy(s.attempts.map(id => c.attempts.get(id)!).filter(Boolean), a => a.name);
    return [...byName].map(([name, rows]) => ({ title: name, ids: rows.map(r => r.id) }));
  }

  private note(text: string) {
    return h('p', { class: 'note' }, text);
  }

  private overview(s: Subject, c: Ctx) {
    const u = s.usage;
    const out = h('div', { class: 'pane' });
    const wallTime = wall(c, s);
    out.append(h('div', { class: 'stats' },
      stat('Wall time', duration(wallTime), s.started === null ? '' : `since ${clock(s.started)}`),
      stat('Active time', s.attempts.length ? duration(active(c, s.attempts)) : dash, 'sum of attempt spans'),
      stat('Cost', measured(u.cost, money), coverage(u.calls, u.cost)),
      stat('Tokens in / out', `${measured(u.input, count)} / ${measured(u.output, count)}`,
        [`cache ${measured(u.cacheRead, count)} read · ${measured(u.cacheWrite, count)} written`, coverage(u.calls, u.input, u.output, u.cacheRead, u.cacheWrite)].filter(Boolean).join(' · ')),
      stat('Agent calls', String(u.calls)),
      stat('Attempts', String(s.attempts.length), s.retries ? plural(s.retries, 'retry', 'retries') : 'no retries'),
      s.findings ? stat('Findings', String(s.findings)) : null,
    ));
    if (s.kind === 'node') out.append(...this.nodeDetail(c.nodes.get(s.id)!, c));
    else if (s.kind === 'group') out.append(...this.groupDetail(s.id, c));
    else out.append(...this.sessionDetail(s.id.slice(8), c));
    return out;
  }

  private link(id: string, kind: 'node' | 'group', text: string, state?: string) {
    return h('button', { class: 'link', onclick: () => { this.host.pick(id, kind); } }, state && h('i', { class: `sd s-${state}` }), text);
  }

  private nodeDetail(n: FlowNode, c: Ctx) {
    const parts: HTMLElement[] = [];
    const task = c.run.plan?.units.flatMap(u => u.tasks.map(t => ({ unit: u, task: t }))).find(x => `task:${x.task.id}` === n.id);
    if (task) {
      parts.push(h('section', {}, h('h3', {}, 'Task'),
        h('p', { class: 'muted' }, task.task.paths.join(', ')),
        task.task.obligations.length ? h('p', {}, 'Obligations: ', task.task.obligations.join(', ')) : null));
    } else if (n.caption) parts.push(h('section', {}, h('h3', {}, n.kind), h('p', { class: 'muted' }, n.caption)));
    if (n.kind === 'source') {
      parts.push(h('section', {}, h('h3', {}, 'Indexed sources'), c.run.sources.length
        ? h('ul', { class: 'steps' }, ...c.run.sources.map(x => h('li', {}, h('code', { title: String(x.fingerprint) }, clip(String(x.fingerprint), 16)),
          h('span', { class: 'muted', title: String(x.digest) }, `digest ${clip(String(x.digest), 12)} · ${x.hasBaseline ? 'oracle baseline captured' : 'no oracle baseline'}`))))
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
    if (n.outcome === 'retained') {
      parts.push(this.note('Retained: this generation replays an earlier accepted result instead of running the step again.'));
    }
    if (n.acceptance !== null) parts.push(h('p', { class: 'muted' }, `Accepted as decision #${n.acceptance}`));
    return parts;
  }

  private groupDetail(id: string, c: Ctx) {
    const g = c.groups.get(id)!;
    const members = c.run.flow.nodes.filter(n => n.group === id);
    const parts: HTMLElement[] = [];
    const unit = c.run.plan?.units.find(u => `unit:${u.id}` === id);
    if (unit) {
      parts.push(h('section', {}, h('h3', {}, 'Unit'), h('p', { class: 'muted' }, `${unit.mode} · ${unit.root}`),
        unit.dependsOn.length ? h('div', { class: 'links' }, 'Needs ', ...unit.dependsOn.map(d => this.link(`unit:${d}`, 'group', d, c.groups.get(`unit:${d}`)?.state))) : h('p', { class: 'muted' }, 'No prerequisite units')));
    }
    if (g.caption === 'exhausted') parts.push(h('p', { class: 'note bad' }, 'The retry budget for this boundary is exhausted.'));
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
    const parts: HTMLElement[] = [h('section', {}, h('h3', {}, 'Session'),
      h('p', { class: 'muted' }, [`started ${clock(s.started)}`, s.ended !== null ? `ended ${clock(s.ended)}`
        : sessionState(c, s) === 'running' ? 'running' : 'end not recorded'].join(' · ')),
      h('p', { class: 'muted' }, h('code', {}, s.id)))];
    if (s.interruptedAt !== null) parts.push(this.note(`Found open when a later session started at ${clock(s.interruptedAt)}.`));
    if (s.hasError) parts.push(this.note('This session ended with an error. Its text is private and is not part of the snapshot.'));
    for (const g of c.run.invalidations.filter(i => i.session === id)) {
      const units = c.run.retained.filter(r => r.generation === g.generation);
      const tasks = c.run.retainedTasks.filter(r => r.generation === g.generation);
      const unit = (name: string) => c.groups.has(`unit:${name}`) ? this.link(`unit:${name}`, 'group', name, c.groups.get(`unit:${name}`)!.state) : h('span', { class: 'muted' }, name);
      const task = (name: string) => c.nodes.has(`task:${name}`) ? this.link(`task:${name}`, 'node', name, c.nodes.get(`task:${name}`)!.state) : h('span', { class: 'muted' }, name);
      parts.push(h('section', {}, h('h3', {}, `Started generation ${g.generation}`),
        h('p', {}, `${g.kind} to ${g.boundary}`, g.selected ? h('span', { class: 'muted' }, ` · ${g.selected}`) : null),
        units.length ? h('div', { class: 'links' }, `Kept ${plural(units.length, 'unit')}: `, ...units.map(r => unit(r.unit))) : null,
        tasks.length ? h('div', { class: 'links' }, `Kept ${plural(tasks.length, 'task')}: `, ...tasks.slice(0, 40).map(r => task(r.task)),
          tasks.length > 40 ? h('span', { class: 'muted' }, `+${tasks.length - 40} more`) : null) : null));
    }
    return parts;
  }

  private attempts(s: Subject, c: Ctx) {
    const out = h('div', { class: 'pane' });
    const sections = this.sections(s, c);
    if (!sections.length) return this.note('No attempts yet.');
    if (!this.details().available) out.append(this.note('Failure feedback is available from the live "aamf visualize" server. This page shows structure only.'));
    let budget = limit;
    for (const section of sections) {
      if (budget <= 0) break;
      const ids = section.ids.slice(0, budget);
      budget -= ids.length;
      const labels = ordinals(c, section.ids);
      const body = h('ol', { class: 'timeline' });
      let longest = 1;
      for (const id of ids) {
        const a = c.attempts.get(id);
        const to = a && end(c, a);
        if (a && to !== null && to !== undefined) longest = Math.max(longest, to - a.started);
      }
      ids.forEach((id, i) => body.append(this.attemptRow(id, labels[i], longest, c)));
      if (section.title === null) out.append(body);
      else {
        const retried = section.ids.length > 1;
        out.append(h('details', { class: 'sec', open: sections.length < 4 || retried || section.state === 'failed' }, h('summary', {},
          section.state && h('i', { class: `sd s-${section.state}` }), section.title, h('span', { class: 'muted' }, ` ${plural(section.ids.length, 'attempt')}`)), body));
      }
    }
    const total = sections.reduce((n, section) => n + section.ids.length, 0);
    if (total > limit) out.append(this.note(`Showing the first ${limit} of ${total} attempts.`));
    return out;
  }

  private attemptRow(id: number, ordinal: { label: string; note: string | null }, longest: number, c: Ctx) {
    const a = c.attempts.get(id);
    const li = h('li', { class: 'at' });
    if (!a) return li;
    const live = running(c, a);
    const outcome = a.outcome ?? (live ? null : 'interrupted');
    const kind = tone(outcome);
    const to = end(c, a);
    const span = to === null ? null : to - a.started;
    const calls = c.invocations.get(id) ?? [];
    const cost = calls.reduce((sum, call) => sum + (call.cost ?? 0), 0);
    const priced = calls.some(call => call.cost !== null);
    li.className = `at t-${kind}`;
    li.append(h('div', { class: 'at-head' }, h('i', { class: `rail t-${kind}` }),
      h('strong', {}, ordinal.label), ordinal.note && h('span', { class: 'muted' }, ordinal.note),
      chip(outcome ?? 'running', kind),
      h('span', { class: 'muted' }, [`#${id}`, span === null ? 'end not recorded' : duration(span), priced ? money(cost) : null].filter(Boolean).join(' · ')),
      h('span', { class: 'meter' }, h('i', { style: `width:${span === null ? 0 : Math.max(2, Math.round(100 * span / longest))}%` }))));
    const chips: HTMLElement[] = [];
    for (const asg of c.assignments.get(id) ?? []) chips.push(chip(`${asg.role}${asg.status ? ` ${asg.status}` : ''}`, asg.status === 'pass' ? 'ok' : asg.status === 'fail' ? 'bad' : 'neutral'));
    for (const g of c.gates.get(id) ?? []) chips.push(chip(`${g.name} ${g.passed ? '✓' : '✗'}`, g.passed ? 'ok' : 'bad'));
    const found = c.findings.get(id) ?? [];
    if (found.length) chips.push(chip(`${found.length} finding${found.length === 1 ? '' : 's'}`, 'warn'));
    if (chips.length) li.append(h('div', { class: 'chips' }, ...chips));
    const fan = c.manifest.get(id) ?? [];
    if (fan.length) {
      // A package has no assignment until Cadre dispatches it, and no outcome until its resolver closes.
      const status = (f: (typeof fan)[number]) => f.assignment === null ? 'not dispatched' : f.outcome ?? (live ? 'running' : 'no result');
      li.append(h('div', { class: 'fan' }, h('span', { class: 'fl' }, `⑂ Repair fan-out · ${fan.length} package${fan.length === 1 ? '' : 's'}`),
        h('div', { class: 'chips' }, ...fan.map(f => chip(`#${f.ordinal + 1} ${status(f)}`, tone(f.outcome))))));
    }
    const detail = this.details().get(id);
    if (detail?.feedback) li.append(pre(detail.feedback, 'Feedback given to the retry'));
    return li;
  }

  // Every attempt of the selection in display order, labelled within its section.
  private rows(s: Subject, c: Ctx): Listed[] {
    return this.sections(s, c).flatMap(section => {
      const labels = ordinals(c, section.ids);
      return section.ids.map((id, i) => ({
        id, label: `${section.title ? `${section.title} · ` : ''}${labels[i].label}`, note: labels[i].note,
      }));
    });
  }

  // The attempts the active tab lists, in order.
  private listed(s: Subject, c: Ctx): Listed[] {
    const rows = this.rows(s, c);
    if (this.tab === 'agents') return rows.filter(r => (c.invocations.get(r.id) ?? []).length || (c.assignments.get(r.id) ?? []).length);
    if (this.tab === 'checks') return rows.filter(r => (c.gates.get(r.id) ?? []).length);
    return rows;
  }

  private privateNote() {
    const d = this.details();
    if (!d.available) return this.note('Agent briefs, results, errors and gate output are private. They are available from the live "aamf visualize" server, not from this static page. AAMF does not record raw model transcripts.');
    if (d.broken) return this.note('Could not load attempt detail from the server.');
    return null;
  }

  private agents(s: Subject, c: Ctx) {
    const out = h('div', { class: 'pane' });
    const note = this.privateNote();
    if (note) out.append(note);
    else out.append(this.note('Recorded per agent call: the brief, the structured result, usage and errors. Raw model transcripts are not stored in the ledger.'));
    const rows = this.listed(s, c);
    if (!rows.length) return this.note('No agent calls yet.');
    rows.slice(0, limit).forEach((row, i) => {
      const a = c.attempts.get(row.id)!;
      const calls = c.invocations.get(row.id) ?? [];
      const status = a.outcome ?? (running(c, a) ? 'running' : 'interrupted');
      const box = h('details', { class: 'sec', open: rows.length <= 3 || i < 1 }, h('summary', {}, row.label,
        h('span', { class: 'muted' }, ` ${[row.note, plural(calls.length, 'call'), status].filter(Boolean).join(' · ')}`)));
      const detail = this.details().get(row.id);
      for (const asg of c.assignments.get(row.id) ?? []) {
        const full = detail?.assignments.find(x => x.id === asg.id);
        const mine = calls.filter(call => call.assignment === asg.id);
        const card = h('div', { class: 'agent' }, h('div', { class: 'ag-head' }, h('strong', {}, asg.role), asg.status && chip(asg.status, asg.status === 'pass' ? 'ok' : asg.status === 'fail' ? 'bad' : 'neutral')));
        for (const call of mine) {
          const d = full?.invocations.find(x => x.id === call.id);
          const cached = (call.cacheRead ?? 0) > 0 ? ` · cache ${count(call.cacheRead)}` : '';
          card.append(h('div', { class: 'call' }, h('span', { class: 'muted' },
            [call.model ?? 'model unknown', `${count(call.input)} in / ${count(call.output)} out${cached}`, money(call.cost), call.ended !== null && call.started !== null ? duration(call.ended - call.started) : null].filter(Boolean).join(' · ')),
            call.hasError ? chip('error', 'bad') : null));
          if (d?.error) card.append(pre(d.error, 'Error'));
        }
        if (full) {
          const result = full.result as { summary?: string } | null;
          if (result?.summary) card.append(h('p', { class: 'summary' }, result.summary));
          card.append(h('details', { class: 'raw' }, h('summary', {}, 'Result'), pre(json(full.result))),
            h('details', { class: 'raw' }, h('summary', {}, 'Brief'), pre(json(full.input))));
        }
        box.append(card);
      }
      out.append(box);
    });
    if (rows.length > limit) out.append(this.note(`Showing the first ${limit} of ${rows.length} attempts.`));
    return out;
  }

  private checks(s: Subject, c: Ctx) {
    const out = h('div', { class: 'pane' });
    const note = this.privateNote();
    if (note) out.append(note);
    const rows = this.listed(s, c);
    if (!rows.length) return h('div', { class: 'pane' }, note, this.note('No build, lint or test checks were recorded for this selection.'));
    rows.slice(0, limit).forEach((row, i) => {
      const gates = c.gates.get(row.id)!;
      const failed = gates.filter(g => !g.passed).length;
      const box = h('details', { class: 'sec', open: rows.length <= 3 || failed > 0 && i < 4 }, h('summary', {},
        row.label, row.note && h('span', { class: 'muted' }, ` · ${row.note}`), h('span', { class: failed ? 'b-retry' : 'muted' }, failed ? ` ${failed} failed` : ' all passed')));
      const detail = this.details().get(row.id);
      for (const g of gates) {
        const full = detail?.gates.find(x => x.verification === g.verification && x.name === g.name);
        box.append(h('div', { class: 'gate' }, h('div', { class: 'ag-head' }, chip(g.passed ? 'pass' : 'fail', g.passed ? 'ok' : 'bad'), h('strong', {}, g.name),
          h('span', { class: 'muted' }, [g.durationMs === null ? null : duration(g.durationMs), full?.exitCode === null || full?.exitCode === undefined ? null : `exit ${full.exitCode}`].filter(Boolean).join(' · '))),
          full?.diagnostics ? pre(full.diagnostics, 'Output (last 8 KB)') : null));
      }
      out.append(box);
    });
    if (rows.length > limit) out.append(this.note(`Showing the first ${limit} of ${rows.length} attempts.`));
    return out;
  }
}
