import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SetupError } from './client.ts';

export const DEFAULT_HDFS_IMAGE = 'apache/hadoop:3.3.6';
export const ARM64_HDFS_IMAGE = 'raa-celeborn-hdfs:3.3.6-arm64';
const ORACLE_DIR = dirname(fileURLToPath(import.meta.url));

export interface ContainerRuntimeSpec {
  readonly id: string;
  readonly command: string;
  readonly prefixArgs: readonly string[];
  readonly probeArgs: readonly string[];
}

export interface SpawnRunnerResult {
  readonly error?: Error | undefined;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type SpawnRunner = (
  command: string,
  args: readonly string[],
  options: { encoding: 'utf8'; timeout: number },
) => SpawnRunnerResult;

export interface HdfsPorts {
  nnPort: number;
  nnHttpPort: number;
  dnPort: number;
  dnIpcPort: number;
  dnHttpPort: number;
}

export interface HdfsContainerSpecOptions extends HdfsPorts {
  runtime: ContainerRuntimeSpec;
  image?: string;
  containerName: string;
}

export interface HdfsContainerSpec {
  command: string;
  runArgs: string[];
  containerName: string;
  image: string;
  hdfsUri: string;
  webHdfsUri: string;
  ports: HdfsPorts;
}

export interface HdfsBackend {
  mode: 'external' | 'container';
  runtime?: string;
  containerName?: string;
  image?: string;
  hdfsUri: string;
  webHdfsUri?: string;
  baseDir: string;
  basePath: string;
  readFile(pathOrUri: string): Promise<Buffer>;
  pathExists(pathOrUri: string): Promise<boolean>;
  listPaths(pathOrUri: string): Promise<string[]>;
  close(): Promise<void>;
}

export interface StartHdfsBackendOptions {
  preferredRuntime?: string;
  image?: string;
  hdfsUri?: string;
  webHdfsUri?: string;
  timeoutMs?: number;
}

interface ColimaProfile {
  name?: string;
  status?: string;
  runtime?: string;
}

interface RunRuntimeOptions {
  timeout?: number;
  maxBuffer?: number;
}

const RUNTIME_CANDIDATES: readonly ContainerRuntimeSpec[] = [
  { id: 'docker', command: 'docker', prefixArgs: [], probeArgs: ['info'] },
  { id: 'podman', command: 'podman', prefixArgs: [], probeArgs: ['info'] },
  { id: 'nerdctl', command: 'nerdctl', prefixArgs: [], probeArgs: ['info'] },
  { id: 'colima', command: 'colima', prefixArgs: ['nerdctl', '--'], probeArgs: ['info'] },
];

export function runtimeSpecForId(id: string): ContainerRuntimeSpec {
  const spec = RUNTIME_CANDIDATES.find(candidate => candidate.id === id);
  if (!spec) {
    throw new SetupError(
      `Unsupported container runtime: ${id}. Expected one of: ${RUNTIME_CANDIDATES.map(c => c.id).join(', ')}`,
    );
  }
  return spec;
}

function parseColimaProfile(line: string): ColimaProfile | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return {
      name: 'name' in parsed && typeof parsed.name === 'string' ? parsed.name : undefined,
      status: 'status' in parsed && typeof parsed.status === 'string' ? parsed.status : undefined,
      runtime: 'runtime' in parsed && typeof parsed.runtime === 'string' ? parsed.runtime : undefined,
    };
  } catch {
    return null;
  }
}

