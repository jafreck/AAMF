import { createHash } from 'node:crypto';
import { z } from 'zod';
import { path, sourceRange, type AgentJob, type Assignment, type ContextScope, type PromptSegments, type Role, type RoleInputs } from '../contracts.ts';
import { contextBudget } from '../policy/context.ts';
import { canonical } from '../spec.ts';
import { ROLE_REGISTRY, type Recovery } from './role-context.ts';

export type { PromptSegments } from '../contracts.ts';
export type { Recovery } from './role-context.ts';
export interface PromptAttachment {
  name: string;
  sha256: string;
  bytes: number;
  content: string;
  lineView?: { name: string; sha256: string; bytes: number; content: string };
}

type SegmentName = 'role' | 'workspace' | 'unit' | 'task' | 'attempt';
type AssignmentFields = Record<string, unknown>;
type AssignmentChunks = Record<'unit' | 'task' | 'attempt' | 'suffix', string>;
type PromptCache = {
  render(name: string, key: unknown, value: () => string): string;
  fingerprint(name: SegmentName, prefix: string): { sha256: string; bytes: number };
};

export interface PromptRequest {
  role: Role;
  job?: AgentJob;
  assignment: Assignment;
  recovery?: Recovery;
  recoverySchema?: string;
  context: {
    source: RoleInputs['source'];
    tools: 'read' | 'edit' | 'shell';
    criteria: string;
    instruction?: string;
    evidence?: RoleInputs['evidence'];
  };
  system: string;
  project: string;
  schema: string;
  architecture: string;
  readInputs: string;
}

export interface AssembledPrompt {
  rolePrompt: string;
  suffix: string;
  prefix: string;
  segments: PromptSegments;
  selected: string[];
  omitted: string[];
  locators: string[];
  files: readonly PromptAttachment[];
}

const hostSegment = 96 * 1024;
const hostArgument = 128 * 1024;
const separator = '\n';
const header = 'Assignment JSON:\n';
const directive = {
  read: 'Read only. No shell.',
  edit: 'Edit without shell.',
  shell: 'Edit and use shell only for assigned work.',
};

