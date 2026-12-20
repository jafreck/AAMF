import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { argv, env, exit, cwd } from 'node:process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const names = ['master-rpc', 'worker-rpc', 'worker-push', 'worker-fetch', 'worker-replicate', 'worker-http'];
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
  cwd: cwd(), env: childEnv, detached: true,
  stdio: ['ignore', 'inherit', 'inherit', ...fds],
});
for (const server of servers) server.close();
child.on('exit', code => { exit(code ?? 2); });
