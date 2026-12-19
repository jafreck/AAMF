import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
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
  'M0-architecture:keeps production', 'M0-architecture:rejects hidden');
for (const [field, rule] of Object.entries(changeMatrix)) {
  add(`setting:${field}`, 'M1', `Preserve typed values, reject malformed values; change rule: ${rule}`,
    `M0-options:accepts explicit ${field}`, `M0-options:rejects malformed ${field}`);
}
add('bindings', 'M1', 'Stable IDs and separate immutable, plan, verification and assignment bindings',
  'M1-spec:produces versioned', 'M1-spec:separates immutable');
add('configuration', 'M1', 'Resolve style, delegation, paths and host defaults without disabling confinement',
  'M1-spec:normalizes ordered', 'M1-spec:fails closed');
add('acceptance', 'M2', 'Apply a fenced command once, including receipt, evidence, pins and tip',
  'state:compares the expected head', 'state:rolls back the entire acceptance');
add('recovery:layout', 'M2', 'Reopen exactly the supported WAL layout; never migrate another schema',
  'M13-native:restarts after killing the WAL writer with a settled', 'state:rejects incompatible');
add('recovery:interruption', 'M2', 'Preserve unknown dispatch usage and the last complete transaction',
  'M13-native:restarts after killing the WAL writer with a pending', 'M13-native:recovers the last complete');
add('recovery:rewind', 'M2', 'Finish a fenced rewind without exposing a partially selected generation',
  'state:restores cut membership', 'state:recovers a fenced');
add('recovery:metering', 'M2', 'Account for settled dispatches but block capped work after interrupted metering',
  'M13-native:restarts after killing the WAL writer with a settled', 'state:fails a capped admission');
add('recovery:writer', 'M3', 'Exclude competing run and repository owners, recover leases after exit',
  'git:a hard process exit', 'git:excludes both run');
add('recovery:objects', 'M3', 'Restore pinned bytes and modes after GC, refusing corrupt objects',
  'M13-native:recreates binary', 'git:validates named pins');
add('composition', 'M3', 'Compose only scoped, unmodified preimages; reject workspace aliasing',
  'git:composes exact preimages', 'git:rejects mismatched trees');
for (const command of ['backup', 'restore']) {
  add(`cli:${command}`, 'M3', 'Preserve WAL and Git holders as one checked backup; refuse occupied destinations',
    'M3-backup:backs up SQLite', 'M3-backup:backs up SQLite');
}

const packs = builtins.map(capabilities);
for (const { id, ...support } of packs) {
  add(`pack:${id}`, 'M4', `Resolve only declared capabilities; reject unsupported defaults: ${JSON.stringify(support)}`,
    `M4-languages:scaffolds and validates ${id}`, `M4-languages:rejects invalid ${id} overrides`);
}
add('pack:overrides', 'M4', 'Accept declarative extensions and mixed source selection without overwriting existing files',
  'M4-languages:selects mixed', 'M4-languages:guards scaffold');
for (const reporter of reporters) {
  // Each fixture exercises valid, empty, inconsistent, malformed and waived evidence.
  const proof = `M4-reporters:validates ${reporter} test evidence`;
  add(`reporter:${reporter}`, 'M4', 'Require fresh, consistent, nonempty structured cases or a scoped empty waiver', proof, proof);
}
const duties: Record<Role, string> = {
  architect: 'Propose a plan read-only', implementer: 'Write assigned unit paths', resolver: 'Repair authorized paths',
  integrator: 'Compose assigned leaves', auditor: 'Cite only checked paths and assigned obligations',
  'e2e-tester': 'Write assigned E2E tests', 'doc-writer': 'Write assigned documentation',
};
for (const name of role.options) {
  add(`role:${name}`, 'M5', duties[name], `M0-roles:accepts authorized ${name}`, `M0-roles:rejects unauthorized ${name}`);
}
add('backend:replay', 'M5', 'Bind edits and simulated usage to exact prompt hashes',
  'agents:replays exact keyed', 'agents:refuses an entire replay');
add('backend:copilot', 'M5', 'Validate terminal JSONL and account separately for physical retries',
  'agents:counts Cadre’s physical Copilot fallback', 'agents:retains provider usage');
add('backend:claude-code', 'M5', 'Keep system and dynamic prompts separate, constrain grants',
  'agents:passes the exact immutable', 'agents:confines live CLI writes');
add('recovery:provider', 'M5', 'Recover malformed responses read-only; never repeat an edited writer on transport failure',
  'agents:recovers malformed writer', 'agents:retries a transport');