export function sha256(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

const projectShape = z.looseObject({
  guidance: z.array(z.string()).optional(),
  policy: z.looseObject({ charter: z.string().optional() }).optional(),
});
const sourceContext = z.array(z.looseObject({ file: path, ranges: z.array(sourceRange).min(1) }));
const instructionShape = z.looseObject({
  contracts: z.unknown().optional(), units: z.unknown().optional(), task: z.unknown().optional(),
  sourceParity: z.record(z.string(), z.string()).optional(), shard: z.string().optional(),
  mappings: z.record(z.string(), z.unknown()).optional(), workspace: z.unknown().optional(),
});

function json(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

function projectSections(project: string) {
  const parsed = projectShape.safeParse(json(project));
  if (!parsed.success) return { global: project, workspace: undefined };
  const { guidance, policy, ...global } = parsed.data;
  const { charter, ...rules } = policy ?? {};
  if (!charter && !guidance?.length) return { global: project, workspace: undefined };
  if (policy) global.policy = rules;
  return { global: canonical(global), workspace: canonical({ charter, guidance: guidance?.length ? guidance : undefined }) };
}

function contextSummary(text: string) {
  const context = sourceContext.safeParse(json(text));
  return context.success ? canonical(context.data.map(({ file, ranges }) => ({ file, ranges }))) : undefined;
}

function attachment(files: PromptAttachment[], field: string, content: string) {
  function pin(text: string, extension: string) {
    const digest = sha256(text);
    const file = { name: `${field}-${digest}.${extension}`, sha256: digest, bytes: Buffer.byteLength(text), content: text };
    return Object.freeze(file);
  }
  const raw = pin(content, 'txt');
  if (!content.split('\n').some(line => line.length > 1500)) {
    files.push(raw);
    return { name: raw.name, sha256: raw.sha256, bytes: raw.bytes, lineView: undefined };
  }
  const lines = Array.from(content.matchAll(/.{1,256}/gsu), ([chunk]) => JSON.stringify(chunk)).join('\n');
  const lineView = pin(lines, 'jsonl');
  files.push(Object.freeze({ ...raw, lineView }), lineView);
  return { name: raw.name, sha256: raw.sha256, bytes: raw.bytes,
    lineView: { name: lineView.name, sha256: lineView.sha256, bytes: lineView.bytes } };
}

function objectFields(value: Record<string, unknown>) {
  const encoded = canonical(value);
  return encoded.slice(1, -1);
}

function assignmentParts(assignment: Assignment, recovery: Recovery | undefined) {
  const { architecture, ...dynamic } = assignment;
  const stable = new Set(['contract', 'job', 'plan', 'ranges', 'role', 'source']);
  const attempt = new Set(['attempt', 'evidence', 'findings', 'previous', 'target', 'workId', 'recoverySubject']);
  const instructions = instructionShape.safeParse(json(dynamic.instructions));
  const facts = instructions.success ? instructions.data : undefined;
  const unit = Array.isArray(facts?.contracts) && facts.contracts.length > 0 || Array.isArray(facts?.units) && facts.units.length > 0;
  const scopedUnit = assignment.contextScope ? assignment.contextScope.kind === 'unit'
    : assignment.job && ['serial', 'leaf', 'spine', 'integration', 'api', 'publish'].includes(assignment.job);
  const hasParity = facts?.sourceParity !== undefined;
  const unitFacts: Record<string, unknown> | undefined = unit && scopedUnit ? {
    contracts: facts?.contracts, units: facts?.units,
  } : undefined;
  const parity = hasParity ? facts?.sourceParity : undefined;
  const parityIds = new Set(Object.keys(parity ?? {}));
  const targetObligations = dynamic.obligations.some(id => parityIds.has(id));
  const task: AssignmentFields = {};
  const volatile: AssignmentFields = {};
  for (const [key, value] of Object.entries({ ...dynamic, recoverySubject: recovery })) {
    if (value === undefined) continue;
    if (key === 'instructions' && facts) {
      const remaining = { ...facts };
      const { shard } = facts;
      delete remaining.shard;
      if (hasParity) delete remaining.sourceParity;
      if (unitFacts) {
        if (facts.contracts !== undefined) delete remaining.contracts;
        if (facts.units !== undefined) delete remaining.units;
      }
      if (assignment.contextScope?.kind === 'unit' && facts.workspace !== undefined) delete remaining.workspace;
      if (hasParity) {
        if (Object.keys(remaining).length) task.taskContext = remaining;
        volatile.instructions = canonical({
          sourceParity: facts.sourceParity, ...(shard !== undefined ? { shard } : {}),
        });
        continue;
      }
      task.instructions = shard !== undefined ? canonical({ ...remaining, shard })
        : Object.keys(remaining).length ? canonical(remaining) : '';
      continue;
    }
    if (key === 'obligations' && targetObligations) {
      volatile[key] = value;
    } else if (key === 'scope' && (assignment.job === 'discovery' || assignment.job === 'verdict')) {
      volatile[key] = value;
    } else if (stable.has(key) || key === 'context' || key === 'instructions' || key === 'scope' || key === 'obligations') {
      task[key] = value;
    } else if (attempt.has(key)) {
      volatile[key] = value;
    } else {
      task[key] = value;
    }
  }
  if (recovery && assignment.role === 'implementer') {
    volatile.recoveryInstruction = ROLE_REGISTRY.implementer.jobs['recover-trailer'].context.instruction;
  }
  return { task, volatile, unit: unitFacts, parity, dynamic: { ...dynamic, recoverySubject: recovery }, architecture };
}

function record(value: unknown): value is AssignmentFields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function renderAssignment(task: AssignmentFields, attempt: AssignmentFields,
  unit?: ReturnType<typeof assignmentParts>['unit']): AssignmentChunks {
  const { inputFiles: taskFiles, ...taskFields } = task;
  const { inputFiles: attemptFiles, ...attemptFields } = attempt;
  const stableFields = objectFields(taskFields);
  const split = record(taskFiles);
  const stable = split ? `${stableFields},"inputFiles":{${objectFields(taskFiles)}` : stableFields;
  const volatileFields = objectFields(split ? attemptFields : attempt);
  const volatile = split
    ? `${record(attemptFiles) ? `,${objectFields(attemptFiles)}` : ''}}${volatileFields ? `,${volatileFields}` : ''}`
    : volatileFields ? `,${volatileFields}` : '';
  const unitText = unit ? objectFields({ unit }) : '';
  const chunks = {
    unit: unitText ? `{${unitText}` : '',
    task: `${unitText ? ',' : '{'}${stable}`,
    attempt: `${volatile}}`,
  };
  return { ...chunks, suffix: chunks.unit + chunks.task + chunks.attempt };
}

function transportBudget(prefix: string) {
  return Math.min(hostSegment, hostArgument - 1 - Buffer.byteLength(prefix));
}

function selectInputFiles(field: string, locator: ReturnType<typeof attachment>, selected: Set<string>, locators: Set<string>) {
  selected.add(`inputFiles.${field}`);
  locators.add(`inputFiles.${field}`);
  locators.add(locator.name);
  if (locator.lineView) {
    locators.add(`inputFiles.${field}.lineView`);
    locators.add(locator.lineView.name);
  }
}

function sourceRetrieval(assignment: Assignment) {
  return assignment.ranges?.length ? `Read source:${assignment.source} for assigned ranges` : `Read source:${assignment.source}`;
}

function boundedAssignment(files: PromptAttachment[], assignment: Assignment, prefix: string,
  parts: ReturnType<typeof assignmentParts>, selected: Set<string>, omitted: Set<string>, locators: Set<string>): AssignmentChunks {
  const { task, volatile, dynamic } = parts;
  const transport = transportBudget(prefix);
  const logical = contextBudget(assignment);
  const render = () => renderAssignment(task, volatile, parts.unit);
  let current = render();
  if (Buffer.byteLength(current.suffix) <= transport) return current;
  const pending: PromptAttachment[] = [];
  const attached = new Map<string, ReturnType<typeof attachment>>();
  const taskFiles: AssignmentFields = {};
  const volatileFiles: AssignmentFields = {};
  let attachedBytes = 0;
  const stableBytes = () => Buffer.byteLength(renderAssignment(task, {}, parts.unit).suffix);
  for (const field of ['context', 'instructions', 'evidence'] as const) {
    const fields = Object.hasOwn(volatile, field) ? volatile : task;
    if (fields === task && stableBytes() <= transport) continue;
    const content = fields[field];
    if (typeof content !== 'string' || !content || Buffer.byteLength(content) < 1024) continue;
    const fieldFiles: PromptAttachment[] = [];
    const locator = attachment(fieldFiles, field, content);
    attached.set(field, locator);
    const summary = field === 'context' ? contextSummary(content) : undefined;
    fields[field] = summary && Buffer.byteLength(summary) < hostSegment / 2 ? summary : `Read inputFiles.${field}`;
    const fieldFilesMap = fields === volatile ? volatileFiles : taskFiles;
    fieldFilesMap[field] = locator;
    fields.inputFiles = fieldFilesMap;
    current = render();
    const inlineBytes = fields === task ? stableBytes() : Buffer.byteLength(current.suffix);
    if (inlineBytes + attachedBytes + Buffer.byteLength(content) > logical) {
      if (field === 'context' && assignment.ranges?.length) {
        attached.delete(field);
        delete fieldFilesMap[field];
        fields.context = sourceRetrieval(assignment);
        if (!Object.keys(fieldFilesMap).length) delete fields.inputFiles;
        omitted.add('context:budget');
        locators.add(`source:${assignment.source}`);
        for (const range of assignment.ranges ?? []) locators.add(`source:${assignment.source}:${range.path}:${range.start}-${range.end}`);
        current = render();
      } else {
        omitted.add(`${field}:budget`);
        pending.push(...fieldFiles);
      }
    } else {
      attachedBytes += Buffer.byteLength(content);
      pending.push(...fieldFiles);
    }
    if (Buffer.byteLength(current.suffix) <= transport) {
      files.push(...pending);
      for (const [key, value] of attached) selectInputFiles(key, value, selected, locators);
      return current;
    }
  }
  const attemptFiles: PromptAttachment[] = [];
  const attemptFields = { ...volatile };
  delete attemptFields.inputFiles;
  const attempt = attachment(attemptFiles, 'attempt', canonical(attemptFields));
  const withAttempt = renderAssignment(task, { inputFiles: { ...volatileFiles, attempt } }, parts.unit);
  if (Buffer.byteLength(withAttempt.suffix) <= transport) {
    files.push(...pending, ...attemptFiles);
    for (const [key, value] of attached) selectInputFiles(key, value, selected, locators);
    selectInputFiles('attempt', attempt, selected, locators);
    omitted.add('attempt:inline');
    return withAttempt;
  }
  const complete = canonical({
    ...dynamic, architecture: parts.architecture, ...(omitted.has('context:budget') ? { context: task.context } : {}),
    ...(volatile.recoverySchema !== undefined ? { recoverySchema: volatile.recoverySchema } : {}),
    ...(volatile.recoveryDirective !== undefined ? { recoveryDirective: volatile.recoveryDirective } : {}),
  });
  if (Buffer.byteLength(complete) > logical) omitted.add('assignment:budget');
  const locator = attachment(files, 'assignment', complete);
  selectInputFiles('assignment', locator, selected, locators);
  omitted.add('assignment:inline');
  return renderAssignment({ role: assignment.role }, {
    inputFiles: { assignment: locator },
    ...(volatile.recoveryDirective !== undefined ? { recoveryDirective: volatile.recoveryDirective } : {}),
  }, parts.unit);
}

function optional<T>(value: T | undefined, selected: Set<string>, omitted: Set<string>, name: string) {
  if (value === undefined || value === '' || Array.isArray(value) && !value.length) omitted.add(name);
  else selected.add(name);
  return value;
}

function stableScope(assignment: Assignment): ContextScope | undefined {
  if (assignment.contextScope) return assignment.contextScope;
  if (assignment.job === 'proposal' || assignment.role === 'architect') return { kind: 'run' };
  if (assignment.job === 'workspace' || assignment.job === 'test' || assignment.job === 'examples') return { kind: 'workspace' };
  return undefined;
}

function unitArchitecture(assignment: Assignment) {
  const scope = stableScope(assignment);
  return scope ? scope.kind === 'unit' : !!assignment.plan;
}

function stableFiles(files: PromptAttachment[], field: string, content: string, selected: Set<string>,
  omitted: Set<string>, locators: Set<string>) {
  if (!content) {
    omitted.add(field);
    return undefined;
  }
  selected.add(field);
  if (Buffer.byteLength(content) <= hostSegment / 3) return content;
  const locator = attachment(files, field, content);
  locators.add(`inputFile.${field}`);
  locators.add(locator.name);
  if (locator.lineView) {
    locators.add(`inputFile.${field}.lineView`);
    locators.add(locator.lineView.name);
  }
  selected.add(`inputFile.${field}`);
  return canonical({ inputFile: locator });
}

function section(name: string, content: string | undefined) {
  return content ? `${name}: ${content}` : undefined;
}

function join(blocks: readonly (string | undefined)[]) {
  return blocks.filter((block): block is string => !!block).join(separator);
}

function cacheKey(value: unknown): unknown {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(cacheKey);
  if (value && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)
      .map(([name, field]) => [name, cacheKey(field)]));
  }
  return value;
}

