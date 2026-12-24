import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { role, type Role } from '../src/contracts.ts';
import { builtins, capabilities } from '../src/languages/index.ts';
import { reporters } from '../src/languages/model.ts';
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
  'architecture:keeps production', 'architecture:rejects hidden');
for (const [field, rule] of Object.entries(changeMatrix)) {
  add(`setting:${field}`, 'M1', `Preserve typed values, reject malformed values; change rule: ${rule}`,
    `configuration:accepts explicit ${field}`, `configuration:rejects malformed ${field}`);
}
add('bindings', 'M1', 'Stable IDs and separate immutable, plan, verification and assignment bindings',
  'spec.slow:produces versioned', 'spec.slow:separates immutable');
add('configuration', 'M1', 'Resolve style, delegation, paths and host defaults without disabling confinement',
  'spec.slow:normalizes ordered', 'spec.slow:fails closed');
add('acceptance', 'M2', 'Apply a fenced command once, including receipt, evidence, pins and tip',
  'state/accept:compares the expected head', 'state/accept:rolls back the entire acceptance');
add('recovery:layout', 'M2', 'Reopen exactly the supported WAL layout; never migrate another schema',
  'state/schema.slow:restarts after killing the WAL writer with a settled', 'state/accept.slow:rejects incompatible');
add('recovery:interruption', 'M2', 'Preserve unknown dispatch usage and the last complete transaction',
  'state/schema.slow:restarts after killing the WAL writer with a pending', 'state/schema.slow:recovers the last complete');
add('recovery:rewind', 'M2', 'Finish a fenced rewind without exposing a partially selected generation',
  'state/recovery:restores cut membership', 'state/accept.slow:recovers a fenced');
add('recovery:metering', 'M2', 'Account for settled dispatches but block capped work after interrupted metering',
  'state/schema.slow:restarts after killing the WAL writer with a settled', 'state/assignment:fails a capped admission');
add('recovery:writer', 'M3', 'Exclude competing run and repository owners, recover leases after exit',
  'workspace/index.slow:a hard process exit', 'workspace/index.slow:excludes both run');
add('recovery:objects', 'M3', 'Restore pinned bytes and modes after GC, refusing corrupt objects',
  'workspace/integrity.slow:recreates binary', 'workspace/index.slow:validates named pins');
add('composition', 'M3', 'Compose only scoped, unmodified preimages; reject workspace aliasing',
  'workspace/index.slow:composes exact preimages', 'workspace/index.slow:rejects mismatched trees');
for (const command of ['backup', 'restore']) {
  add(`cli:${command}`, 'M3', 'Preserve WAL and Git holders as one checked backup; refuse occupied destinations',
    'backup.slow:backs up SQLite', 'backup.slow:backs up SQLite');
}

const packs = builtins.map(capabilities);
for (const { id, ...support } of packs) {
  add(`pack:${id}`, 'M4', `Resolve only declared capabilities; reject unsupported defaults: ${JSON.stringify(support)}`,
    `languages/index:scaffolds and validates ${id}`, `languages/index:rejects invalid ${id} overrides`);
}
add('pack:overrides', 'M4', 'Accept declarative extensions and mixed source selection without overwriting existing files',
  'languages/index:selects mixed', 'languages/index:guards scaffold');
for (const reporter of reporters) {
  // Each fixture exercises valid, empty, inconsistent, malformed and waived evidence.
  const proof = `languages/reporters:validates ${reporter} test evidence`;
  add(`reporter:${reporter}`, 'M4', 'Require fresh, consistent, nonempty structured cases or a scoped empty waiver', proof, proof);
}
const duties: Record<Role, string> = {
  architect: 'Propose a plan read-only', implementer: 'Write assigned unit paths', resolver: 'Repair authorized paths',
  integrator: 'Compose assigned leaves', auditor: 'Cite only checked paths and assigned obligations',
  'e2e-tester': 'Write assigned E2E tests', 'doc-writer': 'Write assigned documentation',
};
for (const name of role.options) {
  add(`role:${name}`, 'M5', duties[name], `agents/roles:accepts authorized ${name}`, `agents/roles:rejects unauthorized ${name}`);
}
add('backend:replay', 'M5', 'Bind edits and simulated usage to exact prompt hashes',
  'agents/replay:replays exact keyed', 'agents/replay:refuses an entire replay');
add('backend:copilot', 'M5', 'Validate terminal JSONL and account separately for physical retries',
  'agents/provider.slow:counts Cadre’s physical Copilot fallback', 'agents/provider.slow:retains provider usage');
add('backend:claude-code', 'M5', 'Keep system and dynamic prompts separate, constrain grants',
  'agents/provider.slow:passes the exact immutable', 'agents/provider.slow:confines live CLI writes');
