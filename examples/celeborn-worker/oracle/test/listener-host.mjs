import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { argv, env, exit, cwd } from 'node:process';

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
const names = env.CELEBORN_ORACLE_LISTENERS ? env.CELEBORN_ORACLE_LISTENERS.split(':') : defaultNames;
const servers = [];
const ports = {};
for (const name of names) {
  const server = createServer();
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  servers.push(server);
  ports[name] = server.address().port;
}
const fds = servers.map(server => Reflect.get(server, '_handle').fd);
const childEnv = {
  ...env,
  LISTEN_FDS: String(names.length),
  LISTEN_FDNAMES: names.join(':'),
  CADRE_LOOPBACK_PORTS: JSON.stringify(ports),
};
const child = spawn(process.execPath, argv.slice(2), {
  cwd: cwd(),
  env: childEnv,
  detached: true,
  stdio: ['ignore', 'inherit', 'inherit', ...fds],
});
for (const server of servers) server.close();
const forwardSignal = signal => {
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
