import { once } from 'node:events';
import { join } from 'node:path';
import { AamfRuntime } from '../../src/pipeline/index.js';
import { GitWorkspaceRepo, type FaultInjector, type RunLedger } from '../../src/workspace/index.js';
import {
  apiBytes, auditReply, exposeStage5Audits, extraUnitPath, failedOracle, fixedVerdicts,
  pathFinding, readFixtureFile, recoveryFixture, recoverySandbox, repairMarker, resolverComplete,
} from './coverage-recovery-fixture.js';
import { barrier, processResult } from './scripted-migration-io.js';

const [, , root, action, targetAlias] = process.argv;
if (!root || !action || !process.send) throw new Error('Expected root, action, and parent IPC');
const send = process.send.bind(process);

async function hold(point: Record<string, unknown> = {}) {
  const command = once(process, 'message');
  send({ type: 'held', ...point });
  const [message]: unknown[] = await command;
  if (message !== 'release') throw new Error('Unexpected parent IPC command');
}

const newRun = ['publish', 'wave', 'stage4-wave', 'fence', 'wip', 'lock-owner', 'lock-loser'].includes(action);
const wave = ['wave', 'resume-wave'].includes(action);
const stage4Wave = ['stage4-wave', 'resume-stage4-wave'].includes(action);
const fixture = await recoveryFixture(root, { seed: newRun && action !== 'lock-loser', multi: wave || stage4Wave });
const core = fixture.targetFile;
const api = extraUnitPath('api');
const seenWorkers = new Set<string>();
const workersReady = barrier();
const unfinished = barrier();
let publisher: RunLedger | undefined;
const faults: FaultInjector = {
  async afterProjection(event) {
    if (action === 'publish' && event.kind === 'unit-publish') await hold(event);
    if (action === 'wave' && event.kind === 'repair' && event.opId.includes(':wave:')) {
      await hold({ ...event, workers: [...seenWorkers].sort() });
    }
    if (action === 'stage4-wave' && event.kind === 'repair' && event.opId.includes(':package:')) await hold(event);
  },
  async beforeCommit(event) {
    if (action !== 'fence' || event.kind !== 'unit-publish' || !publisher) return;
    const stale = publisher;
    const obligation = stale.listObligations().find(item => item.status === 'open');
    if (!obligation) throw new Error('Expected an open obligation at the stale-writer cut');
    await hold({ ...event, obligationId: obligation.id });
    try {
      stale.obligationStore().edit(event.generation, draft => draft.discharge(obligation.id, event.treeOid, 'stale witness'));
      send({ type: 'settlement', accepted: true });
    } catch (error) {
      send({ type: 'settlement', accepted: false, error: String(error) });
    }
  },
  async afterUnitWip(event) {
    if (action === 'wip' && event.state.completedTaskIds.length) await hold({ commitOid: event.commitOid });
  },
  ...(action === 'lock-owner' ? {
    async afterSafePoint(point) { if (point.name === 'skeleton') await hold({ commitOid: point.commitOid }); },
  } : {}),
};