add('scheduling', 'M5', 'Join the remaining keyed manifest with bounded workers, draining on cancellation',
  'graph:a nested join', 'graph:drains concurrent');
for (const [scope, expected] of Object.entries(gates)) {
  for (const gate of expected) {
    add(`gate:${scope}:${gate}`, 'M6', 'Run on the bound tree; block assurance on absent or failed evidence',
      `M0-gates:${scope} runs the exact`, `M0-gates:${scope} blocks missing or failed ${gate}`);
  }
}
add('oracle:capture', 'M6', 'Preserve binary evidence; detect behaviorally wrong mutations',
  'verification:round-trips binary', 'M13-quality:rejects a compiling mutation');
add('knowledge', 'M7', 'Require indexed symbols, profiles, assets and exact selected source bytes',
  'knowledge:indexes real SCIP', 'knowledge:does not accept a files-only baseline');
add('plan', 'M7', 'Freeze covered, attributed ranges on a validated DAG',
  'knowledge:maps exact split', 'knowledge:rejects ambiguous IDs');
add('recovery:freeze', 'M7', 'Reopen init and proposal; promote only the verified scaffold',
  'knowledge:reopens init', 'state:rejects temporary wiring');
add('recovery:repair', 'M8', 'Retain the edit, then independently confirm only causal findings',
  'M8-repairs:resumes a retained edit', 'M8-repairs:rejects a noncausal');
add('repair:scope', 'M8', 'Separate scope decisions, isolate failed packages and recheck the retained subset',
  'M8-repairs:records requested scope', 'M8-repairs:isolates failing packages');
add('units', 'M9', 'Join serial and wide units deterministically without overwriting conflicting work',
  'M9-units:overlaps independent units', 'M9-units:does not overwrite');
add('recovery:api', 'M9', 'Recheck affected certificates and respect the evolution allowance',
  'M9-units:recovers an interrupted API', 'M9-units:does not convert a blocked exhausted');
add('recovery:private', 'M9', 'Resume from retained edits after checkout and process loss',
  'recovery:resumes retained serial', 'recovery:can lose the entire process');
add('convergence', 'M10', 'Keep red-baseline progress distinct from a passing workspace',
  'M10-convergence:retains admitted', 'M10-convergence:rejects combined-only');
add('finalization', 'M10', 'Require complete shard verdicts and preserve verified state on protected test failure',
  'M10-convergence:requires every shard', 'M10-convergence:rejects a resolver');
const lifecycle = {
  preflight: ['Check prerequisites without creating a target', 'M0-comparison:CLI: ready', 'M0-comparison:CLI: absent source'],
  run: ['Execute only through the requested boundary', 'migration:ports a real indexed', 'M0-comparison:CLI: invalid stop'],
  resume: ['Continue interrupted work or rewind to an immutable safe point', 'M11-operators:cancels before', 'M0-comparison:CLI: resume without'],
  retry: ['Record affected work and scoped overrides', 'M11-operators:rechecks adoption', 'M0-comparison:CLI: retry without'],
  adopt: ['Verify the selected patch or commit exactly once', 'git:isolates patch', 'M0-comparison:CLI: adopt without'],
  export: ['Journal CAS delivery and do not repeat ambiguous requests', 'M11-operators:journals observed', 'M0-comparison:CLI: export without'],
} as const;
for (const command of Object.keys(lifecycle) as (keyof typeof lifecycle)[]) {
  const flags = options[command].join(' ');
  const [outcome, positive, negative] = lifecycle[command];
  add(`cli:${command}`, 'M11', `${outcome} (${flags})`, positive, negative);
}
add('cli:rewind', 'M11', 'Reproduce the selected commit across a generation change',
  'recovery:admits independent leaves', 'M0-comparison:CLI: resume without');
add('cli:global', 'M11', 'Parse -c/--config, --json and --log-level; --dry-run never implies execution',
  'M0-comparison:CLI: project only', 'M0-comparison:CLI: invalid level');
add('cli:help', 'M11', 'Report --version and --help, rejecting unknown options',
  'M0-comparison:CLI: version', 'M0-comparison:CLI: unknown option');
add('recovery:adoption', 'M11', 'Finish a pending adoption before ordinary work',
  'M11-operators:rechecks adoption', 'M0-comparison:CLI: adopt without');
add('scale', 'M13', 'Retain indexed lookups under growth and drain under saturation',
  'M13-scale:keeps indexed lookups', 'M13-scale:cancels at capacity');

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
    name: `${basename(suite.name, '.test.ts')}:${test.fullName}`, status: test.status,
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