export function discoverColimaRuntime(runner: SpawnRunner = spawnSync): ContainerRuntimeSpec {
  const explicitProfile = process.env.COLIMA_PROFILE;
  if (explicitProfile) {
    return {
      id: 'colima',
      command: 'colima',
      prefixArgs: ['--profile', explicitProfile, 'nerdctl', '--'],
      probeArgs: ['info'],
    };
  }
  const listed = runner('colima', ['list', '--json'], { encoding: 'utf8', timeout: 10000 });
  if (!listed.error && listed.status === 0 && listed.stdout) {
    const profiles = listed.stdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .map(parseColimaProfile)
      .filter((profile): profile is ColimaProfile => profile !== null);
    const runningContainerd = profiles.find(p => p.status === 'Running' && p.runtime === 'containerd');
    if (runningContainerd?.name) {
      return {
        id: 'colima',
        command: 'colima',
        prefixArgs: ['--profile', runningContainerd.name, 'nerdctl', '--'],
        probeArgs: ['info'],
      };
    }
    const runningDocker = profiles.find(p => p.status === 'Running' && p.runtime === 'docker');
    if (runningDocker?.name) {
      return {
        id: 'colima',
        command: 'colima',
        prefixArgs: ['--profile', runningDocker.name, 'ssh', '--', 'docker'],
        probeArgs: ['info'],
      };
    }
  }
  return runtimeSpecForId('colima');
}

export function detectContainerRuntime(
  preferred: string | undefined,
  runner: SpawnRunner = spawnSync,
): ContainerRuntimeSpec {
  const rawCandidates = preferred ? [runtimeSpecForId(preferred)] : RUNTIME_CANDIDATES;
  const candidates = rawCandidates.map(candidate =>
    candidate.id === 'colima' ? discoverColimaRuntime(runner) : candidate,
  );
  const diagnostics: string[] = [];
  for (const candidate of candidates) {
    const res = runner(candidate.command, [...candidate.prefixArgs, ...candidate.probeArgs], {
      encoding: 'utf8',
      timeout: 15000,
    });
    if (!res.error && res.status === 0) {
      return candidate;
    }
    const detail = res.error ? res.error.message : (res.stderr || res.stdout || `exit ${res.status}`).trim();
    diagnostics.push(`${candidate.id}: ${detail}`);
  }
  const hint = [
    'No working OCI container runtime found for HDFS qualification.',
    'Start a runtime without Docker Desktop (e.g. `colima start --runtime containerd` or `podman machine start`),',
    'or pass `--hdfs-uri hdfs://127.0.0.1:<port>` to target an existing HDFS NameNode.',
    `Checked: ${diagnostics.join(' | ')}`,
  ].join('\n');
  throw new SetupError(hint);
}