if (newRun && action !== 'lock-owner' && action !== 'lock-loser') fixture.prime();
if (action === 'lock-owner') fixture.architect();
if (stage4Wave) {
  const draft = '// interrupted draft, never published\n';
  fixture.script.agent('resolver', { stage: 4 }, async call => {
    const { request, exec } = call;
    const scope = request.dispatch?.scope;
    if (request.prompt.resolverProfile !== 'wave') throw new Error('Expected scoped Stage 4 wave');
    if (action === 'stage4-wave' && scope?.endsWith(':cluster-1')) {
      await unfinished.reached;
      return { output: resolverComplete, edits: [{ path: api, content: apiBytes('api') + repairMarker }] };
    }
    if (!scope?.endsWith(':cluster-2')) throw new Error(`Unexpected Stage 4 worker dispatch: ${scope}`);
    if (action === 'stage4-wave') {
      await call.edit({ path: core, content: fixture.output(1) + draft });
      await unfinished.pause(exec.signal);
      throw new Error('Unfinished worker was released before SIGKILL');
    }
    if (await readFixtureFile(exec.cwd, core) !== fixture.output(1)
      || await readFixtureFile(exec.cwd, api) !== apiBytes('api') + repairMarker) {
      throw new Error('Resumed worker did not start from the first package’s exact published tree');
    }
    await hold({ scope });
    return { output: resolverComplete, edits: [{ path: core, content: fixture.output(1) + repairMarker }] };
  }, action === 'stage4-wave' ? 2 : 1);
}
if (action === 'wave') {
  fixture.script.agent('resolver', { stage: 5 }, async ({ request, exec }) => {
    const path = request.prompt.combinedPrompt.includes('`fixture:core`') ? core : api;
    seenWorkers.add(path);
    if (seenWorkers.size === 2) workersReady.release();
    await workersReady.pause(exec.signal);
    return {
      output: resolverComplete,
      edits: [{ path, content: (path === core ? fixture.output(1) : apiBytes('api')) + repairMarker }],
    };
  }, 2);
}
const backend = wave ? exposeStage5Audits(fixture.script, async (request, cwd) => {
  const paths = [core, api];
  const checked = [...paths, 'packages/core/src/index.ts', 'packages/api/src/index.ts'];
  if (request.prompt.combinedPrompt.includes('Open Blocking Findings Requiring Verdict')) {
    for (const path of paths) {
      if (!(await readFixtureFile(cwd, path)).includes(repairMarker)) throw new Error(`Missing repaired ${path}`);
    }
    return auditReply(checked, [], { verdicts: fixedVerdicts(request, 'Both repair markers are on the recovered tree') });
  }
  const findings = [];
  for (const [index, path] of paths.entries()) {
    if (!(await readFixtureFile(cwd, path)).includes(repairMarker)) {
      findings.push(pathFinding(`fixture:${index === 0 ? 'core' : 'api'}`, path));
    }
  }
  return auditReply(checked, findings);
}) : fixture.script.backend;
const sandbox = stage4Wave ? recoverySandbox(fixture.script, request => {
  if (request.command !== 'fixture-verify') return undefined;
  return (async () => {
    const findings = [];
    for (const [id, path] of [['api', api], ['core', core]] as const) {
      if (!(await readFixtureFile(request.cwd, path)).includes(repairMarker)) {
        findings.push(pathFinding(`${id}-primary`, path), pathFinding(`${id}-secondary`, path));
      }
    }
    return findings.length > 0 ? failedOracle(findings) : processResult('Both packages match the oracle');
  })();
}) : fixture.script.sandbox;
const spec = action === 'lock-loser' && targetAlias ? {
  ...fixture.spec,
  target: { ...fixture.spec.target, outputPath: targetAlias },
  pipeline: { ...fixture.spec.pipeline, stateDir: join(root, 'loser-state') },
} : fixture.spec;

const runtime = new AamfRuntime(spec, {
  backend, sandbox,
  sourceIndexService: fixture.sourceIndexService, enableTargetIndex: false,
  targetLockDir: join(root, 'locks'), faultInjector: faults,
  createGitRepo(options) {
    const repo = new GitWorkspaceRepo(options);
    if (action === 'fence') {
      const promote = repo.promote.bind(repo);
      repo.promote = (ledger, request) => {
        publisher = ledger;
        return promote(ledger, request);
      };
    }
    if (action === 'export-cut') {
      const exportRef = repo.exportRef.bind(repo);
      repo.exportRef = async request => {
        const result = await exportRef(request);
        await hold({ ...result });
        return result;
      };
    }
    return repo;
  },
});

try {
  const until = stage4Wave ? 'oracle' : wave ? 'verified' : action.startsWith('lock-') ? 'skeleton' : 'unit:core';
  const result = action.startsWith('export-')
    ? await runtime.export('unit:core', {
        ref: 'refs/heads/coverage-delivery', ...(targetAlias ? { expectedOld: targetAlias } : {}),
      })
    : newRun
      ? await runtime.run({ until })
      : await runtime.resume({ until });
  fixture.script.assertComplete();
  send({ type: 'result', result, calls: fixture.script.agentCalls.map(call => call.role) });
} catch (error) {
  if (!['fence', 'resume-wip', 'lock-loser', 'export-conflict'].includes(action)) throw error;
  const causes: string[] = [];
  for (let cursor: unknown = error; cursor instanceof Error; cursor = cursor.cause) causes.push(`${cursor.name}: ${cursor.message}`);
  send({ type: 'error', causes, calls: fixture.script.agentCalls.map(call => call.role) });
}