function cumulative(segments: Record<SegmentName, string>, cache: PromptCache): PromptSegments {
  let prefix = '';
  function boundary(name: SegmentName) {
    const value = segments[name];
    if (value) {
      const adjacent = name === 'attempt' || name === 'task' && value.startsWith(',');
      prefix += (prefix && !adjacent ? separator : '') + value;
    }
    return cache.fingerprint(name, prefix);
  }
  return {
    role: boundary('role'), workspace: boundary('workspace'), unit: boundary('unit'),
    task: boundary('task'), attempt: boundary('attempt'),
  };
}

function compilePrompt(request: PromptRequest, cache: PromptCache): AssembledPrompt {
  const { assignment, recovery, context, system } = request;
  const files: PromptAttachment[] = [];
  const selected = new Set<string>(['role', 'task']);
  const omitted = new Set<string>();
  const locators = new Set<string>();
  const project = projectSections(request.project);
  const projectValue = stableFiles(files, 'project', project.global, selected, omitted, locators);
  const workspaceValue = project.workspace && Buffer.byteLength(project.workspace) > hostSegment / 3
    ? stableFiles(files, 'workspace', project.workspace, selected, omitted, locators) : project.workspace;
  const parts = assignmentParts(assignment, recovery);
  if (request.recoverySchema) {
    parts.volatile.recoverySchema = JSON.parse(request.recoverySchema);
    parts.volatile.recoveryDirective = 'Use recoverySchema instead of the stable Output schema for this correction.';
    selected.add('recovery:schema');
  }
  const architectureValue = stableFiles(files, 'architecture', request.architecture, selected, omitted, locators);
  if (parts.unit && Buffer.byteLength(canonical(parts.unit)) > hostSegment / 3) {
    const content = canonical(parts.unit);
    const locator = attachment(files, 'unit', content);
    parts.unit = { inputFile: locator };
    locators.add('inputFile.unit');
    locators.add(locator.name);
    if (locator.lineView) {
      locators.add('inputFile.unit.lineView');
      locators.add(locator.lineView.name);
    }
    selected.add('inputFile.unit');
  }
  const projectLine = section('Project constraints', projectValue);
  const architectureLine = section('Frozen architecture', architectureValue && (
    architectureValue.startsWith('{"inputFile":') ? architectureValue : JSON.stringify(request.architecture)
  ));
  const role = cache.render('role', [request.role, assignment.job ?? null, project.global, request.readInputs,
    context.tools, context.criteria, context.instruction ?? null, request.schema], () => join([
    projectLine, request.readInputs,
    'The target field is the current tree OID. Evidence applies to that tree; observations labeled with other subjects are historical.',
    'For unit compositions, check every deferred task and shared path. Never deliver temporary verification wiring.',
    `AAMF role: ${request.role}. ${ROLE_REGISTRY[request.role].duties}`,
    directive[context.tools], context.criteria,
    section('Output schema', request.schema), context.instruction,
  ]));
  if (context.criteria) selected.add('criteria');
  if (context.instruction) selected.add('instruction');
  if (request.schema) selected.add('schema');
  const workspace = cache.render('workspace', [project.workspace ?? null, unitArchitecture(assignment) ? null : architectureValue ?? null], () => join([
    section('Workspace context', workspaceValue),
    !unitArchitecture(assignment) ? architectureLine : undefined,
  ]));
  const unit = cache.render('unit-architecture', [unitArchitecture(assignment) ? architectureValue ?? null : null], () => join([
    unitArchitecture(assignment) ? architectureLine : undefined,
  ]));
  optional(workspace, selected, omitted, 'workspace');
  optional(parts.unit ? 'unit' : unit, selected, omitted, 'unit');
  optional(assignment.context, selected, omitted, 'context');
  optional(assignment.instructions, selected, omitted, 'instructions');
  optional(assignment.ranges, selected, omitted, 'coverage');
  optional(assignment.evidence, selected, omitted, 'evidence');
  optional(assignment.previous, selected, omitted, 'previous');
  optional(recovery, selected, omitted, 'recovery');
  optional(assignment.findings, selected, omitted, 'findings');
  if (project.workspace) selected.add('workspace:charter');
  if (parts.unit) selected.add('unit:contracts');
  if (parts.parity) selected.add('attempt:parity');
  const body = join([role, workspace, unit, header.trimEnd()]);
  const leading = system && !system.endsWith(separator) ? separator : '';
  const rolePrompt = leading + body + separator;
  const prefix = system + rolePrompt;
  if (Buffer.byteLength(system) > hostSegment || Buffer.byteLength(rolePrompt) > hostSegment || Buffer.byteLength(prefix) >= hostArgument) {
    throw new Error('Prompt prefix exceeds host argv limits');
  }
  const rendered = boundedAssignment(files, assignment, prefix, parts, selected, omitted, locators);
  selected.add('attempt');
  selected.add('assignment');
  locators.add(`tree:${assignment.target}`);
  for (const file of assignment.scope) locators.add(`tree:${assignment.target}:${file}`);
  locators.add(`source:${assignment.source}`);
  for (const range of assignment.ranges ?? []) locators.add(`source:${assignment.source}:${range.path}:${range.start}-${range.end}`);
  const facts = instructionShape.safeParse(json(assignment.instructions));
  if (facts.success) {
    for (const file of Object.keys(facts.data.mappings ?? {})) locators.add(`source:${assignment.source}:${file}`);
    if (facts.data.workspace !== undefined && assignment.contextScope?.kind !== 'unit') selected.add('workspace:inventory');
    else if (assignment.contextScope?.kind === 'unit') omitted.add('workspace:inventory');
  }
  for (const finding of assignment.findings) if (finding.sourceRef) locators.add(`source:${assignment.source}:${finding.sourceRef}`);
  if (parts.parity) for (const file of Object.values(parts.parity)) locators.add(`tree:${assignment.target}:${file}`);
  const unitText = cache.render('unit', [unit, rendered.unit], () =>
    rendered.unit ? join([unit, header.trimEnd()]) + separator + rendered.unit : unit);
  const taskText = rendered.unit ? rendered.task : header + rendered.task;
  const segments = cumulative({
    role: system + leading + role,
    workspace, unit: unitText, task: taskText, attempt: rendered.attempt,
  }, cache);
  return Object.freeze({
    rolePrompt, suffix: rendered.suffix, prefix, segments: Object.freeze(segments), selected: [...selected], omitted: [...omitted], locators: [...locators],
    files: Object.freeze(files),
  });
}