export function buildHdfsBootstrapScript({ nnPort, nnHttpPort, dnPort, dnIpcPort, dnHttpPort }: HdfsPorts): string {
  return [
    'set -eu',
    'mkdir -p /tmp/hdfs-conf /tmp/hdfs-data/nn /tmp/hdfs-data/dn',
    'cp /opt/hadoop/etc/hadoop/log4j.properties /tmp/hdfs-conf/ 2>/dev/null || true',
    "cat <<'EOF' > /tmp/hdfs-conf/core-site.xml",
    '<configuration>',
    `  <property><name>fs.defaultFS</name><value>hdfs://127.0.0.1:${nnPort}</value></property>`,
    '  <property><name>hadoop.tmp.dir</name><value>/tmp/hdfs-data</value></property>',
    '</configuration>',
    'EOF',
    "cat <<'EOF' > /tmp/hdfs-conf/hdfs-site.xml",
    '<configuration>',
    '  <property><name>dfs.replication</name><value>1</value></property>',
    '  <property><name>dfs.permissions.enabled</name><value>false</value></property>',
    '  <property><name>dfs.webhdfs.enabled</name><value>true</value></property>',
    '  <property><name>dfs.namenode.name.dir</name><value>file:///tmp/hdfs-data/nn</value></property>',
    '  <property><name>dfs.datanode.data.dir</name><value>file:///tmp/hdfs-data/dn</value></property>',
    `  <property><name>dfs.namenode.rpc-address</name><value>127.0.0.1:${nnPort}</value></property>`,
    '  <property><name>dfs.namenode.rpc-bind-host</name><value>0.0.0.0</value></property>',
    `  <property><name>dfs.namenode.http-address</name><value>0.0.0.0:${nnHttpPort}</value></property>`,
    `  <property><name>dfs.datanode.address</name><value>0.0.0.0:${dnPort}</value></property>`,
    `  <property><name>dfs.datanode.ipc.address</name><value>0.0.0.0:${dnIpcPort}</value></property>`,
    `  <property><name>dfs.datanode.http.address</name><value>0.0.0.0:${dnHttpPort}</value></property>`,
    '  <property><name>dfs.datanode.hostname</name><value>127.0.0.1</value></property>',
    '  <property><name>dfs.client.use.datanode.hostname</name><value>true</value></property>',
    '  <property><name>dfs.datanode.use.datanode.hostname</name><value>true</value></property>',
    '  <property><name>dfs.namenode.safemode.threshold-pct</name><value>0</value></property>',
    '  <property><name>dfs.namenode.safemode.min.datanodes</name><value>1</value></property>',
    '  <property><name>dfs.namenode.safemode.extension</name><value>0</value></property>',
    '  <property><name>dfs.namenode.heartbeat.recheck-interval</name><value>1000</value></property>',
    '</configuration>',
    'EOF',
    'export HADOOP_CONF_DIR=/tmp/hdfs-conf',
    'export HADOOP_HEAPSIZE_MAX=256m',
    'export HDFS_NAMENODE_OPTS="-XX:+UseSerialGC -Xms64m -Xmx256m"',
    'export HDFS_DATANODE_OPTS="-XX:+UseSerialGC -Xms64m -Xmx256m"',
    'export HADOOP_CLIENT_OPTS="-XX:+UseSerialGC -Xms32m -Xmx128m"',
    'hdfs --config /tmp/hdfs-conf namenode -format -force -nonInteractive',
    'hdfs --config /tmp/hdfs-conf namenode &',
    'NN_PID=$!',
    'hdfs --config /tmp/hdfs-conf datanode &',
    'DN_PID=$!',
    'wait "$NN_PID" "$DN_PID"',
  ].join('\n');
}

export function buildHdfsContainerSpec({
  runtime,
  image = DEFAULT_HDFS_IMAGE,
  containerName,
  nnPort,
  nnHttpPort,
  dnPort,
  dnIpcPort,
  dnHttpPort,
}: HdfsContainerSpecOptions): HdfsContainerSpec {
  const ports = [nnPort, nnHttpPort, dnPort, dnIpcPort, dnHttpPort];
  const publishArgs: string[] = [];
  for (const port of ports) {
    publishArgs.push('-p', `127.0.0.1:${port}:${port}`);
  }
  const script = buildHdfsBootstrapScript({ nnPort, nnHttpPort, dnPort, dnIpcPort, dnHttpPort });
  const runArgs = [
    ...runtime.prefixArgs,
    'run',
    '-d',
    '--name',
    containerName,
    '--entrypoint',
    '/bin/sh',
    ...publishArgs,
    '-e',
    'HADOOP_CONF_DIR=/tmp/hdfs-conf',
    '-e',
    'HADOOP_USER_NAME=celeborn',
    '-e',
    'HADOOP_HEAPSIZE_MAX=256m',
    '-e',
    'HADOOP_CLIENT_OPTS=-Xms32m -Xmx128m',
    image,
    '-c',
    script,
  ];
  return {
    command: runtime.command,
    runArgs,
    containerName,
    image,
    hdfsUri: `hdfs://127.0.0.1:${nnPort}`,
    webHdfsUri: `http://127.0.0.1:${nnHttpPort}`,
    ports: { nnPort, nnHttpPort, dnPort, dnIpcPort, dnHttpPort },
  };
}

export function normalizeHdfsPath(pathOrUri: string | null | undefined): string {
  const text = String(pathOrUri ?? '').trim();
  if (text.startsWith('hdfs://')) {
    const url = new URL(text);
    return url.pathname || '/';
  }
  return text.startsWith('/') ? text : `/${text}`;
}

