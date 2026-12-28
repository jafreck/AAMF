import { createServer } from 'node:net';
import { SetupError } from '../client/session.ts';

export interface MasterListenerSpec {
  name: string;
  masterId: string;
  port?: number;
}

export const DEFAULT_MASTER_SPECS: readonly MasterListenerSpec[] = Object.freeze([
  { name: 'master-rpc', masterId: 'master' },
  { name: 'master-internal-rpc', masterId: 'master' },
  { name: 'master1-rpc', masterId: 'master1' },
  { name: 'master2-rpc', masterId: 'master2' },
]);

const PORT_RANGE_START = 20000;
const PORT_RANGE_END = 59999;
const PORT_RANGE_SPAN = PORT_RANGE_END - PORT_RANGE_START + 1;

const leasedPorts = new Set<number>();
let nextPortCursor = PORT_RANGE_START + ((process.pid * 7919) % PORT_RANGE_SPAN);

function tryProbePort(port: number): Promise<number | null> {
  return new Promise(resolveProbe => {
    const srv = createServer();
    srv.unref();
    srv.once('error', () => {
      resolveProbe(null);
    });
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      const address = srv.address();
      const bound = address && typeof address !== 'string' ? address.port : null;
      srv.close(() => resolveProbe(bound));
    });
  });
}

export async function allocateFreePort(): Promise<number> {
  for (let attempts = 0; attempts < 512; attempts += 1) {
    const candidate = nextPortCursor;
    nextPortCursor = candidate >= PORT_RANGE_END ? PORT_RANGE_START : candidate + 1;
    if (leasedPorts.has(candidate)) continue;
    leasedPorts.add(candidate);
    const bound = await tryProbePort(candidate);
    if (bound !== null) return bound;
    leasedPorts.delete(candidate);
  }
  for (let attempts = 0; attempts < 64; attempts += 1) {
    const bound = await tryProbePort(0);
    if (bound !== null && !leasedPorts.has(bound)) {
      leasedPorts.add(bound);
      return bound;
    }
  }
  throw new SetupError('Failed to allocate free loopback port');
}

export async function allocateFreePorts(count: number): Promise<number[]> {
  const ports: number[] = [];
  for (let i = 0; i < count; i += 1) {
    ports.push(await allocateFreePort());
  }
  return ports;
}

export function releasePorts(ports: Iterable<number | undefined>): void {
  for (const port of ports) {
    if (typeof port === 'number') leasedPorts.delete(port);
  }
}
