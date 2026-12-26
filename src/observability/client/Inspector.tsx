import { useEffect, useState, type ReactNode } from 'react';
import type { FlowNode, State, Usage } from '../model.ts';
import { clock, count, coverage, dash, duration, measured, money, plural, tone } from '../scene/format.ts';
import { loreFileId, loreModuleId, type LoreModel } from '../scene/lore.ts';
import { active, end, gateStatus, running, sessionState, summarizeSteps, wall, type Ctx, type StepOrdinal } from './context.ts';
import type { Details } from './details.ts';
import { clip } from './text.ts';

export type Tab = 'overview' | 'attempts' | 'agents' | 'checks';
export type PickKind = 'node' | 'group' | 'lore-file' | 'lore-module';

export interface Subject {
  id: string;
  kind: PickKind | 'session';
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

interface Section { title: string | null; state?: State; ids: number[] }
interface Listed { id: number; label: string; note: string | null }

const tabs: [Tab, string][] = [['overview', 'Overview'], ['attempts', 'Steps'], ['agents', 'Agents'], ['checks', 'Checks']];
const limit = 200;

const jsonText = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2);

function Chip({ text, kind = 'neutral' }: { text: string; kind?: string }) {
  return <span className={`chip c-${kind}`}>{text}</span>;
}

function StateChip({ state }: { state: string }) {
  return <span className={`chip s-${state}`}>{state}</span>;
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="stat">
      <span className="sl">{label}</span>
      <strong>{value}</strong>
      {note ? <small>{note}</small> : null}
    </div>
  );
}

function PreBlock({ text, label }: { text: string; label?: string }) {
  return (
    <div className="pre">
      {label ? <span className="pl">{label}</span> : null}
      <pre>{text}</pre>
    </div>
  );
}

function sectionsFor(subject: Subject, c: Ctx): Section[] {
  if (subject.kind === 'node') return [{ title: null, ids: subject.attempts }];
  if (subject.kind === 'group' && c.groups.get(subject.id)?.kind !== 'stage') {
    return c.run.flow.nodes.filter(n => n.group === subject.id && n.attempts.length)
      .map(n => ({ title: n.label, state: n.state, ids: n.attempts }));
  }
  const byName = Map.groupBy(subject.attempts.map(id => c.attempts.get(id)!).filter(Boolean), a => a.name);
  return [...byName].map(([name, rows]) => ({ title: name, ids: rows.map(r => r.id) }));
}

function listedRows(subject: Subject, c: Ctx, tab: Tab): Listed[] {
  const rows = sectionsFor(subject, c).flatMap(section => {
    const { steps } = summarizeSteps(c, section.ids);
    return section.ids.map((id, i) => ({
      id,
      label: `${section.title ? `${section.title} · ` : ''}${steps[i].label}`,
      note: steps[i].note,
    }));
  });
  if (tab === 'agents') return rows.filter(r => (c.invocations.get(r.id) ?? []).length || (c.assignments.get(r.id) ?? []).length);
  if (tab === 'checks') return rows.filter(r => (c.gates.get(r.id) ?? []).length);
  return rows;
}

function stepCountText(counts: { attempts: number; deterministic: number; retries: number }) {
  const parts = [
    counts.attempts > 0 || !counts.deterministic ? plural(counts.attempts, 'attempt') : '',
    counts.deterministic ? plural(counts.deterministic, 'deterministic step') : '',
  ].filter(Boolean).join(' · ');
  const note = counts.retries ? plural(counts.retries, 'retry', 'retries') : counts.attempts > 0 ? 'no retries' : '';
  return { parts, note };
}

export interface InspectorProps {
  ctx: Ctx;
  subject: Subject | null;
  loreModel: LoreModel | null;
  details: Details;
  onPick: (id: string, kind: PickKind) => void;
  onClose: () => void;
}

