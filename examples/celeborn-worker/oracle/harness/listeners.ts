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
