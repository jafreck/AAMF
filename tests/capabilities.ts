import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { role, type Role } from '../src/contracts.ts';
import { builtins, capabilities, reporterIds } from '../src/languages/index.ts';
import { changeMatrix } from '../src/spec.ts';
import { gates, options } from './behavior-corpus.ts';

interface Requirement {
  id: string;
  owner: string;
  outcome: string;
  positive: string;
  negative: string;
}

const register: Requirement[] = [];
function add(id: string, owner: string, outcome: string, positive: string, negative: string) {
  register.push({ id, owner, outcome, positive, negative });
}

add('architecture', 'M0', 'Only standalone public dependencies and acyclic production edges',
  'unit/architecture:keeps production', 'unit/architecture:rejects hidden');
for (const [field, rule] of Object.entries(changeMatrix)) {
  add(`setting:${field}`, 'M1', `Preserve typed values, reject malformed values; change rule: ${rule}`,
    `unit/configuration:accepts explicit ${field}`, `unit/configuration:rejects malformed ${field}`);
}
add('bindings', 'M1', 'Stable IDs and separate immutable, plan, verification and assignment bindings',
  'system/spec:produces versioned', 'system/spec:separates immutable');
add('configuration', 'M1', 'Resolve style, delegation, paths and host defaults without disabling confinement',
  'system/spec:normalizes ordered', 'system/spec:fails closed');
add('acceptance', 'M2', 'Apply a fenced command once, including receipt, evidence, pins and tip',
  'unit/state/accept:compares the expected head', 'unit/state/accept:rolls back the entire acceptance');
add('recovery:layout', 'M2', 'Reopen exactly the supported WAL layout; never migrate another schema',
  'system/state/schema:restarts after killing the WAL writer with a settled', 'system/state/accept:rejects incompatible');
add('recovery:interruption', 'M2', 'Preserve unknown dispatch usage and the last complete transaction',
  'system/state/schema:restarts after killing the WAL writer with a pending', 'system/state/schema:recovers the last complete');
add('recovery:rewind', 'M2', 'Finish a fenced rewind without exposing a partially selected generation',
  'unit/state/recovery:restores cut membership', 'system/state/accept:recovers a fenced');
add('recovery:metering', 'M2', 'Account for settled dispatches and keep capped work open after interrupted metering without inventing zero spend',
  'system/state/schema:restarts after killing the WAL writer with a settled', 'unit/state/assignment:keeps capped admissions open');
add('recovery:writer', 'M3', 'Exclude competing run and repository owners, recover leases after exit',
  'system/workspace/index:a hard process exit', 'system/workspace/index:excludes both run');
add('recovery:objects', 'M3', 'Restore pinned bytes and modes after GC, refusing corrupt objects',
  'system/workspace/integrity:recreates binary', 'system/workspace/index:validates named pins');
add('composition', 'M3', 'Compose only scoped, unmodified preimages; reject workspace aliasing',
  'system/workspace/index:composes exact preimages', 'system/workspace/index:rejects mismatched trees');
for (const command of ['backup', 'restore']) {
  add(`cli:${command}`, 'M3', 'Preserve WAL and Git holders as one checked backup; refuse occupied destinations',
    'system/backup:backs up SQLite', 'system/backup:backs up SQLite');
}

const packs = builtins.map(capabilities);
for (const { id, ...support } of packs) {
  add(`pack:${id}`, 'M4', `Resolve only declared capabilities; reject unsupported defaults: ${JSON.stringify(support)}`,
    `unit/languages/index:resolves and validates ${id} pack metadata`, `unit/languages/index:rejects invalid ${id} overrides`);
}
add('pack:overrides', 'M4', 'Accept declarative extensions and mixed source selection while guarding temporary wiring paths',
  'unit/languages/index:selects mixed', 'unit/languages/index:guards temporary wiring');
