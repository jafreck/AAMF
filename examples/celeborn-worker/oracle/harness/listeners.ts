import { createServer } from 'node:net';
import { SetupError } from '../client/session.ts';

export const ALL_LISTENER_NAMES: readonly string[] = Object.freeze([
  'master-rpc',
  'master-internal-rpc',
  'master1-rpc',
  'master2-rpc',
  'remote-storage',
  'worker-rpc',
  'worker-push',
  'worker-fetch',
  'worker-replicate',
  'worker-http',
  'worker-internal',
  'worker1-rpc',
  'worker1-push',
  'worker1-fetch',
  'worker1-replicate',
  'worker1-http',
  'worker1-internal',
  'worker2-rpc',
  'worker2-push',
  'worker2-fetch',
  'worker2-replicate',
  'worker2-http',
  'worker2-internal',
]);

export const HDFS_LISTENER_NAMES: readonly string[] = Object.freeze([
  'master-rpc',
  'master-internal-rpc',
  'worker-rpc',
  'worker-push',
  'worker-fetch',
  'worker-replicate',
  'worker-http',
  'worker1-rpc',
  'worker1-push',
  'worker1-fetch',
  'worker1-replicate',
  'worker1-http',
  'worker1-internal',
  'worker2-rpc',
  'worker2-push',
  'worker2-fetch',
  'worker2-replicate',
  'worker2-http',
  'worker2-internal',
]);

export interface InheritedListeners {
  count: number;
  names: string[];
  ports: Record<string, number>;
}

export interface MasterListenerSpec {
  name: string;
  masterId: string;
  fd?: number;
  port: number;
}

export async function allocateFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    srv.once('error', rejectListen);
    srv.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = srv.address();
  await new Promise<void>(resolveClose => srv.close(() => resolveClose()));
  if (!address || typeof address === 'string') {
    throw new SetupError('Failed to allocate free loopback port');
  }
  return address.port;
}

export async function allocateListenerSet(names: readonly string[]): Promise<InheritedListeners> {
  const ports: Record<string, number> = {};
  for (const name of names) ports[name] = await allocateFreePort();
  return { count: names.length, names: [...names], ports };
}

export function readInheritedListeners(): InheritedListeners {
  const count = Number(process.env.LISTEN_FDS ?? 0);
  const names = (process.env.LISTEN_FDNAMES ?? '').split(':').filter(Boolean);
  if (!Number.isInteger(count) || count < 1 || names.length !== count) {
    throw new SetupError('Oracle requires inherited loopback listeners via LISTEN_FDS and LISTEN_FDNAMES');
  }
  let rawPorts: unknown;
  try {
    rawPorts = JSON.parse(process.env.CADRE_LOOPBACK_PORTS ?? '');
  } catch {
    throw new SetupError('Missing or invalid CADRE_LOOPBACK_PORTS');
  }
  if (!rawPorts || typeof rawPorts !== 'object' || Array.isArray(rawPorts)) {
    throw new SetupError('Invalid CADRE_LOOPBACK_PORTS object');
  }
  const portEntries = new Map<string, unknown>(Object.entries(rawPorts));
  const ports: Record<string, number> = {};
  for (const name of names) {
    const port = portEntries.get(name);
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new SetupError(`Missing valid loopback port for listener ${name}`);
    }
    ports[name] = port;
  }
  return { count, names, ports };
}

export function masterSpecsFromListeners(listeners: InheritedListeners, useFds = true): MasterListenerSpec[] {
  const mapping: ReadonlyArray<readonly [string, string]> = [
    ['master-rpc', 'master'],
    ['master-internal-rpc', 'master'],
    ['master1-rpc', 'master1'],
    ['master2-rpc', 'master2'],
  ];
  const specs: MasterListenerSpec[] = [];
  for (const [name, masterId] of mapping) {
    const index = listeners.names.indexOf(name);
    if (index < 0) continue;
    const port = listeners.ports[name];
    if (port === undefined) continue;
    specs.push(useFds ? { name, masterId, fd: 3 + index, port } : { name, masterId, port });
  }
  if (specs.length === 0) throw new SetupError('Oracle requires at least one master loopback listener');
  return specs;
}

export function stripInheritedListenerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env };
  delete cleaned.LISTEN_FDS;
  delete cleaned.LISTEN_FDNAMES;
  delete cleaned.LISTEN_PID;
  delete cleaned.CADRE_LOOPBACK_PORTS;
  return cleaned;
}