async function allocateFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    srv.once('error', rejectListen);
    srv.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = srv.address();
  if (!addr || typeof addr === 'string') {
    await new Promise<void>(resolveClose => {
      srv.close(() => resolveClose());
    });
    throw new Error('Failed to allocate loopback port');
  }
  const port = addr.port;
  await new Promise<void>(resolveClose => {
    srv.close(() => resolveClose());
  });
  return port;
}

function runRuntime(runtime: ContainerRuntimeSpec, args: readonly string[], options: RunRuntimeOptions = {}) {
  return spawnSync(runtime.command, [...runtime.prefixArgs, ...args], {
    timeout: options.timeout ?? 60000,
    encoding: 'utf8',
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
  });
}

function runRuntimeBuffer(runtime: ContainerRuntimeSpec, args: readonly string[], options: RunRuntimeOptions = {}) {
  return spawnSync(runtime.command, [...runtime.prefixArgs, ...args], {
    timeout: options.timeout ?? 60000,
    encoding: 'buffer',
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
  });
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function createWebHdfsBackend({
  hdfsUri,
  webHdfsUri,
}: {
  hdfsUri: string;
  webHdfsUri: string;
}): Promise<HdfsBackend> {
  const normalizedBase = hdfsUri.replace(/\/+$/, '');
  const basePath = `/celeborn-oracle-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const baseDir = `${normalizedBase}${basePath}`;
  const webBase = webHdfsUri.replace(/\/+$/, '');

  const mkRes = await fetch(
    `${webBase}/webhdfs/v1${basePath}?op=MKDIRS&user.name=celeborn&permission=777`,
    { method: 'PUT' },
  );
  if (!mkRes.ok) {
    throw new SetupError(`Failed to create base directory via WebHDFS (${mkRes.status}): ${await mkRes.text()}`);
  }

  return {
    mode: 'external',
    hdfsUri: normalizedBase,
    baseDir,
    basePath,
    async readFile(pathOrUri: string): Promise<Buffer> {
      const p = normalizeHdfsPath(pathOrUri);
      const res = await fetch(`${webBase}/webhdfs/v1${p}?op=OPEN&user.name=celeborn`, { redirect: 'follow' });
      if (!res.ok) throw new Error(`WebHDFS OPEN failed for ${p}: HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },
    async pathExists(pathOrUri: string): Promise<boolean> {
      const p = normalizeHdfsPath(pathOrUri);
      const res = await fetch(`${webBase}/webhdfs/v1${p}?op=GETFILESTATUS&user.name=celeborn`);
      return res.ok;
    },
    async listPaths(pathOrUri: string): Promise<string[]> {
      const p = normalizeHdfsPath(pathOrUri);
      const res = await fetch(`${webBase}/webhdfs/v1${p}?op=LISTSTATUS&user.name=celeborn`);
      if (!res.ok) return [];
      const data: unknown = await res.json();
      if (
        typeof data !== 'object' ||
        data === null ||
        !('FileStatuses' in data) ||
        typeof data.FileStatuses !== 'object' ||
        data.FileStatuses === null ||
        !('FileStatus' in data.FileStatuses) ||
        !Array.isArray(data.FileStatuses.FileStatus)
      ) {
        return [];
      }
      const base = p.replace(/\/+$/, '');
      const paths: string[] = [];
      for (const item of data.FileStatuses.FileStatus) {
        if (typeof item === 'object' && item !== null && 'pathSuffix' in item && typeof item.pathSuffix === 'string') {
          paths.push(`${base}/${item.pathSuffix}`);
        }
      }
      return paths;
    },
    async close(): Promise<void> {
      try {
        await fetch(`${webBase}/webhdfs/v1${basePath}?op=DELETE&recursive=true&user.name=celeborn`, {
          method: 'DELETE',
        });
      } catch {
        void 0;
      }
    },
  };
}