for (const reporter of reporterIds) {
  const proof = `unit/languages/reporters:validates ${reporter} test evidence`;
  add(`reporter:${reporter}`, 'M4', 'Require fresh, consistent, nonempty structured cases or a scoped empty waiver', proof, proof);
}
const duties: Record<Role, string> = {
  planner: 'Propose a plan read-only', implementer: 'Write assigned unit paths', resolver: 'Repair authorized paths',
  auditor: 'Cite only checked paths and assigned obligations', finalizer: 'Write assigned E2E tests and documentation',
};
for (const name of role.options) {
  add(`role:${name}`, 'M5', duties[name], `unit/agents/roles:accepts authorized ${name}`, `unit/agents/roles:rejects unauthorized ${name}`);
}
add('backend:replay', 'M5', 'Bind edits and simulated usage to exact prompt hashes',
  'unit/agents/replay:replays exact keyed', 'unit/agents/replay:refuses an entire replay');
add('backend:copilot', 'M5', 'Validate terminal JSONL and account separately for physical retries',
  'system/agents/provider:counts Cadre’s physical Copilot fallback', 'system/agents/provider:retains provider usage');
add('backend:claude-code', 'M5', 'Keep system and dynamic prompts separate, constrain grants',
  'system/agents/provider:passes the exact immutable', 'system/agents/provider:confines live CLI writes');
add('recovery:provider', 'M5', 'Recover malformed responses read-only; never repeat an edited writer on transport failure',
  'system/agents/provider:recovers malformed writer', 'system/agents/provider:retries a transport');
add('scheduling', 'M5', 'Join the remaining keyed manifest with bounded workers, draining on cancellation',
  'unit/migration/graph:a nested join', 'unit/migration/graph:drains concurrent');
for (const [scope, expected] of Object.entries(gates)) {
  for (const gate of expected) {
    add(`gate:${scope}:${gate}`, 'M6', 'Run on the bound tree; block assurance on absent or failed evidence',
      `system/verification/index:${scope} runs the exact`, `system/verification/index:${scope} blocks missing or failed ${gate}`);
  }
}
add('oracle:verify', 'M6', 'Verify oracle behavior without modifying candidates; detect behaviorally wrong mutations',
  'system/verification/oracle:verifies oracle behavior', 'system/qualification/oracle:rejects a compiling mutation');
add('knowledge', 'M7', 'Require indexed symbols, profiles, assets and exact selected source bytes',
  'system/knowledge/index:indexes real SCIP', 'system/knowledge/index:does not accept a files-only baseline');
add('plan', 'M7', 'Freeze covered, attributed ranges on a validated DAG',
  'unit/knowledge/plan:validates explicit task range partitions', 'unit/knowledge/plan:rejects ambiguous IDs');
add('recovery:freeze', 'M7', 'Reopen init and proposal; promote only the verified scaffold',
  'system/migration/planning:reopens init', 'unit/state/accept:rejects temporary wiring');
add('recovery:repair', 'M8', 'Retain the edit, then independently confirm only causal findings',
  'unit/migration/operations:resumes a retained edit', 'unit/migration/operations:rejects a noncausal');
add('repair:scope', 'M8', 'Separate scope decisions, isolate failed packages and recheck the retained subset',
  'unit/migration/operations:records requested scope', 'unit/migration/operations:isolates failing packages');
add('units', 'M9', 'Join serial and wide units deterministically without overwriting conflicting work',
  'fake-integration/units:overlaps independent units', 'fake-integration/units:does not overwrite');
add('recovery:api', 'M9', 'Recheck affected certificates and respect the evolution allowance',
  'fake-integration/units:recovers an interrupted API', 'fake-integration/units:does not convert a blocked exhausted');
add('recovery:private', 'M9', 'Resume from retained edits after checkout and process loss',
  'system/state/retry:resumes retained serial', 'system/state/recovery:can lose the entire process');
