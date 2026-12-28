import { createServer, type Server } from 'node:net';
import { spawn, type StdioOptions } from 'node:child_process';
import { argv, cwd, env, exit } from 'node:process';

const defaultNames = [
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
  'worker2-rpc',
  'worker2-push',
  'worker2-fetch',
  'worker2-replicate',
  'worker2-http',
];

function serverFd(server: Server): number {
  const handle: unknown = Reflect.get(server, '_handle');
  if (typeof handle === 'object' && handle !== null && 'fd' in handle && typeof handle.fd === 'number') {
    return handle.fd;
  }
  throw new Error('Expected numeric fd on listening server handle');
}

const names = env.CELEBORN_ORACLE_LISTENERS ? env.CELEBORN_ORACLE_LISTENERS.split(':') : defaultNames;
const servers: Server[] = [];
const ports: Record<string, number> = {};
for (const name of names) {
  const server = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  servers.push(server);
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error(`Expected TCP address for listener ${name}`);
  }
  ports[name] = address.port;
}
const fds = servers.map(serverFd);
const stdio: StdioOptions = ['ignore', 'inherit', 'inherit', ...fds];
const childEnv: NodeJS.ProcessEnv = {
  ...env,
  LISTEN_FDS: String(names.length),
  LISTEN_FDNAMES: names.join(':'),
  CADRE_LOOPBACK_PORTS: JSON.stringify(ports),
};
const child = spawn(process.execPath, argv.slice(2), {
  cwd: cwd(),
  env: childEnv,
  detached: true,
  stdio,
});
for (const server of servers) server.close();
const forwardSignal = (signal: NodeJS.Signals): void => {
  if (child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      void 0;
    }
  }
  try {
    child.kill(signal);
  } catch {
    void 0;
  }
};
process.on('SIGTERM', () => forwardSignal('SIGTERM'));
process.on('SIGINT', () => forwardSignal('SIGINT'));
child.on('error', error => {
  console.error(error.message);
  exit(2);
});
child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  exit(code ?? 2);
});