export class PromptAssembler {
  private readonly rendered = new Map<string, string>();
  private readonly fingerprints = new Map<string, { sha256: string; bytes: number }>();

  assemble(request: PromptRequest): AssembledPrompt { return compilePrompt(request, this); }
  static assemble(request: PromptRequest): AssembledPrompt { return assemblePrompt(request); }

  render(name: string, key: unknown, value: () => string): string {
    const id = sha256(canonical([name, cacheKey(key)]));
    const existing = this.rendered.get(id);
    if (existing !== undefined) return existing;
    const rendered = value();
    this.rendered.set(id, rendered);
    return rendered;
  }

  fingerprint(name: SegmentName, prefix: string): { sha256: string; bytes: number } {
    if (name === 'attempt') return Object.freeze({ sha256: sha256(prefix), bytes: Buffer.byteLength(prefix) });
    const digest = sha256(prefix);
    const existing = this.fingerprints.get(digest);
    if (existing) return existing;
    const value = Object.freeze({ sha256: digest, bytes: Buffer.byteLength(prefix) });
    this.fingerprints.set(digest, value);
    return value;
  }

  invalidate() {
    this.rendered.clear();
    this.fingerprints.clear();
  }
}

const shared = new PromptAssembler();

export function assemblePrompt(request: PromptRequest): AssembledPrompt {
  return shared.assemble(request);
}