add('convergence', 'M10', 'Keep red-baseline progress distinct from a passing workspace',
  'fake-integration/convergence:retains admitted', 'fake-integration/convergence:rejects combined-only');
add('finalization', 'M10', 'Require complete shard verdicts and preserve verified state on protected test failure',
  'fake-integration/convergence:requires every shard', 'fake-integration/convergence:rejects a resolver');
const lifecycle = {
  preflight: ['Check prerequisites without creating a target', 'system/comparison:CLI: ready', 'system/comparison:CLI: absent source'],
  run: ['Execute only through the requested boundary', 'system/e2e/migration:ports a real indexed', 'system/comparison:CLI: invalid stop'],
  resume: ['Continue interrupted work or rewind to an immutable safe point', 'fake-integration/run:cancels before', 'system/comparison:CLI: resume without'],
  retry: ['Record affected work and scoped overrides', 'system/run:rechecks adoption', 'system/comparison:CLI: retry without'],
  adopt: ['Verify the selected patch or commit exactly once', 'system/workspace/index:isolates patch', 'system/comparison:CLI: adopt without'],
  export: ['Journal CAS delivery and do not repeat ambiguous requests', 'system/run:journals observed', 'system/comparison:CLI: export without'],
} as const;
for (const command of Object.keys(lifecycle) as (keyof typeof lifecycle)[]) {
  const flags = options[command].join(' ');
  const [outcome, positive, negative] = lifecycle[command];
  add(`cli:${command}`, 'M11', `${outcome} (${flags})`, positive, negative);
}
add('cli:rewind', 'M11', 'Reproduce the selected commit across a generation change',
  'system/migration/units:admits independent leaves', 'system/comparison:CLI: resume without');
add('cli:global', 'M11', 'Parse -c/--config, --json and --log-level; --dry-run never implies execution',
  'system/comparison:CLI: project only', 'system/comparison:CLI: invalid level');
add('cli:help', 'M11', 'Report --version and --help, rejecting unknown options',
  'system/comparison:CLI: version', 'system/comparison:CLI: unknown option');
add('recovery:adoption', 'M11', 'Finish a pending adoption before ordinary work',
  'system/run:rechecks adoption', 'system/comparison:CLI: adopt without');
add('scale', 'M13', 'Retain indexed lookups under growth and drain under saturation',
  'scale/accept.scale:keeps indexed lookups', 'unit/migration/graph:drains concurrent');

const results = z.object({
  success: z.boolean(),
  testResults: z.array(z.object({
    name: z.string(),
    assertionResults: z.array(z.object({ fullName: z.string(), status: z.string() })),
  })),
});

export function qualify(report: unknown) {
  const run = results.parse(report);
  const receipts = run.testResults.flatMap(suite => suite.assertionResults.map(test => ({
    name: `${relative(resolve('tests'), suite.name).split(sep).join('/').replace(/\.test\.ts$/, '')}:${test.fullName}`, status: test.status,
  })));
  function proof(selector: string) {
    const hits = receipts.filter(test => test.name === selector || test.name.startsWith(`${selector} `)
      || test.name.startsWith(`${selector},`));
    return hits.length === 1 && hits[0].status === 'passed' ? hits[0].name : null;
  }
  const entries = register.map(requirement => ({
    ...requirement, evidence: { positive: proof(requirement.positive), negative: proof(requirement.negative) },
  }));
  const missing = entries.filter(({ evidence }) => !evidence.positive || !evidence.negative).map(item => item.id);
  return { passed: run.success && !missing.length, missing, entries };
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) throw new Error('Usage: node tests/capabilities.ts <vitest-results.json> | --list');
  if (path === '--list') console.log(JSON.stringify(register, null, 2));
  else {
    const report = qualify(JSON.parse(readFileSync(path, 'utf8')));
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) {
      console.error(`Qualification failed; missing positive or negative evidence: ${report.missing.join(', ')}`);
      process.exitCode = 1;
    }
  }
}