export function Inspector({ ctx, subject, loreModel, details, onPick, onClose }: InspectorProps) {
  const [tab, setTab] = useState<Tab>('overview');
  const [, setVersion] = useState(0);

  useEffect(() => {
    if (!subject || tab === 'overview') return;
    const ids = listedRows(subject, ctx, tab).slice(0, limit).map(r => r.id);
    if (!ids.length) return;
    let activeLoad = true;
    async function load() {
      const open = new Set(ids.filter(id => {
        const a = ctx.attempts.get(id);
        return a !== undefined && running(ctx, a);
      }));
      const changed = await details.load(ids, open);
      if (!activeLoad || !changed) return;
      setVersion(v => v + 1);
      if (ids.some(id => {
        const a = ctx.attempts.get(id);
        return a !== undefined && details.provisional(id) && !running(ctx, a);
      })) {
        void load();
      }
    }
    void load();
    return () => { activeLoad = false; };
  }, [ctx, subject?.id, tab, details]);

  if (!subject) return null;
  const loreOnly = subject.kind === 'lore-file' || subject.kind === 'lore-module';
  const attemptCounts = summarizeSteps(ctx, subject.attempts);
  const stepCountLabel = attemptCounts.attempts || attemptCounts.deterministic
    ? String(attemptCounts.attempts + attemptCounts.deterministic) : '';

  const link = (id: string, kind: PickKind, text: string, state?: string): ReactNode => (
    <button key={`${kind}:${id}:${text}`} className="link" onClick={() => { onPick(id, kind); }}>
      {state ? <i className={`sd s-${state}`} /> : null}
      {text}
    </button>
  );

  const privateNote = () => {
    if (!details.available) {
      return <p className="note">Agent briefs, results, errors and gate output are private. They are available from the live "aamf visualize" server, not from this static page. AAMF does not record raw model transcripts.</p>;
    }
    if (details.broken) return <p className="note">Could not load attempt detail from the server.</p>;
    return null;
  };

  function renderLoreDetail(): ReactNode {
    if (!loreModel) return <p className="note">No Lore index is loaded yet for this run.</p>;
    if (subject!.kind === 'lore-file') {
      const file = loreModel.files.find(item => item.id === subject!.id);
      const mapping = loreModel.mappings.find(item => item.fileId === subject!.id);
      if (!file) return <p className="note">Source file not found in the Lore index.</p>;
      const incoming = loreModel.edges.filter(edge => edge.to === file.id);
      const outgoing = loreModel.edges.filter(edge => edge.from === file.id);
      const renderSeamList = (title: string, edges: typeof incoming, target: 'from' | 'to') => edges.length ? (
        <section>
          <h3>{`${title} (${edges.length})`}</h3>
          <ul className="steps">
            {edges.slice(0, 40).map(edge => {
              const other = target === 'from' ? edge.fromFile : edge.toFile;
              const tags = [...edge.kinds, edge.cycle ? 'cycle' : null, edge.broken ? 'seam-break' : null, edge.crossUnit ? 'cross-unit' : null].filter(Boolean).join(', ');
              return (
                <li key={`${title}:${edge.id}`}>
                  {link(loreFileId(other), 'lore-file', other)}
                  <span className="muted">{`${edge.seams.length} · ${tags}`}</span>
                </li>
              );
            })}
          </ul>
          {edges.length > 40 ? <p className="muted">{`+${edges.length - 40} more`}</p> : null}
        </section>
      ) : null;
      return (
        <div className="pane">
          <div className="stats">
            <Stat label="Lines" value={String(file.lines)} />
            <Stat label="Declarations" value={String(file.declarations)} />
            <Stat label="Seams in / out" value={`${file.incoming} / ${file.outgoing}`} />
            <Stat label="Unresolved refs" value={String(file.unresolved)} />
          </div>
          {(file.entryPoint || file.inCycle || file.moduleId !== null) && (
            <section>
              <div className="chips">
                {file.entryPoint ? <Chip text="entry point" kind="run" /> : null}
                {file.inCycle ? <Chip text="in cycle" kind="warn" /> : null}
                {file.moduleId !== null ? link(loreModuleId(file.moduleId), 'lore-module', `module ${file.moduleId}`) : null}
              </div>
            </section>
          )}
          {mapping && (mapping.unitIds.length || mapping.targetPaths.length || mapping.ownerships.length) ? (
            <section>
              <h3>Target mapping</h3>
              {mapping.unitIds.length ? (
                <div className="links">
                  {mapping.unitIds.length > 1 ? 'Units: ' : 'Unit: '}
                  {mapping.unitIds.map(id => link(`unit:${id}`, 'group', id, ctx.groups.get(`unit:${id}`)?.state))}
                </div>
              ) : null}
              {mapping.mappedPath ? <p className="muted">{`Mapped path: ${mapping.mappedPath}`}</p> : null}
              {mapping.ownerships.length ? (
                <ul className="steps">
                  {mapping.ownerships.map((own, i) => {
                    const parts: string[] = [];
                    if (own.symbolNames.length) parts.push(own.symbolNames.join(', '));
                    if (own.ranges.length) parts.push(own.ranges.map(r => `${r.start}–${r.end}`).join(', '));
                    if (own.includeRemainder) parts.push('+remainder');
                    return (
                      <li key={`${own.unitId}:${i}`}>
                        {link(`unit:${own.unitId}`, 'group', own.unitId, ctx.groups.get(`unit:${own.unitId}`)?.state)}
                        <span className="muted">{parts.join(' · ') || 'owned'}</span>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
              {mapping.tasks.length ? (
                <div className="links">
                  {'Tasks: '}
                  {mapping.tasks.map(t => link(`task:${t.id}`, 'node', t.id, t.accepted ? 'done' : 'ready'))}
                </div>
              ) : null}
            </section>
          ) : null}
          {renderSeamList('Incoming seams', incoming, 'from')}
          {renderSeamList('Outgoing seams', outgoing, 'to')}
        </div>
      );
    }
    const mod = loreModel.modules.find(item => item.id === subject!.id);
    if (!mod) return <p className="note">Module not found in the Lore index.</p>;
    return (
      <div className="pane">
        <div className="stats">
          <Stat label="Files" value={String(mod.files.length)} />
          <Stat label="Total lines" value={String(mod.totalLines)} />
          <Stat label="Symbols" value={String(mod.symbolCount)} />
          <Stat label="Status" value={mod.inCycle ? 'in cycle' : 'acyclic'} />
        </div>
        {mod.symbols.length ? (
          <section>
            <h3>Representative symbols</h3>
            <div className="chips">
              {mod.symbols.slice(0, 20).map(sym => <Chip key={sym} text={sym} />)}
            </div>
          </section>
        ) : null}
        <section>
          <h3>Files</h3>
          <ul className="steps">
            {mod.files.map(file => <li key={file}>{link(loreFileId(file), 'lore-file', file)}</li>)}
          </ul>
        </section>
        {mod.dependsOn.length ? (
          <section>
            <h3>Depends on</h3>
            <div className="links">
              {mod.dependsOn.map(id => link(loreModuleId(id), 'lore-module', `module ${id}`))}
            </div>
          </section>
        ) : null}
        {mod.dependedOnBy.length ? (
          <section>
            <h3>Depended on by</h3>
            <div className="links">
              {mod.dependedOnBy.map(id => link(loreModuleId(id), 'lore-module', `module ${id}`))}
            </div>
          </section>
        ) : null}
      </div>
    );
  }

  function renderNodeDetail(n: FlowNode): ReactNode {
    const task = ctx.run.plan?.units.flatMap(u => u.tasks.map(t => ({ unit: u, task: t }))).find(x => `task:${x.task.id}` === n.id);
    const recorded = task ? ctx.run.settlements.filter(s => s.applicable && s.plan === ctx.run.plan?.id && task.task.obligations.includes(s.obligation)) : [];
    const upstream = ctx.run.flow.links.filter(l => l.to === n.id).map(l => ctx.nodes.get(l.from)!).filter(Boolean);
    const downstream = ctx.run.flow.links.filter(l => l.from === n.id).map(l => ctx.nodes.get(l.to)!).filter(Boolean);
    const renderList = (title: string, nodes: FlowNode[]) => nodes.length ? (
      <section>
        <h3>{title}</h3>
        <div className="links">
          {nodes.slice(0, 40).map(x => link(x.id, 'node', x.label, x.state))}
          {nodes.length > 40 ? <span className="muted">{`+${nodes.length - 40} more`}</span> : null}
        </div>
      </section>
    ) : null;
    return (
      <>
        {task ? (
          <>
            <section>
              <h3>Task</h3>
              <p className="muted">{task.task.paths.join(', ')}</p>
              {task.task.obligations.length ? <p>{`Obligations: ${task.task.obligations.join(', ')}`}</p> : null}
            </section>
            {recorded.length ? (
              <section>
                <h3>Recorded assurance</h3>
                {recorded.map((s, i) => (
                  <p key={`${s.obligation}:${i}`} className="muted">
                    {`${s.obligation}: ${s.status} · source ${s.source ?? 'not recorded'} · tree ${s.subject}`}
                  </p>
                ))}
              </section>
            ) : null}
          </>
        ) : n.caption ? (
          <section>
            <h3>{n.kind}</h3>
            <p className="muted">{n.caption}</p>
          </section>
        ) : null}
        {n.kind === 'source' && (
          <section>
            <h3>Indexed sources</h3>
            {ctx.run.sources.length ? (
              <ul className="steps">
                {ctx.run.sources.map((x, i) => (
                  <li key={i}>
                    <code title={String(x.fingerprint)}>{clip(String(x.fingerprint), 16)}</code>
                    <span className="muted" title={String(x.digest)}>
                      {`digest ${clip(String(x.digest), 12)} · ${x.hasBaseline ? 'oracle baseline captured' : 'no oracle baseline'}`}
                    </span>
                  </li>
                ))}
              </ul>
            ) : <p className="muted">No source is indexed yet.</p>}
          </section>
        )}
        {renderList('After', upstream)}
        {renderList('Before', downstream)}
        {n.outcome === 'retained' ? (
          <p className="note">Retained: this generation replays an earlier accepted result instead of running the step again.</p>
        ) : null}
        {n.acceptance !== null ? <p className="muted">{`Accepted as decision #${n.acceptance}`}</p> : null}
      </>
    );
  }

  function renderGroupDetail(id: string): ReactNode {
    const g = ctx.groups.get(id)!;
    const members = ctx.run.flow.nodes.filter(n => n.group === id);
    const unit = ctx.run.plan?.units.find(u => `unit:${u.id}` === id);
    const unitSources = unit ? [...new Set(unit.tasks.flatMap(task => task.sources))].sort() : [];
    const breaks = unit ? ctx.run.plan?.seamBreaks.filter(item => item.from === unit.id || item.to === unit.id) ?? [] : [];
    const counts = Map.groupBy(members, n => n.state);
    const ordered = [...members].sort((a, b) => Number(b.retries > 0 || b.state === 'failed') - Number(a.retries > 0 || a.state === 'failed'));
    return (
      <>
        {unit ? (
          <section>
            <h3>Unit</h3>
            <p className="muted">{unit.root}</p>
            {unit.dependsOn.length ? (
              <div className="links">
                {'Needs '}
                {unit.dependsOn.map(d => link(`unit:${d}`, 'group', d, ctx.groups.get(`unit:${d}`)?.state))}
              </div>
            ) : <p className="muted">No prerequisite units</p>}
            {unitSources.length && loreModel ? (
              <>
                <h3>Source files</h3>
                <ul className="steps">
                  {unitSources.slice(0, 40).map(file => <li key={file}>{link(loreFileId(file), 'lore-file', file)}</li>)}
                </ul>
                {unitSources.length > 40 ? <p className="muted">{`+${unitSources.length - 40} more`}</p> : null}
              </>
            ) : null}
            {breaks.length ? (
              <>
                <h3>Seam breaks</h3>
                <ul className="steps">
                  {breaks.map((item, i) => (
                    <li key={i}>
                      <span>{`${item.from} → ${item.to}`}</span>
                      <span className="muted">{`${item.seams.length} seam${item.seams.length === 1 ? '' : 's'} · ${item.obligation}`}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </section>
        ) : null}
        {g.caption === 'exhausted' ? <p className="note bad">The retry budget for this boundary is exhausted.</p> : null}
        <section>
          <h3>{`Steps · ${g.done}/${g.total} done`}</h3>
          <div className="chips">
            {[...counts].map(([state, list]) => <span key={state} className={`chip s-${state}`}>{`${list.length} ${state}`}</span>)}
          </div>
        </section>
        <section>
          <h3>Steps</h3>
          <ul className="steps">
            {ordered.slice(0, 80).map(n => (
              <li key={n.id}>
                {link(n.id, 'node', n.label, n.state)}
                {n.retries ? <span className="b-retry">{`↻${n.retries}`}</span> : null}
                {n.fanout ? <span className="b-fan">{`⑂${n.fanout}`}</span> : null}
                <span className="muted">
                  {[duration(wall(ctx, n)), n.usage.cost.total === null ? null : money(n.usage.cost.total)].filter(x => x !== dash && x !== null).join(' · ')}
                </span>
              </li>
            ))}
          </ul>
          {ordered.length > 80 ? <p className="muted">{`+${ordered.length - 80} more steps. Use the graph or the filter.`}</p> : null}
        </section>
      </>
    );
  }

  function renderSessionDetail(id: string): ReactNode {
    const s = ctx.sessions.get(id)!;
    const state = sessionState(ctx, s);
    return (
      <>
        <section>
          <h3>Session</h3>
          <p className="muted">
            {[
              `started ${clock(s.started)}`,
              s.ended !== null ? `ended ${clock(s.ended)}` : state === 'running' ? 'running' : state === 'unknown' ? 'liveness unknown' : 'end not recorded',
            ].join(' · ')}
          </p>
          <p className="muted"><code>{s.id}</code></p>
        </section>
        {s.interruptedAt !== null ? <p className="note">{`Found open when a later session started at ${clock(s.interruptedAt)}.`}</p> : null}
        {s.hasError ? <p className="note">This session ended with an error. Its text is private and is not part of the snapshot.</p> : null}
        {ctx.run.invalidations.filter(i => i.session === id).map(g => {
          const units = ctx.run.retained.filter(r => r.generation === g.generation);
          const tasks = ctx.run.retainedTasks.filter(r => r.generation === g.generation);
          return (
            <section key={g.generation}>
              <h3>{`Started generation ${g.generation}`}</h3>
              <p>
                {`${g.kind} to ${g.boundary}`}
                {g.selected ? <span className="muted">{` · ${g.selected}`}</span> : null}
              </p>
              {units.length ? (
                <div className="links">
                  {`Kept ${plural(units.length, 'unit')}: `}
                  {units.map(r => ctx.groups.has(`unit:${r.unit}`)
                    ? link(`unit:${r.unit}`, 'group', r.unit, ctx.groups.get(`unit:${r.unit}`)!.state)
                    : <span key={r.unit} className="muted">{r.unit}</span>)}
                </div>
              ) : null}
              {tasks.length ? (
                <div className="links">
                  {`Kept ${plural(tasks.length, 'task')}: `}
                  {tasks.slice(0, 40).map(r => ctx.nodes.has(`task:${r.task}`)
                    ? link(`task:${r.task}`, 'node', r.task, ctx.nodes.get(`task:${r.task}`)!.state)
                    : <span key={r.task} className="muted">{r.task}</span>)}
                  {tasks.length > 40 ? <span className="muted">{`+${tasks.length - 40} more`}</span> : null}
                </div>
              ) : null}
            </section>
          );
        })}
      </>
    );
  }

  function renderOverview(): ReactNode {
    const u = subject!.usage;
    const summary = stepCountText(attemptCounts);
    return (
      <div className="pane">
        <div className="stats">
          <Stat label="Wall time" value={duration(wall(ctx, subject!))} note={subject!.started === null ? undefined : `since ${clock(subject!.started)}`} />
          <Stat label="Active time" value={subject!.attempts.length ? duration(active(ctx, subject!.attempts)) : dash} note="sum of step spans" />
          <Stat label="Cost" value={measured(u.cost, money)} note={coverage(u.calls, u.cost)} />
          <Stat
            label="Tokens in / out"
            value={`${measured(u.input, count)} / ${measured(u.output, count)}`}
            note={[`cache ${measured(u.cacheRead, count)} read · ${measured(u.cacheWrite, count)} written`, coverage(u.calls, u.input, u.output, u.cacheRead, u.cacheWrite)].filter(Boolean).join(' · ')}
          />
          <Stat label="Agent calls" value={String(u.calls)} />
          <Stat label="Attempts" value={String(attemptCounts.attempts)} note={[summary.note, attemptCounts.deterministic ? plural(attemptCounts.deterministic, 'deterministic step') : ''].filter(Boolean).join(' · ') || 'no retries'} />
          {subject!.findings ? <Stat label="Findings" value={String(subject!.findings)} /> : null}
        </div>
        {subject!.kind === 'node' ? renderNodeDetail(ctx.nodes.get(subject!.id)!)
          : subject!.kind === 'group' ? renderGroupDetail(subject!.id)
          : renderSessionDetail(subject!.id.slice(8))}
      </div>
    );
  }

  function renderAttemptRow(id: number, ordinal: StepOrdinal, longest: number): ReactNode {
    const a = ctx.attempts.get(id);
    if (!a) return <li key={id} className="at" />;
    const isLive = running(ctx, a);
    const outcome = a.outcome ?? (isLive ? 'open' : 'interrupted');
    const kind = tone(outcome);
    const to = end(ctx, a);
    const span = to === null ? null : to - a.started;
    const calls = ctx.invocations.get(id) ?? [];
    const cost = calls.reduce((sum, call) => sum + (call.cost ?? 0), 0);
    const priced = calls.some(call => call.cost !== null);
    const fan = ctx.manifest.get(id) ?? [];
    const detail = details.get(id);
    const found = ctx.findings.get(id) ?? [];
    const gates = ctx.gates.get(id) ?? [];
    const assignments = ctx.assignments.get(id) ?? [];
    return (
      <li key={id} className={`at t-${kind}${ordinal.kind === 'deterministic' ? ' det' : ''}`}>
        <div className="at-head">
          <i className={`rail t-${kind}${ordinal.kind === 'deterministic' ? ' det' : ''}`} />
          <strong>{ordinal.label}</strong>
          {ordinal.kind === 'deterministic' ? <Chip text="deterministic" /> : null}
          {ordinal.note ? <span className="muted">{ordinal.note}</span> : null}
          <Chip text={outcome} kind={kind} />
          <span className="muted">{[`#${id}`, span === null ? 'end not recorded' : duration(span), priced ? money(cost) : null].filter(Boolean).join(' · ')}</span>
          <span className="meter"><i style={{ width: `${span === null ? 0 : Math.max(2, Math.round(100 * span / longest))}%` }} /></span>
        </div>
        {(assignments.length > 0 || gates.length > 0 || found.length > 0) && (
          <div className="chips">
            {assignments.map(asg => (
              <Chip
                key={`asg:${asg.id}`}
                text={`${asg.role}${asg.status ? ` ${asg.status}` : ''}`}
                kind={asg.status === 'pass' ? 'ok' : asg.status === 'fail' ? 'bad' : 'neutral'}
              />
            ))}
            {gates.map((g, i) => {
              const status = gateStatus(g);
              const mark = g.skipped ? '⊘' : g.passed ? '✓' : '✗';
              return <Chip key={`gate:${g.verification}:${g.name}:${i}`} text={`${g.name} ${mark}`} kind={status.tone} />;
            })}
            {found.length ? <Chip text={`${found.length} finding${found.length === 1 ? '' : 's'}`} kind="warn" /> : null}
          </div>
        )}
        {fan.length > 0 && (
          <div className="fan">
            <span className="fl">{`⑂ Repair fan-out · ${fan.length} package${fan.length === 1 ? '' : 's'}`}</span>
            <div className="chips">
              {fan.map(f => {
                const status = f.assignment === null ? 'not dispatched' : f.outcome ?? (isLive ? 'running' : 'no result');
                return <Chip key={f.ordinal} text={`#${f.ordinal + 1} ${status}`} kind={tone(f.outcome)} />;
              })}
            </div>
          </div>
        )}
        {detail?.feedback ? <PreBlock text={detail.feedback} label="Feedback given to the retry" /> : null}
      </li>
    );
  }

  function renderAttempts(): ReactNode {
    const sections = sectionsFor(subject!, ctx);
    if (!sections.length) return <p className="note">No steps yet.</p>;
    let budget = limit;
    const items: ReactNode[] = [];
    for (const section of sections) {
      if (budget <= 0) break;
      const ids = section.ids.slice(0, budget);
      budget -= ids.length;
      const summary = summarizeSteps(ctx, section.ids);
      let longest = 1;
      for (const id of ids) {
        const a = ctx.attempts.get(id);
        const to = a && end(ctx, a);
        if (a && to !== null && to !== undefined) longest = Math.max(longest, to - a.started);
      }
      const list = <ol className="timeline">{ids.map((id, i) => renderAttemptRow(id, summary.steps[i], longest))}</ol>;
      if (section.title === null) items.push(<div key="single">{list}</div>);
      else {
        const label = stepCountText(summary).parts;
        items.push(
          <details key={section.title} className="sec" open={sections.length < 4 || summary.retries > 0 || section.state === 'failed'}>
            <summary>
              {section.state ? <i className={`sd s-${section.state}`} /> : null}
              {section.title}
              <span className="muted">{` ${label}`}</span>
            </summary>
            {list}
          </details>,
        );
      }
    }
    const total = sections.reduce((n, section) => n + section.ids.length, 0);
    return (
      <div className="pane">
        {!details.available ? <p className="note">Failure feedback is available from the live "aamf visualize" server. This page shows structure only.</p> : null}
        {items}
        {total > limit ? <p className="note">{`Showing the first ${limit} of ${total} steps.`}</p> : null}
      </div>
    );
  }

  function renderAgents(): ReactNode {
    const note = privateNote();
    const rows = listedRows(subject!, ctx, 'agents');
    if (!rows.length) return <p className="note">No agent calls yet.</p>;
    return (
      <div className="pane">
        {note ?? <p className="note">Recorded per agent call: the brief, the structured result, usage and errors. Raw model transcripts are not stored in the ledger.</p>}
        {rows.slice(0, limit).map((row, i) => {
          const a = ctx.attempts.get(row.id)!;
          const calls = ctx.invocations.get(row.id) ?? [];
          const status = a.outcome ?? (running(ctx, a) ? 'open' : 'interrupted');
          const detail = details.get(row.id);
          return (
            <details key={row.id} className="sec" open={rows.length <= 3 || i < 1}>
              <summary>
                {row.label}
                <span className="muted">{` ${[row.note, plural(calls.length, 'call'), status].filter(Boolean).join(' · ')}`}</span>
              </summary>
              {(ctx.assignments.get(row.id) ?? []).map(asg => {
                const full = detail?.assignments.find(x => x.id === asg.id);
                const mine = calls.filter(call => call.assignment === asg.id);
                const result = full?.result && typeof full.result === 'object' && 'summary' in full.result && typeof full.result.summary === 'string'
                  ? full.result.summary : null;
                return (
                  <div key={asg.id} className="agent">
                    <div className="ag-head">
                      <strong>{asg.role}</strong>
                      {asg.status ? <Chip text={asg.status} kind={asg.status === 'pass' ? 'ok' : asg.status === 'fail' ? 'bad' : 'neutral'} /> : null}
                    </div>
                    {mine.map(call => {
                      const d = full?.invocations.find(x => x.id === call.id);
                      const cached = (call.cacheRead ?? 0) > 0 ? ` · cache ${count(call.cacheRead)}` : '';
                      return (
                        <div key={call.id}>
                          <div className="call">
                            <span className="muted">
                              {[call.model ?? 'model unknown', `${count(call.input)} in / ${count(call.output)} out${cached}`, money(call.cost), call.ended !== null && call.started !== null ? duration(call.ended - call.started) : null].filter(Boolean).join(' · ')}
                            </span>
                            {call.hasError ? <Chip text="error" kind="bad" /> : null}
                          </div>
                          {d?.error ? <PreBlock text={d.error} label="Error" /> : null}
                          {d?.diagnostics ? <details className="raw"><summary>Diagnostics</summary><PreBlock text={jsonText(d.diagnostics)} /></details> : null}
                          {d?.metadata ? <details className="raw"><summary>Metadata</summary><PreBlock text={jsonText(d.metadata)} /></details> : null}
                          {d?.usage ? <details className="raw"><summary>Usage</summary><PreBlock text={jsonText(d.usage)} /></details> : null}
                        </div>
                      );
                    })}
                    {full ? (
                      <>
                        {result ? <p className="summary">{result}</p> : null}
                        <details className="raw"><summary>Result</summary><PreBlock text={jsonText(full.result)} /></details>
                        <details className="raw"><summary>Brief</summary><PreBlock text={jsonText(full.input)} /></details>
                      </>
                    ) : null}
                  </div>
                );
              })}
            </details>
          );
        })}
        {rows.length > limit ? <p className="note">{`Showing the first ${limit} of ${rows.length} attempts.`}</p> : null}
      </div>
    );
  }

  function renderChecks(): ReactNode {
    const note = privateNote();
    const rows = listedRows(subject!, ctx, 'checks');
    if (!rows.length) {
      return (
        <div className="pane">
          {note}
          <p className="note">No build, lint or test checks were recorded for this selection.</p>
        </div>
      );
    }
    return (
      <div className="pane">
        {note}
        {rows.slice(0, limit).map((row, i) => {
          const gates = ctx.gates.get(row.id)!;
          const failed = gates.filter(g => !g.passed && !g.skipped).length;
          const skipped = gates.filter(g => g.skipped).length;
          const gateSummary = [
            failed ? `${failed} failed` : '',
            skipped ? `${skipped} skipped` : '',
            !failed && !skipped ? 'all passed' : '',
          ].filter(Boolean).join(' · ');
          const detail = details.get(row.id);
          return (
            <details key={row.id} className="sec" open={rows.length <= 3 || (failed > 0 && i < 4)}>
              <summary>
                {row.label}
                {row.note ? <span className="muted">{` · ${row.note}`}</span> : null}
                <span className={failed ? 'b-retry' : 'muted'}>{` ${gateSummary}`}</span>
              </summary>
              {gates.map((g, gi) => {
                const status = gateStatus(g);
                const full = detail?.gates.find(x => x.verification === g.verification && x.name === g.name);
                return (
                  <div key={`${g.verification}:${g.name}:${gi}`} className="gate">
                    <div className="ag-head">
                      <Chip text={status.label} kind={status.tone} />
                      <strong>{g.name}</strong>
                      <span className="muted">
                        {[g.durationMs === null ? null : duration(g.durationMs), full?.exitCode === null || full?.exitCode === undefined ? null : `exit ${full.exitCode}`].filter(Boolean).join(' · ')}
                      </span>
                    </div>
                    {full?.diagnostics ? <PreBlock text={full.diagnostics} label="Output (last 32 KB)" /> : null}
                  </div>
                );
              })}
              {detail?.truncated ? <p className="note">Attempt detail was truncated to stay within inspection limits.</p> : null}
              {detail?.findings.length ? (
                <div className="gate">
                  <div className="ag-head"><strong>{`Findings (${detail.findings.length})`}</strong></div>
                  {detail.findings.map(f => (
                    <div key={f.id} className="call">
                      {f.severity ? <Chip text={f.severity} kind={f.severity === 'critical' || f.severity === 'major' ? 'bad' : 'neutral'} /> : null}
                      <strong>{f.code}</strong>
                      {f.category ? <span className="muted">{f.category}</span> : null}
                      <p className="summary">{f.message}</p>
                    </div>
                  ))}
                </div>
              ) : null}
            </details>
          );
        })}
        {rows.length > limit ? <p className="note">{`Showing the first ${limit} of ${rows.length} attempts.`}</p> : null}
      </div>
    );
  }

  return (
    <aside className="inspector" aria-label="Details">
      <header className="ih">
        <div className="ih-row">
          <h2>{subject.title}</h2>
          <button className="x" title="Close" aria-label="Close" onClick={onClose}>×</button>
        </div>
        <div className="ih-row sub">
          <StateChip state={subject.state} />
          {subject.outcome ? <Chip text={subject.outcome} kind={tone(subject.outcome)} /> : null}
          <span className="muted">{subject.subtitle}</span>
        </div>
      </header>
      {!loreOnly && (
        <nav className="tabs" role="tablist">
          {tabs.map(([key, label]) => (
            <button
              key={key}
              role="tab"
              aria-selected={key === tab}
              className={key === tab ? 'on' : undefined}
              onClick={() => { setTab(key); }}
            >
              {label}
              {key === 'attempts' && stepCountLabel ? <span className="count">{stepCountLabel}</span> : null}
            </button>
          ))}
        </nav>
      )}
      <div className="ib">
        {loreOnly ? renderLoreDetail()
          : tab === 'overview' ? renderOverview()
          : tab === 'attempts' ? renderAttempts()
          : tab === 'agents' ? renderAgents()
          : renderChecks()}
      </div>
    </aside>
  );
}
