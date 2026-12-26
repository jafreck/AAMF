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
add('acceptance', 'M2', 'Record ordered checkpoints atomically inside synchronous ledger transactions',
  'unit/state/checkpoints:checkpoints, sources, objects, and plans records and queries ordered checkpoints',
  'unit/state/schema:schema enforces synchronous atomic');
add('recovery:layout', 'M2', 'Reopen exactly the supported WAL layout; never migrate another schema',
  'system/state/schema:restarts after killing the WAL writer with a settled', 'system/state/accept:rejects incompatible');
add('recovery:interruption', 'M2', 'Preserve unknown dispatch usage and the last complete transaction',
  'system/state/schema:restarts after killing the WAL writer with a pending', 'system/state/schema:recovers the last complete');
add('recovery:rewind', 'M2', 'Rewind to a checkpoint in a new generation while preserving prior generation history',
  'unit/state/operator:operator transitions and exports rewinds to a target checkpoint',
  'system/state/accept:advances generation atomically on rewind');
add('recovery:metering', 'M2', 'Account for settled dispatches, invocations, and token budgets cleanly',
  'system/state/schema:restarts after killing the WAL writer with a settled',
  'unit/state/execution:execution state tracks invocations, accounting, and token budgets');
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
add('pack:overrides', 'M4', 'Accept declarative extensions and mixed source selection while rejecting invalid indexer overrides',
  'unit/languages/index:selects mixed', 'unit/languages/index:rejects indexer overrides for unselected');
for (const reporter of reporterIds) {
  const proof = `unit/languages/reporters:validates ${reporter} test evidence`;
  add(`reporter:${reporter}`, 'M4', 'Require fresh, consistent, nonempty structured cases or a scoped empty waiver', proof, proof);
}
const duties: Record<Role, string> = {
  planner: 'Propose a plan read-only', implementer: 'Write assigned unit paths', resolver: 'Repair authorized paths',
  auditor: 'Cite only checked paths and assigned obligations', finalizer: 'Write assigned E2E tests and documentation',
};
for (const name of role.options) {
  add(`role:${name}`, 'M5', duties[name], `unit/agents/roles:accepts authorized ${name}`, 'unit/agents/roles:rejects malformed or cross-role fields');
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
add('recovery:freeze', 'M7', 'Reopen init and proposal; bind source manifests and reject drift',
  'system/migration/planning:reopens init',
  'unit/state/checkpoints:checkpoints, sources, objects, and plans binds and validates source manifests and rejects drift');
add('recovery:repair', 'M8', 'Run bounded edit-only repair loops and pause cleanly on budget exhaustion',
  'unit/migration/task-runner:runTask runs bounded edit-only repair loop',
  'unit/migration/task-runner:runTask pauses cleanly with TaskBudgetPausedError');
add('repair:scope', 'M8', 'Cluster related findings by repairGroup and cap parallel repair batches',
  'unit/migration/repair:partitionFindings groups findings sharing the same repairGroup',
  'unit/migration/repair:partitionFindings caps clusters to maxAgents');
add('units', 'M9', 'Join serial and wide units deterministically with exclusive file locking and safe boundaries',
  'fake-integration/units:overlaps independent units', 'fake-integration/units:rejects a stop boundary behind the current head');
add('recovery:api', 'M9', 'Reverify affected upstream units on spillover and reject harmful out-of-scope edits',
  'fake-integration/units-api:eagerly reverifies and repairs a completed upstream unit', 'fake-integration/units-api:rejects harmful spillover via task audit findings');
add('recovery:private', 'M9', 'Resume across crashes and process loss after every checkpoint',
  'system/state/retry:resumes across crashes', 'system/state/recovery:can lose the entire process');
add('convergence', 'M10', 'Repair workspace failures in cohesive clusters and isolate regressing branches',
  'fake-integration/convergence:repairs Stage 4 workspace failures in parallel cohesive clusters', 'fake-integration/convergence:falls back to non-regressing individual branches');
add('finalization', 'M10', 'Repair Stage 5 E2E reproducer failures while protecting pinned test files',
  'fake-integration/convergence:repairs Stage 5 E2E reproducer failure', 'fake-integration/convergence:rejects a resolver modifying the pinned end-to-end reproducer test');
const lifecycle = {
  preflight: ['Check prerequisites without creating a target', 'system/comparison:CLI: ready', 'system/comparison:CLI: absent source'],
  run: ['Execute only through the requested boundary', 'system/e2e/migration:ports a real indexed', 'system/comparison:CLI: invalid stop'],
  resume: ['Continue interrupted work or rewind to an immutable safe point', 'fake-integration/run:cancels before', 'system/comparison:CLI: resume without'],
  retry: ['Record affected work and scoped overrides', 'system/run:records verified adoption', 'system/comparison:CLI: retry without'],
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
add('recovery:adoption', 'M11', 'Finish a pending adoption before ordinary work and reject failed adoptions',
  'system/run:records verified adoption', 'system/run:does not publish a failed or aborted adoption');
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