export function ensureHdfsImage(
  runtime: ContainerRuntimeSpec,
  requestedImage: string | undefined,
  arch: string = process.arch,
  runner: SpawnRunner = spawnSync,
): string {
  if (requestedImage) return requestedImage;
  if (arch !== 'arm64') return DEFAULT_HDFS_IMAGE;
  const check = runner(runtime.command, [...runtime.prefixArgs, 'image', 'inspect', ARM64_HDFS_IMAGE], {
    encoding: 'utf8',
    timeout: 15000,
  });
  if (!check.error && check.status === 0) return ARM64_HDFS_IMAGE;
  const dockerfile = join(ORACLE_DIR, 'Dockerfile.hdfs');
  const build = runner(
    runtime.command,
    [...runtime.prefixArgs, 'build', '-f', dockerfile, '-t', ARM64_HDFS_IMAGE, ORACLE_DIR],
    { encoding: 'utf8', timeout: 600000 },
  );
  if (build.error || build.status !== 0) {
    const detail = build.error ? build.error.message : (build.stderr || build.stdout || `exit ${build.status}`).trim();
    throw new SetupError(`Failed to build native arm64 HDFS image (${ARM64_HDFS_IMAGE}): ${detail}`);
  }
  return ARM64_HDFS_IMAGE;
}

