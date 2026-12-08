import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { ScenarioPromptCatalog } from '../../src/agents/prompt-catalog.js';
import type { AgentInvocation } from '../../src/agents/types.js';
import { AgentLauncher } from '../../src/core/agent-launcher.js';
import {
  linuxLandlockTcpArgs,
  makeTreeRemovable,
  nativeBubblewrapArgs,
  nativeMacSandboxProfile,
  protectNativeCommand,
  sanitizeClonedSeedTree,
  type NativeConfinement,
} from '../../src/core/native-confinement.js';
import { NativeGitRun } from '../../src/core/native-git-run.js';
import { buildRuntimePaths } from '../../src/core/runtime-paths.js';
import { createMockConfig, createSilentLogger } from '../helpers/mocks.js';

const execute = promisify(execFile);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

async function fixture() {
  const root = join(await realpath(process.cwd()), `.confinement-test-${randomUUID()}`);
  roots.push(root);
  const paths = buildRuntimePaths(root, 'confined');
  const sourceRoot = join(root, 'source'), operatorRoot = join(root, 'operator');
  await mkdir(sourceRoot, { recursive: true });
  const run = await NativeGitRun.open({
    targetRoot: operatorRoot, stateDir: paths.stateDir, projectName: 'confined',
    authorName: 'Test', authorEmail: 'fixture@example.invalid', autoInit: true,
  }, false);
  const policy: NativeConfinement = { operatorRoot, sourceRoot, stateDir: paths.stateDir, controlDir: run.controlDir, gitDir: run.gitDir };
  const workerRoot = join(paths.stateDir, 'workspaces', 'one');
  const worker = join(workerRoot, 'target'), artifacts = join(workerRoot, 'artifacts');
  const sibling = join(paths.stateDir, 'workspaces', 'two', 'target');
  const point = await run.verified();
  for (const dir of [run.controlDir, worker, sibling]) await run.attachWorktree(dir, point.tree, point.commit);
  await execute('git', ['-C', operatorRoot, 'read-tree', '--empty']);
  await mkdir(artifacts);
  await mkdir(paths.artifactsContextsDir, { recursive: true });
  const context = join(artifacts, 'context.json'), mainContext = join(paths.artifactsContextsDir, 'context.json');
  await writeFile(context, JSON.stringify({ outputPath: worker }));
  await writeFile(mainContext, JSON.stringify({ outputPath: paths.artifactsPlanningDir }));
  const cli = join(root, 'fake-cli.cjs');
  await mkdir(join(paths.stateDir, 'transaction-journal'));
  const held = [join(operatorRoot, 'operator'), join(sibling, 'sibling'), join(sourceRoot, 'source'),
    paths.checkpointFile, join(paths.stateDir, 'transaction-journal', 'transaction.json'), join(run.gitDir, 'sentinel')];
  for (const file of held) await writeFile(file, 'original');
  const config = (runtime: 'copilot' | 'claude-code') => createMockConfig({
    projectName: 'confined', source: { path: sourceRoot }, target: { outputPath: run.controlDir },
    agent: { runtime, cliCommand: cli, timeout: 15_000 },
  });
  const launcher = async (runtime: 'copilot' | 'claude-code') => {
    const backend = new AgentLauncher(config(runtime), root, createSilentLogger(root), await ScenarioPromptCatalog.load(), { nativeConfinement: policy });
    await backend.init();
    return backend;
  };
  const workerInvocation: AgentInvocation = {
    agent: 'code-migrator', phase: 4, workItemId: 'one', contextPath: context, outputPath: worker,
    extensions: { workingDirectory: worker, isolation: {
      enforced: true, workspaceRoot: workerRoot, workspaceTargetDir: worker, workspaceArtifactsDir: artifacts,
      canonicalTargetRoot: run.controlDir, readOnlySourceRoot: sourceRoot, disableSharedTargetKb: true,
      requiresShellExecution: true, enforcementMode: 'tool-restricted-no-shell',
    }, targetMcpConfig: { url: 'http://127.0.0.1:4032/mcp' } },
  };
  return { root, run, worker, sibling, held, paths, policy, context, mainContext, config, cli, launcher, workerInvocation };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fake(fx: Fixture, script: string): Promise<void> {
  await writeFile(fx.cli, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const succeeds = fn => { try { fn(); return true; } catch { return false; } };
const put = file => succeeds(() => fs.appendFileSync(file, 'changed'));
const output = {status:'completed',outputFiles:[],taskId:'one',parity:'pass'};
${script}
const text = '\\x60\\x60\\x60aamf-json\\n' + JSON.stringify(output) + '\\n\\x60\\x60\\x60';
console.log(process.argv.includes('--append-system-prompt') ? JSON.stringify({type:'result',result:text}) : text);
`, { mode: 0o700 });
}

// CI may have bwrap installed with user namespaces disabled. Prove broker refusal rather
// than skipping a missing permission or expecting an unconfined fake CLI to work.
const linuxNamespaces = process.platform === 'linux' && ['arm64', 'x64'].includes(process.arch) &&
  spawnSync('/usr/bin/bwrap', ['--unshare-all', '--unshare-user', '--disable-userns', '--ro-bind', '/', '/', '--', '/usr/bin/true']).status === 0;
const runProcesses = process.platform === 'darwin' || linuxNamespaces;
const runAgents = process.platform === 'darwin' || (linuxNamespaces && (() => {
  const [cmd, ...args] = linuxLandlockTcpArgs([443]);
  return spawnSync(cmd!, [...args, '/usr/bin/true']).status === 0;
})());
describe('Git-native process boundary', () => {
  it.runIf(runAgents).each(['copilot', 'claude-code'] as const)('runs the real %s host-spawn adapter and confines its shell children', async runtime => {
    const fx = await fixture();
    const marker = join(fx.worker, '.git'), index = join(fx.policy.gitDir, 'index');
    const admin = (await readFile(marker, 'utf8')).trim().slice('gitdir: '.length);
    const protectedFiles = [...fx.held, marker, index, join(admin, 'HEAD'), join(fx.run.gitDir, fx.run.verifiedRef), join(fx.policy.controlDir, 'control.txt')];
    const snapshots = await Promise.all(protectedFiles.map(path => readFile(path).catch(() => undefined)));
    await symlink(fx.held[0]!, join(fx.worker, 'alias'));
    await fake(fx, `
const targets = ${JSON.stringify(protectedFiles)};
output.denied = targets.map(file => !put(file));
output.aliasDenied = !put('alias');
output.linkDenied = !succeeds(() => fs.linkSync(targets[0], 'linked-file'));
output.markerCaseDenied = !fs.existsSync('.GiT') || !put('.GiT');
output.markerRenameDenied = !succeeds(() => fs.renameSync('.git','.marker'));
output.markerUnlinkDenied = !succeeds(() => fs.unlinkSync('.git'));
output.wrapperDenied = !put(path.join(process.env.HOME, '..', '..', 'launch'));
output.shellDenied = cp.spawnSync('/bin/sh',['-c','printf changed >> "$1"','probe', targets[0]]).status !== 0;
output.child = cp.spawnSync('/bin/sh',['-c','printf child > child.txt']).status;
output.scratch = put(path.join(process.env.TMPDIR, 'scratch'));
output.args = {exec: !process.argv.includes('--deny-tool=shell'),bash:process.argv.includes('Read,Glob,Grep,Edit,Write,Bash'),
  noSharedMcp:!process.argv.some(arg => arg.includes('4032')),paths:process.argv.includes('--allow-all-paths')};
output.outputFiles = ['child.txt'];`);
    const launcher = await fx.launcher(runtime);
    const result = await launcher.launchAgent(fx.workerInvocation);
    expect(result.success, result.stderr || result.error).toBe(true);
    expect(result.extensions.structuredOutput).toMatchObject({
      denied: protectedFiles.map(() => true), aliasDenied: true, linkDenied: true, markerCaseDenied: true, markerRenameDenied: true,
      markerUnlinkDenied: true, wrapperDenied: true, shellDenied: true, child: 0, scratch: true,
      args: { exec: true, ...(runtime === 'claude-code' ? { bash: true } : {}), noSharedMcp: true, paths: false },
    });
    expect(await readFile(join(fx.worker, 'child.txt'), 'utf8')).toBe('child');
    expect(await Promise.all(protectedFiles.map(path => readFile(path).catch(() => undefined)))).toEqual(snapshots);
    expect((await readdir(fx.paths.stateDir)).filter(name => name.startsWith('native-process-'))).toEqual([]);
  });

  it.runIf(runAgents)('accepts evidence but grants neither checkout nor artifacts to a read-only worker, even with shell capability', async () => {
    const fx = await fixture();
    const report = join(fx.paths.logsCommandBuildDir, 'check.log');
    await mkdir(dirname(report), { recursive: true });
    await writeFile(report, 'evidence');
    const servers = [createServer(s => s.end()), createServer(s => s.end())];
    try {
      const ports = await Promise.all(servers.map(server => new Promise<number>((ok, fail) => {
        server.once('error', fail).listen(0, '127.0.0.1', () => {
          const addr = server.address();
          if (addr && typeof addr !== 'string') ok(addr.port); else fail(new Error('no local test port'));
        });
      })));
      await fake(fx, `output.target = put('readonly'); output.artifact = put(${JSON.stringify(fx.context)});
output.evidence = fs.readFileSync(${JSON.stringify(report)},'utf8'); output.editEvidence = put(${JSON.stringify(report)});
output.workingDirs = [${JSON.stringify(dirname(fx.context))},${JSON.stringify(fx.policy.sourceRoot)}].every(p => process.argv.includes(p));
const connects = port => cp.spawnSync(process.execPath,['-e',
  'const s=require("node:net").connect('+port+',"127.0.0.1",()=>process.exit(0));s.on("error",()=>process.exit(1));'],
  {timeout:2000}).status === 0;
output.sourceKb = connects(${ports[0]}); output.sharedTargetKb = connects(${ports[1]});
output.scratch = put(path.join(process.env.TMPDIR, 'temp')); output.denyWrite = process.argv.includes('--deny-tool=write');`);
      const result = await (await fx.launcher('copilot')).launchAgent({ ...fx.workerInvocation, agent: 'parity-verifier',
        extensions: { ...fx.workerInvocation.extensions, mcpConfig: { url: `http://127.0.0.1:${ports[0]}/mcp` },
          targetMcpConfig: { url: `http://127.0.0.1:${ports[1]}/mcp` } } });
      expect(result.success, result.stderr || result.error).toBe(true);
      expect(result.extensions.structuredOutput).toMatchObject({
        target: false, artifact: false, scratch: true, denyWrite: true, evidence: 'evidence', editEvidence: false,
        workingDirs: true, sourceKb: true, sharedTargetKb: false,
      });
    } finally { await Promise.all(servers.map(server => new Promise<void>(ok => server.close(() => ok())))); }
  });

  it.runIf(runAgents)('lets chunked knowledge workers write module evidence but not the synthesis index or target', async () => {
    const fx = await fixture();
    const kb = fx.paths.knowledgeBaseDir;
    await writeFile(fx.mainContext, JSON.stringify({ outputPath: kb, payload: { chunkScope: { chunkId: 'kb-chunk-3' } } }));
    await fake(fx, `output.module = put(${JSON.stringify(join(kb, 'modules', 'module.md'))});
output.overview = put(${JSON.stringify(join(kb, 'index.md'))}); output.checkout = put('source.ts');
output.outputFiles = [${JSON.stringify(join(kb, 'modules', 'module.md'))}];`);
    const result = await (await fx.launcher('copilot')).launchAgent({
      agent: 'knowledge-builder', phase: 2, workItemId: 'kb-chunk-3', contextPath: fx.mainContext, outputPath: kb,
    });
    expect(result.success, result.stderr || result.error).toBe(true);
    expect(result.extensions.structuredOutput).toMatchObject({ module: true, overview: false, checkout: false });
  });

  it.runIf(runAgents)('grants only declared planning files to a non-worker; rejects a state, operator, or source output', async () => {
    const fx = await fixture();
    await fake(fx, `output.planned = put(${JSON.stringify(fx.paths.strategyFile)});
output.control = put('control.txt'); output.graph = put(${JSON.stringify(join(fx.paths.artifactsPlanningDir, 'tasks-merged.json'))});
output.project = put(${JSON.stringify(join(fx.root, 'outside'))});
output.outputFiles = [${JSON.stringify(fx.paths.strategyFile)}];`);
    const launcher = await fx.launcher('claude-code');
    const invocation: AgentInvocation = { agent: 'migration-planner', phase: 3, workItemId: 'one', contextPath: fx.mainContext, outputPath: fx.paths.artifactsPlanningDir };
    const result = await launcher.launchAgent(invocation);
    expect(result.success, result.stderr || result.error).toBe(true);
    expect(result.extensions.structuredOutput).toMatchObject({ planned: true, control: false, graph: false, project: false });
    for (const path of [fx.root, fx.paths.stateDir, fx.paths.checkpointFile, fx.policy.operatorRoot, fx.policy.sourceRoot, fx.sibling]) {
      await expect(launcher.launchAgent({ ...invocation, outputPath: path })).rejects.toThrow();
    }
  });

  it.runIf(runAgents)('allows migration-planner reproject remediation to overwrite existing compilation-units.json and strategy.md while staying confined', async () => {
    const fx = await fixture();
    await mkdir(fx.paths.artifactsPlanningDir, { recursive: true });
    const unitsFile = join(fx.paths.artifactsPlanningDir, 'compilation-units.json');
    await writeFile(unitsFile, '[{"id":"cyclic"}]');
    await writeFile(fx.paths.strategyFile, '# Old Strategy\n');
    await fake(fx, `const repaired = JSON.stringify([{id:'core',name:'Core',targetPath:'crates/core',sourceFiles:['src/a.c'],dependsOn:[]}]);
output.repairedUnits = succeeds(() => fs.writeFileSync(${JSON.stringify(unitsFile)}, repaired));
output.updatedStrategy = succeeds(() => fs.writeFileSync(${JSON.stringify(fx.paths.strategyFile)}, '# Repaired Strategy\\n'));
output.controlDenied = !put('control.txt');
output.graphDenied = !put(${JSON.stringify(join(fx.paths.artifactsPlanningDir, 'tasks-merged.json'))});
output.outputFiles = [${JSON.stringify(unitsFile)}, ${JSON.stringify(fx.paths.strategyFile)}];`);
    const launcher = await fx.launcher('claude-code');
    const result = await launcher.launchAgent({
      agent: 'migration-planner',
      phase: 3,
      workItemId: 'reproject-repair-1',
      contextPath: fx.mainContext,
      outputPath: fx.paths.artifactsPlanningDir,
    });
    expect(result.success, result.stderr || result.error).toBe(true);
    expect(result.extensions.structuredOutput).toMatchObject({
      repairedUnits: true,
      updatedStrategy: true,
      controlDenied: true,
      graphDenied: true,
    });
    expect(await readFile(fx.paths.strategyFile, 'utf8')).toBe('# Repaired Strategy\n');
    expect(JSON.parse(await readFile(unitsFile, 'utf8'))).toHaveLength(1);
  });

  it.runIf(runProcesses)('narrows oracle and witness output grants while preserving a read-only external cwd', async () => {
    const fx = await fixture();
    const oracle = join(fx.paths.artifactsDir, 'oracle');
    const checks = join(fx.paths.stateDir, 'stub-contract-verifiers');
    const check = join(checks, 'check-unique'), witness = join(check, 'verifier.mjs');
    for (const dir of [oracle, check]) await mkdir(dir, { recursive: true });
    await writeFile(witness, 'pinned');
    await writeFile(join(fx.root, 'compare.txt'), 'project');
    await symlink(fx.policy.sourceRoot, join(checks, 'check-alias'));
    for (const rejected of [fx.root, fx.paths.stateDir, fx.paths.artifactsDir, checks, fx.policy.gitDir, fx.policy.operatorRoot, join(checks, 'check-alias')]) {
      await expect(protectNativeCommand(fx.policy, process.execPath, ['-v'], fx.worker, [rejected])).rejects.toThrow();
    }
    const code = `const fs=require('node:fs'); if(fs.readFileSync('compare.txt','utf8')!=='project')process.exit(3);
for(const p of ${JSON.stringify([join(oracle, 'vector'), join(check, 'scratch')])}) fs.writeFileSync(p,'result');
for(const p of ${JSON.stringify(['compare.txt', witness, fx.paths.checkpointFile, join(checks, 'sibling')])}){
try{fs.openSync(p,'a');process.exit(2)}catch{} }`;
    const cmd = await protectNativeCommand(fx.policy, process.execPath, ['-e', code], fx.worker, [oracle, check]);
    try { await execute(cmd.command, cmd.args, { cwd: fx.root, env: cmd.env }); } finally { await cmd.cleanup(); }
    expect(await readFile(witness, 'utf8')).toBe('pinned');
    expect(await readFile(join(oracle, 'vector'), 'utf8')).toBe('result');
  });

  it.runIf(runProcesses)('runs a trusted command only in its owned worktree with a clean environment and private tool scratch', async () => {
    const fx = await fixture();
    const allowed = join(fx.policy.controlDir, 'proof');
    const bin = join(fx.root, 'tools');
    await mkdir(bin);
    await writeFile(join(bin, 'project-compiler'), '#!/bin/sh\nprintf compiled', { mode: 0o700 });
    const code = `const fs=require('node:fs'); if(process.env.GH_TOKEN || process.env.SSH_AUTH_SOCK || process.env.AAMF_UNRELATED ||
  process.env.AAMF_SOURCE_PATH!==${JSON.stringify(fx.policy.sourceRoot)})process.exit(3);
fs.writeFileSync(${JSON.stringify(allowed)},require('node:child_process').execFileSync('project-compiler'));
fs.writeFileSync(process.env.CARGO_TARGET_DIR+'/cache','ok'); for(const p of ${JSON.stringify([...fx.held, join(fx.worker, 'other'), join(fx.policy.controlDir, '.git')])}) {
try{fs.openSync(p,'a');process.exit(2)}catch{} }`;
    const fromHome = relative(homedir(), bin);
    const wrapped = await protectNativeCommand({ ...fx.policy, extraPath: [fromHome.startsWith('..') ? bin : `~/${fromHome}`] },
      process.execPath, ['-e', code], fx.policy.controlDir);
    try {
      expect(wrapped.env).not.toHaveProperty('GH_TOKEN');
      expect(wrapped.env).not.toHaveProperty('SSH_AUTH_SOCK');
      await execute(wrapped.command, wrapped.args, { cwd: fx.policy.controlDir, env: {
        ...wrapped.env, GH_TOKEN: 'synthetic', SSH_AUTH_SOCK: 'synthetic', AAMF_UNRELATED: 'synthetic', AAMF_SOURCE_PATH: fx.policy.sourceRoot,
      } });
      expect(await readFile(allowed, 'utf8')).toBe('compiled');
      expect(await readFile(join(wrapped.env.CARGO_TARGET_DIR!, 'cache'), 'utf8')).toBe('ok');
    } finally { await wrapped.cleanup(); }
    expect(existsSync(wrapped.env.HOME!)).toBe(false);
  });

  it.runIf(runProcesses && existsSync(join(homedir(), '.cargo', 'bin', 'cargo')))('builds and tests a dependency-free Rust crate without a writable global cache', async () => {
    const fx = await fixture();
    await mkdir(join(fx.worker, 'src'));
    await writeFile(join(fx.worker, 'src', 'lib.rs'), '#[test] fn adds() { assert_eq!(1 + 1, 2); }');
    await writeFile(join(fx.worker, 'Cargo.toml'), '[package]\nname = "sandbox-probe"\nversion = "0.1.0"\nedition = "2021"\n');
    const cmd = await protectNativeCommand(fx.policy, join(homedir(), '.cargo', 'bin', 'cargo'), ['test', '--offline', '--quiet'], fx.worker);
    try {
      const { stdout } = await execute(cmd.command, cmd.args, { cwd: fx.worker, env: cmd.env, timeout: 30_000 });
      expect(stdout).toContain('1 passed');
      expect(existsSync(join(cmd.env.CARGO_TARGET_DIR!, 'debug'))).toBe(true);
      expect(existsSync(join(fx.worker, 'target'))).toBe(false);
    } finally { await cmd.cleanup(); }
  }, 35_000);

  it('refuses symlinked roots, hard-link aliases, and unowned registrations before executing any supplied command', async () => {
    const fx = await fixture();
    const catalog = await ScenarioPromptCatalog.load();
    expect(() => new AgentLauncher(fx.config('copilot'), fx.root, createSilentLogger(fx.root), catalog, {
      nativeConfinement: fx.policy, backend: { name: 'custom', init: async () => {}, invoke: async () => { throw new Error('not called'); } },
    })).toThrow(/backend override/);
    const alias = join(fx.root, 'pretend');
    await symlink(fx.worker, alias);
    for (const path of [alias, fx.policy.operatorRoot, fx.policy.stateDir, fx.policy.sourceRoot]) {
      await expect(protectNativeCommand(fx.policy, '/bin/echo', [], path)).rejects.toThrow();
    }
    await expect(protectNativeCommand({ ...fx.policy, sourceRoot: dirname(fx.policy.stateDir) }, '/bin/echo', [], fx.worker)).rejects.toThrow(/overlaps/);
    const foreign = join(fx.paths.stateDir, 'workspaces', 'foreign', 'target');
    await mkdir(dirname(foreign), { recursive: true });
    await execute('git', ['-C', fx.policy.operatorRoot, 'worktree', 'add', '--detach', '--no-checkout', foreign, (await fx.run.verified()).commit]);
    await expect(protectNativeCommand(fx.policy, '/bin/echo', [], foreign)).rejects.toThrow();
    if (runProcesses) {
      await link(fx.held[0]!, join(fx.worker, 'hardlink'));
      await expect(protectNativeCommand(fx.policy, '/bin/echo', [], fx.worker)).rejects.toThrow(/hard link/);
      expect((await readdir(fx.paths.stateDir)).filter(name => name.startsWith('native-process-'))).toEqual([]);
    } else {
      await expect(protectNativeCommand(fx.policy, '/bin/echo', [], fx.worker)).rejects.toThrow(/requires|unsupported|unavailable/);
    }
  });

  it.runIf(process.platform === 'darwin')('fails before returning a command if the host kernel denies sandbox activation', async () => {
    const fx = await fixture();
    const script = `import {protectNativeCommand} from './src/core/native-confinement.ts';
try { const command = await protectNativeCommand(${JSON.stringify(fx.policy)}, '/bin/echo', [], ${JSON.stringify(fx.worker)});
await command.cleanup(); throw new Error('unexpected approval'); } catch (e) { console.log(e.message); }`;
    const { stdout } = await execute('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny system-mac-syscall (mac-policy-name "Sandbox"))',
      process.execPath, '--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: process.cwd(), env: { PATH: process.env.PATH, TMPDIR: fx.root, TSX_DISABLE_CACHE: '1' },
    });
    expect(stdout).toMatch(/confinement unavailable/);
    expect((await readdir(fx.paths.stateDir)).filter(name => name.startsWith('native-process-'))).toEqual([]);
  });

  it.skipIf(runAgents)('refuses the real CLI before invocation if the needed kernel/host controls are unavailable', async () => {
    const fx = await fixture();
    await fake(fx, "fs.writeFileSync('unexpected','attempted');");
    await expect((await fx.launcher('copilot')).launchAgent(fx.workerInvocation)).rejects.toThrow(/requires|unsupported|unavailable/);
    expect(existsSync(join(fx.worker, 'unexpected'))).toBe(false);
  });

  it.runIf(runAgents)('cleans the protected CLI trampoline and scratch on cancellation', async () => {
    const fx = await fixture();
    await fake(fx, `const child=cp.spawn('/bin/sh',['-c','exec sleep 30'],{stdio:'ignore'});
fs.writeFileSync('ready',JSON.stringify({home:process.env.HOME,pid:child.pid})); setInterval(()=>{},1000);`);
    const controller = new AbortController();
    const result = (await fx.launcher('copilot')).launchAgent(fx.workerInvocation, controller.signal);
    const marker = join(fx.worker, 'ready');
    try {
      await expect.poll(() => existsSync(marker), { timeout: 3_000 }).toBe(true);
    } finally { controller.abort(); }
    expect((await result).success).toBe(false);
    const { home, pid } = JSON.parse(await readFile(marker, 'utf8')) as { home: string; pid: number };
    expect(existsSync(home)).toBe(false);
    await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }).toBe(false);
    expect((await readdir(fx.paths.stateDir)).filter(name => name.startsWith('native-process-'))).toEqual([]);
  });

  it('puts the Git marker back on a separate read-only mount after binding the selected Linux worktree', () => {
    const worker = '/state/workspaces/one/target', marker = resolve(worker, '.git');
    const args = nativeBubblewrapArgs({ read: ['/usr', '/source'], dirs: [worker, '/scratch'], files: [], readOnlyFiles: [marker] });
    expect(args).toContain('--unshare-all');
    expect(args).toContain('--unshare-user');
    expect(args).toContain('--disable-userns');
    expect(args).not.toContain('--share-net');
    expect(args.slice(args.indexOf('--bind'))).toEqual(['--bind', worker, worker, '--bind', '/scratch', '/scratch',
      '--ro-bind', marker, marker, '--remount-ro', '/', '--']);
    const online = nativeBubblewrapArgs({ read: [], dirs: [], files: [], readOnlyFiles: [] }, [4091]);
    expect(online).toContain('--share-net');
    const landlockIdx = online.indexOf('/usr/bin/python3');
    expect(landlockIdx).toBeGreaterThan(-1);
    expect(online.slice(landlockIdx, landlockIdx + 4)).toEqual(['/usr/bin/python3', '-I', '-B', '-c']);
    expect(online[landlockIdx + 4]).toContain('(53,443,4091,)');
    expect(online[landlockIdx + 4]).toContain('444');
    expect(online[landlockIdx + 4]).toContain('445');
    expect(online[landlockIdx + 4]).toContain('446');
  });

  it('grants macOS SecurityServer trust-root lookup only to online agents, never offline commands', () => {
    const worker = '/state/workspaces/one/target', marker = resolve(worker, '.git');
    const offline = nativeMacSandboxProfile({ read: ['/usr', '/System'], dirs: [worker, '/scratch'], files: [], readOnlyFiles: [marker] });
    expect(offline).toContain('(deny default)');
    expect(offline).toContain(`(deny file-write* (literal ${JSON.stringify(worker)}) (literal "/scratch") (subpath ${JSON.stringify(marker)}))`);
    expect(offline).not.toContain('network-outbound');
    expect(offline).not.toContain('mach-lookup');
    expect(offline).not.toContain('com.apple.SecurityServer');

    const online = nativeMacSandboxProfile({ read: ['/usr', '/System'], dirs: [worker, '/scratch'], files: [], readOnlyFiles: [marker] }, [4091]);
    expect(online).toContain('(allow network-outbound (remote tcp "*:443") (remote tcp "localhost:4091") (literal "/private/var/run/mDNSResponder"))');
    expect(online).toContain('(allow mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.trustd.agent") (global-name "com.apple.SecurityServer"))');
    expect(online).not.toContain('/Library/Keychains');
  });

  it.runIf(process.platform === 'darwin')('loads macOS system TLS trust roots in online agents while isolating host Keychains and offline commands', async () => {
    const fx = await fixture();
    const realHome = homedir();
    const loginKeychain = join(realHome, 'Library', 'Keychains', 'login.keychain-db');
    const systemRoots = '/System/Library/Keychains/SystemRootCertificates.keychain';
    await fake(fx, `
const sec = (...args) => cp.spawnSync('/usr/bin/security', args, { encoding: 'utf8', timeout: 5000 });
const roots = sec('find-certificate', '-a', ${JSON.stringify(systemRoots)});
output.rootCertCount = (roots.stdout.match(/keychain: /g) || []).length;
output.defaultKeychainStatus = sec('default-keychain').status;
output.listKeychainsHasHome = sec('list-keychains').stdout.includes(${JSON.stringify(realHome)});
output.dumpKeychainEmpty = sec('dump-keychain').stdout.trim() === '';
output.dumpExplicitLoginEmpty = sec('dump-keychain', ${JSON.stringify(loginKeychain)}).stdout.trim() === '';
output.findGhPasswordStatus = sec('find-generic-password', '-s', 'gh:github.com', ${JSON.stringify(loginKeychain)}).status;
output.readLoginKeychainDenied = !succeeds(() => fs.readFileSync(${JSON.stringify(loginKeychain)}));
fs.writeFileSync('probe.txt', 'ok');
output.outputFiles = ['probe.txt'];
`);
    const result = await (await fx.launcher('copilot')).launchAgent(fx.workerInvocation);
    expect(result.success, result.stderr || result.error).toBe(true);
    const structured = result.extensions.structuredOutput as Record<string, unknown>;
    expect(structured.rootCertCount).toBeGreaterThan(0);
    expect(structured.defaultKeychainStatus).not.toBe(0);
    expect(structured.findGhPasswordStatus).not.toBe(0);
    expect(structured).toMatchObject({
      listKeychainsHasHome: false,
      dumpKeychainEmpty: true,
      dumpExplicitLoginEmpty: true,
      readLoginKeychainDenied: true,
    });

    // Offline target commands must NOT receive com.apple.SecurityServer access.
    const offline = await protectNativeCommand(fx.policy, '/usr/bin/security', ['find-certificate', '-a', systemRoots], fx.worker);
    try {
      const { stdout } = await execute(offline.command, offline.args, { cwd: fx.worker, env: offline.env, timeout: 10_000 });
      expect((stdout.match(/keychain: /g) || []).length).toBe(0);
    } finally { await offline.cleanup(); }
  });

  it.runIf(process.platform === 'darwin')('allows macOS xcrun SDK lookup in offline confined commands while keeping the Xcode license plist read-only', async () => {
    const fx = await fixture();
    const xcodePlist = '/Library/Preferences/com.apple.dt.Xcode.plist';
    const cmd = await protectNativeCommand(fx.policy, '/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-path'], fx.worker);
    try {
      const { stdout } = await execute(cmd.command, cmd.args, { cwd: fx.worker, env: cmd.env, timeout: 15_000 });
      const sdkPath = stdout.trim();
      expect(sdkPath.length).toBeGreaterThan(0);
      expect((await stat(sdkPath)).isDirectory()).toBe(true);
    } finally { await cmd.cleanup(); }

    if (existsSync(xcodePlist)) {
      const probe = await protectNativeCommand(
        fx.policy,
        process.execPath,
        ['-e', `const fs=require('node:fs'); try { fs.openSync(${JSON.stringify(xcodePlist)}, 'a'); process.exit(2); } catch (e) { if (e.code !== 'EPERM') process.exit(3); }`],
        fx.worker,
      );
      try {
        await execute(probe.command, probe.args, { cwd: fx.worker, env: probe.env, timeout: 10_000 });
      } finally { await probe.cleanup(); }
    }
  }, 30_000);

  it.runIf(runProcesses)('runs the SQLite oracle policyCommand via AAMF_SOURCE_PATH from a native worktree', async () => {
    const fx = await fixture();
    const fixtureDir = resolve(import.meta.dirname, '..', 'fixtures', 'sqlite-rust-project');
    const sqliteConfig = JSON.parse(await readFile(join(fixtureDir, 'migration.config.json'), 'utf8')) as {
      oracle?: { policyCommand?: string };
    };
    const policyCommand = sqliteConfig.oracle?.policyCommand;
    expect(policyCommand).toBeDefined();

    const sourceDir = join(fx.root, 'sqlite-src', 'sqlite');
    await mkdir(sourceDir, { recursive: true });
    await copyFile(join(fixtureDir, 'verify-sqlite-rust.mjs'), join(fx.root, 'verify-sqlite-rust.mjs'));

    await mkdir(join(fx.policy.controlDir, 'crates', 'sqlite-core', 'src'), { recursive: true });
    await mkdir(join(fx.policy.controlDir, 'crates', 'sqlite-capi', 'src'), { recursive: true });
    await writeFile(
      join(fx.policy.controlDir, 'Cargo.toml'),
      '[workspace]\nmembers = ["crates/sqlite-core", "crates/sqlite-capi"]\n',
    );
    await writeFile(
      join(fx.policy.controlDir, 'crates', 'sqlite-core', 'Cargo.toml'),
      '[package]\nname = "sqlite-core"\nversion = "0.1.0"\nedition = "2021"\n',
    );
    await writeFile(
      join(fx.policy.controlDir, 'crates', 'sqlite-core', 'src', 'lib.rs'),
      'pub fn version() -> u32 { 3 }\n',
    );
    await writeFile(
      join(fx.policy.controlDir, 'crates', 'sqlite-capi', 'Cargo.toml'),
      '[package]\nname = "sqlite-capi"\nversion = "0.1.0"\nedition = "2021"\n\n[lib]\nname = "sqlite3_capi"\ncrate-type = ["cdylib", "staticlib", "rlib"]\n',
    );
    await writeFile(
      join(fx.policy.controlDir, 'crates', 'sqlite-capi', 'src', 'lib.rs'),
      '#[no_mangle]\npub extern "C" fn sqlite3_libversion_number() -> i32 { 3049000 }\n',
    );

    const policy: NativeConfinement = { ...fx.policy, sourceRoot: sourceDir, extraPath: [dirname(process.execPath)] };
    const cmd = await protectNativeCommand(policy, 'sh', ['-c', policyCommand!], policy.controlDir);
    try {
      const { stdout } = await execute(cmd.command, cmd.args, {
        cwd: policy.controlDir,
        env: { ...cmd.env, AAMF_SOURCE_PATH: sourceDir, AAMF_TARGET_PATH: policy.controlDir },
        timeout: 15_000,
      });
      expect(stdout).toContain('Policy check PASSED');
    } finally { await cmd.cleanup(); }
  });

  it.runIf(runProcesses && process.platform === 'darwin')('promotes verified controlDir CARGO_TARGET_DIR into an isolated CoW seed without letting workers mutate the seed', async () => {
    const fx = await fixture();
    // 1. Control-dir command populates CARGO_TARGET_DIR and promotes it into stateDir/cargo-target-seed.
    const seedCmd = await protectNativeCommand(
      fx.policy,
      process.execPath,
      ['-e', 'const fs=require("node:fs"); fs.mkdirSync(process.env.CARGO_TARGET_DIR+"/debug",{recursive:true}); fs.writeFileSync(process.env.CARGO_TARGET_DIR+"/debug/artifact","v1");'],
      fx.policy.controlDir,
    );
    try {
      await execute(seedCmd.command, seedCmd.args, { cwd: fx.policy.controlDir, env: seedCmd.env });
      expect(seedCmd.promoteCargoSeed).toBeDefined();
      await seedCmd.promoteCargoSeed!();
    } finally {
      await seedCmd.cleanup();
    }

    // 2. Isolated worker receives a CoW copy of the seed and mutates its own scratch copy.
    const workerCmd = await protectNativeCommand(
      fx.policy,
      process.execPath,
      ['-e', 'const fs=require("node:fs"); const p=process.env.CARGO_TARGET_DIR+"/debug/artifact"; if(fs.readFileSync(p,"utf8")!=="v1") process.exit(2); fs.writeFileSync(p,"mutated-by-worker");'],
      fx.worker,
    );
    try {
      expect(workerCmd.promoteCargoSeed).toBeUndefined();
      await execute(workerCmd.command, workerCmd.args, { cwd: fx.worker, env: workerCmd.env });
      expect(await readFile(join(workerCmd.env.CARGO_TARGET_DIR!, 'debug', 'artifact'), 'utf8')).toBe('mutated-by-worker');
    } finally {
      await workerCmd.cleanup();
    }

    // 3. Shared seed remains untouched ("v1").
    expect(await readFile(join(fx.paths.stateDir, 'cargo-target-seed', 'debug', 'artifact'), 'utf8')).toBe('v1');

    // 4. Confined controlDir process cannot unlink/replace CARGO_TARGET_DIR with a symlink.
    const attackCmd = await protectNativeCommand(
      fx.policy,
      process.execPath,
      ['-e', 'const fs=require("node:fs"); try { fs.rmSync(process.env.CARGO_TARGET_DIR,{recursive:true,force:true}); fs.symlinkSync("/tmp", process.env.CARGO_TARGET_DIR); process.exit(2); } catch { process.exit(0); }'],
      fx.policy.controlDir,
    );
    try {
      await execute(attackCmd.command, attackCmd.args, { cwd: fx.policy.controlDir, env: attackCmd.env });
    } finally {
      await attackCmd.cleanup();
    }
    expect(await readFile(join(fx.paths.stateDir, 'cargo-target-seed', 'debug', 'artifact'), 'utf8')).toBe('v1');

    // 5. Read-only (0500) subdirectories inside CARGO_TARGET_DIR are normalized during promotion so subsequent cleanup never hits EACCES.
    const roCmd = await protectNativeCommand(
      fx.policy,
      process.execPath,
      ['-e', 'const fs=require("node:fs"); const d=process.env.CARGO_TARGET_DIR+"/ro_sub"; fs.mkdirSync(d,{recursive:true}); fs.writeFileSync(d+"/file","ok"); fs.chmodSync(d,0o500);'],
      fx.policy.controlDir,
    );
    try {
      await execute(roCmd.command, roCmd.args, { cwd: fx.policy.controlDir, env: roCmd.env });
      await roCmd.promoteCargoSeed!();
    } finally {
      await roCmd.cleanup();
    }
    const followUp = await protectNativeCommand(
      fx.policy,
      process.execPath,
      ['-e', 'const fs=require("node:fs"); if(fs.readFileSync(process.env.CARGO_TARGET_DIR+"/ro_sub/file","utf8")!=="ok") process.exit(2);'],
      fx.worker,
    );
    try {
      await execute(followUp.command, followUp.args, { cwd: fx.worker, env: followUp.env });
    } finally {
      await followUp.cleanup();
    }
  });

  it('sanitizeClonedSeedTree normalizes read-only dirs and rejects symlinks and hard links across all platforms', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-seed-sanitize-'));
    try {
      const clean = join(root, 'clean');
      await mkdir(join(clean, 'ro_sub'), { recursive: true });
      await writeFile(join(clean, 'ro_sub', 'bin'), '#!/bin/sh\n', { mode: 0o555 });
      await writeFile(join(clean, 'ro_sub', 'data'), 'payload', { mode: 0o444 });
      await chmod(join(clean, 'ro_sub'), 0o500);

      expect(await sanitizeClonedSeedTree(clean)).toBe(true);
      expect((await stat(join(clean, 'ro_sub'))).mode & 0o777).toBe(0o700);
      expect((await stat(join(clean, 'ro_sub', 'bin'))).mode & 0o777).toBe(0o700);
      expect((await stat(join(clean, 'ro_sub', 'data'))).mode & 0o777).toBe(0o600);

      // Symlink inside tree must be rejected
      const withSym = join(root, 'with-sym');
      await mkdir(withSym);
      await symlink('/tmp', join(withSym, 'escape'));
      expect(await sanitizeClonedSeedTree(withSym)).toBe(false);

      // Hard-linked file (nlink > 1) must be rejected
      const withHard = join(root, 'with-hard');
      await mkdir(withHard);
      await writeFile(join(withHard, 'a'), 'x');
      await link(join(withHard, 'a'), join(withHard, 'b'));
      expect(await sanitizeClonedSeedTree(withHard)).toBe(false);

      // makeTreeRemovable makes read-only nested directories removable
      const roTree = join(root, 'ro-tree');
      await mkdir(join(roTree, 'nested'), { recursive: true });
      await writeFile(join(roTree, 'nested', 'f'), 'x');
      await chmod(join(roTree, 'nested'), 0o500);
      await makeTreeRemovable(roTree);
      await rm(roTree, { recursive: true, force: true });
      expect(existsSync(roTree)).toBe(false);
    } finally {
      await makeTreeRemovable(root);
      await rm(root, { recursive: true, force: true });
    }
  });
});