add('recovery:provider', 'M5', 'Recover malformed responses read-only; never repeat an edited writer on transport failure',
  'agents/provider.slow:recovers malformed writer', 'agents/provider.slow:retries a transport');
add('scheduling', 'M5', 'Join the remaining keyed manifest with bounded workers, draining on cancellation',
  'migration/graph:a nested join', 'migration/graph:drains concurrent');
for (const [scope, expected] of Object.entries(gates)) {
  for (const gate of expected) {
    add(`gate:${scope}:${gate}`, 'M6', 'Run on the bound tree; block assurance on absent or failed evidence',
      `verification/index:${scope} runs the exact`, `verification/index:${scope} blocks missing or failed ${gate}`);
  }
}
add('oracle:capture', 'M6', 'Preserve binary evidence; detect behaviorally wrong mutations',
  'verification/oracle.slow:round-trips binary', 'qualification/oracle.slow:rejects a compiling mutation');
add('knowledge', 'M7', 'Require indexed symbols, profiles, assets and exact selected source bytes',
  'knowledge/index.slow:indexes real SCIP', 'knowledge/index.slow:does not accept a files-only baseline');
add('plan', 'M7', 'Freeze covered, attributed ranges on a validated DAG',
  'knowledge/plan:maps exact split', 'knowledge/plan:rejects ambiguous IDs');
add('recovery:freeze', 'M7', 'Reopen init and proposal; promote only the verified scaffold',
  'migration/planning.slow:reopens init', 'state/accept:rejects temporary wiring');
add('recovery:repair', 'M8', 'Retain the edit, then independently confirm only causal findings',
  'migration/operations:resumes a retained edit', 'migration/operations:rejects a noncausal');
add('repair:scope', 'M8', 'Separate scope decisions, isolate failed packages and recheck the retained subset',
  'migration/operations:records requested scope', 'migration/operations:isolates failing packages');
add('units', 'M9', 'Join serial and wide units deterministically without overwriting conflicting work',
  'migration/units:overlaps independent units', 'migration/units:does not overwrite');
add('recovery:api', 'M9', 'Recheck affected certificates and respect the evolution allowance',
  'migration/units:recovers an interrupted API', 'migration/units:does not convert a blocked exhausted');
add('recovery:private', 'M9', 'Resume from retained edits after checkout and process loss',
  'state/retry.slow:resumes retained serial', 'state/recovery.slow:can lose the entire process');
add('convergence', 'M10', 'Keep red-baseline progress distinct from a passing workspace',
  'migration/convergence:retains admitted', 'migration/convergence:rejects combined-only');
add('finalization', 'M10', 'Require complete shard verdicts and preserve verified state on protected test failure',
  'migration/convergence:requires every shard', 'migration/convergence:rejects a resolver');
const lifecycle = {
  preflight: ['Check prerequisites without creating a target', 'e2e/comparison.slow:CLI: ready', 'e2e/comparison.slow:CLI: absent source'],
  run: ['Execute only through the requested boundary', 'e2e/migration.slow:ports a real indexed', 'e2e/comparison.slow:CLI: invalid stop'],
  resume: ['Continue interrupted work or rewind to an immutable safe point', 'run:cancels before', 'e2e/comparison.slow:CLI: resume without'],
  retry: ['Record affected work and scoped overrides', 'run.slow:rechecks adoption', 'e2e/comparison.slow:CLI: retry without'],
  adopt: ['Verify the selected patch or commit exactly once', 'workspace/index.slow:isolates patch', 'e2e/comparison.slow:CLI: adopt without'],
  export: ['Journal CAS delivery and do not repeat ambiguous requests', 'run.slow:journals observed', 'e2e/comparison.slow:CLI: export without'],
} as const;
for (const command of Object.keys(lifecycle) as (keyof typeof lifecycle)[]) {
  const flags = options[command].join(' ');
  const [outcome, positive, negative] = lifecycle[command];
  add(`cli:${command}`, 'M11', `${outcome} (${flags})`, positive, negative);
}
add('cli:rewind', 'M11', 'Reproduce the selected commit across a generation change',
  'migration/units.slow:admits independent leaves', 'e2e/comparison.slow:CLI: resume without');
add('cli:global', 'M11', 'Parse -c/--config, --json and --log-level; --dry-run never implies execution',
  'e2e/comparison.slow:CLI: project only', 'e2e/comparison.slow:CLI: invalid level');
add('cli:help', 'M11', 'Report --version and --help, rejecting unknown options',
  'e2e/comparison.slow:CLI: version', 'e2e/comparison.slow:CLI: unknown option');
add('recovery:adoption', 'M11', 'Finish a pending adoption before ordinary work',
  'run.slow:rechecks adoption', 'e2e/comparison.slow:CLI: adopt without');
add('scale', 'M13', 'Retain indexed lookups under growth and drain under saturation',
  'state/accept.scale.slow:keeps indexed lookups', 'migration/graph:drains concurrent');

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