export async function startHdfsBackend({
  preferredRuntime,
  image = process.env.CELEBORN_HDFS_IMAGE,
  hdfsUri,
  webHdfsUri,
  timeoutMs = 90000,
}: StartHdfsBackendOptions = {}): Promise<HdfsBackend> {
  if (hdfsUri) {
    if (!webHdfsUri) {
      const parsed = new URL(hdfsUri);
      webHdfsUri = `http://${parsed.hostname}:9870`;
    }
    return createWebHdfsBackend({ hdfsUri, webHdfsUri });
  }

  const runtime = detectContainerRuntime(preferredRuntime);
  const resolvedImage = ensureHdfsImage(runtime, image);
  const nnPort = await allocateFreePort();
  const nnHttpPort = await allocateFreePort();
  const dnPort = await allocateFreePort();
  const dnIpcPort = await allocateFreePort();
  const dnHttpPort = await allocateFreePort();
  const containerName = `celeborn-hdfs-oracle-${process.pid}-${randomBytes(4).toString('hex')}`;

  const spec = buildHdfsContainerSpec({
    runtime,
    image: resolvedImage,
    containerName,
    nnPort,
    nnHttpPort,
    dnPort,
    dnIpcPort,
    dnHttpPort,
  });

  const started = spawnSync(spec.command, spec.runArgs, { encoding: 'utf8', timeout: 300000 });
  if (started.error || started.status !== 0) {
    const detail = started.error ? started.error.message : (started.stderr || started.stdout).trim();
    throw new SetupError(`Failed to start HDFS container (${runtime.id}, image=${resolvedImage}): ${detail}`);
  }

  const execInContainer = (cmdArgs: readonly string[], options: RunRuntimeOptions = {}) =>
    runRuntime(runtime, ['exec', containerName, ...cmdArgs], options);

  const cleanup = async (): Promise<void> => {
    try {
      runRuntime(runtime, ['rm', '-f', containerName], { timeout: 15000 });
    } catch {
      void 0;
    }
  };

  try {
    const deadline = Date.now() + timeoutMs;
    let ready = false;
    while (Date.now() < deadline) {
      const inspect = runRuntime(runtime, ['inspect', '-f', '{{.State.Running}}', containerName], { timeout: 10000 });
      if (inspect.status !== 0 || inspect.stdout.trim() !== 'true') {
        const logs = runRuntime(runtime, ['logs', containerName], { timeout: 10000 });
        throw new SetupError(`HDFS container ${containerName} exited during startup:\n${logs.stdout}\n${logs.stderr}`);
      }
      try {
        const jmxRes = await fetch(
          `${spec.webHdfsUri}/jmx?qry=Hadoop:service=NameNode,name=NameNodeInfo`,
          { signal: AbortSignal.timeout(3000) },
        );
        if (jmxRes.ok) {
          const jmx: unknown = await jmxRes.json();
          const beans =
            typeof jmx === 'object' && jmx !== null && 'beans' in jmx && Array.isArray(jmx.beans) ? jmx.beans : [];
          const bean: unknown = beans[0];
          if (
            typeof bean === 'object' &&
            bean !== null &&
            'Safemode' in bean &&
            bean.Safemode === '' &&
            'LiveNodes' in bean &&
            typeof bean.LiveNodes === 'string' &&
            bean.LiveNodes
          ) {
            const liveNodes: unknown = JSON.parse(bean.LiveNodes);
            if (typeof liveNodes === 'object' && liveNodes !== null && Object.keys(liveNodes).length >= 1) {
              ready = true;
              break;
            }
          }
        }
      } catch {
        void 0;
      }
      await delay(1000);
    }
    if (!ready) {
      const logs = runRuntime(runtime, ['logs', containerName], { timeout: 10000 });
      throw new SetupError(
        `HDFS container ${containerName} did not leave safemode with 1 live DataNode within ${timeoutMs}ms:\n${logs.stdout}\n${logs.stderr}`,
      );
    }

    const basePath = '/celeborn';
    const mk = execInContainer(['hdfs', '--config', '/tmp/hdfs-conf', 'dfs', '-mkdir', '-p', basePath], {
      timeout: 15000,
    });
    if (mk.status !== 0) {
      throw new SetupError(`Failed to create ${basePath} in HDFS: ${mk.stderr || mk.stdout}`);
    }
    const chmod = execInContainer(['hdfs', '--config', '/tmp/hdfs-conf', 'dfs', '-chmod', '777', basePath], {
      timeout: 15000,
    });
    if (chmod.status !== 0) {
      throw new SetupError(`Failed to chmod ${basePath} in HDFS: ${chmod.stderr || chmod.stdout}`);
    }

    return {
      mode: 'container',
      runtime: runtime.id,
      containerName,
      image: resolvedImage,
      hdfsUri: spec.hdfsUri,
      webHdfsUri: spec.webHdfsUri,
      basePath,
      baseDir: `${spec.hdfsUri}${basePath}`,
      async readFile(pathOrUri: string): Promise<Buffer> {
        const p = normalizeHdfsPath(pathOrUri);
        const res = runRuntimeBuffer(
          runtime,
          ['exec', containerName, 'hdfs', '--config', '/tmp/hdfs-conf', 'dfs', '-cat', p],
          { timeout: 30000 },
        );
        if (res.status !== 0) {
          throw new Error(`hdfs dfs -cat ${p} failed: ${res.stderr?.toString('utf8') ?? ''}`);
        }
        return Buffer.from(res.stdout);
      },
      async pathExists(pathOrUri: string): Promise<boolean> {
        const p = normalizeHdfsPath(pathOrUri);
        const res = execInContainer(['hdfs', '--config', '/tmp/hdfs-conf', 'dfs', '-test', '-e', p], { timeout: 15000 });
        return res.status === 0;
      },
      async listPaths(pathOrUri: string): Promise<string[]> {
        const p = normalizeHdfsPath(pathOrUri);
        const res = execInContainer(['hdfs', '--config', '/tmp/hdfs-conf', 'dfs', '-ls', '-R', p], { timeout: 15000 });
        if (res.status !== 0) return [];
        return res.stdout
          .split(/\r?\n/)
          .map(line => line.trim())
          .filter(line => line && !line.startsWith('Found '))
          .map(line => line.split(/\s+/).at(-1))
          .filter((entry): entry is string => Boolean(entry));
      },
      close: cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
