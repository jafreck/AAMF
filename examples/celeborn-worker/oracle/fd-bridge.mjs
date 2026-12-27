import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const acceptorScript = join(here, 'fd-acceptor.py');

const MSG_OPEN = 1;
const MSG_DATA = 2;
const MSG_CLOSE = 3;
const CMD_WRITE = 1;
const CMD_CLOSE = 2;
const CMD_RST = 3;
const CMD_DISABLE_FD = 4;
const CMD_ENABLE_FD = 5;
const CMD_SHUTDOWN_WR = 6;
const MAX_STDERR_BYTES = 8192;

function packCmd(cmd, target, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(9);
  header[0] = cmd;
  header.writeUInt32BE(target >>> 0, 1);
  header.writeUInt32BE(payload.length >>> 0, 5);
  return payload.length > 0 ? Buffer.concat([header, payload]) : header;
}

class BridgedSocket extends Duplex {
  constructor(connId, sendCommand, onReleased) {
    super();
    this.connId = connId;
    this.sendCommand = sendCommand;
    this.onReleased = onReleased;
    this.remoteAddress = '127.0.0.1';
    this.remotePort = 0;
    this.remoteEnded = false;
    this.localEnded = false;
    this.isClosed = false;
  }

  setNoDelay() {
    return this;
  }

  _read() {}

  _write(chunk, _encoding, callback) {
    if (this.isClosed || this.localEnded) {
      callback(new Error('Socket closed'));
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.sendCommand(CMD_WRITE, this.connId, buf);
    callback();
  }

  _final(callback) {
    if (!this.localEnded && !this.isClosed) {
      this.localEnded = true;
      this.sendCommand(this.remoteEnded ? CMD_CLOSE : CMD_SHUTDOWN_WR, this.connId);
      if (this.remoteEnded) {
        this.isClosed = true;
        this.onReleased?.(this.connId);
      }
    }
    callback();
  }

  _destroy(error, callback) {
    if (!this.isClosed) {
      this.isClosed = true;
      this.localEnded = true;
      this.remoteEnded = true;
      this.sendCommand(CMD_CLOSE, this.connId);
      this.onReleased?.(this.connId);
    }
    callback(error);
  }

  resetAndDestroy() {
    if (!this.isClosed) {
      this.isClosed = true;
      this.localEnded = true;
      this.remoteEnded = true;
      this.sendCommand(CMD_RST, this.connId);
      this.onReleased?.(this.connId);
    }
    this.destroy();
  }

  pushIncoming(chunk) {
    if (!this.remoteEnded && !this.isClosed) this.push(chunk);
  }

  notifyRemoteClose() {
    if (!this.remoteEnded) {
      this.remoteEnded = true;
      this.push(null);
      if (this.localEnded && !this.isClosed) {
        this.isClosed = true;
        this.onReleased?.(this.connId);
      }
    }
  }

  notifyBridgeShutdown() {
    if (!this.isClosed) {
      this.isClosed = true;
      this.localEnded = true;
      if (!this.remoteEnded) {
        this.remoteEnded = true;
        this.push(null);
      }
      this.onReleased?.(this.connId);
      this.destroy();
    }
  }
}

export async function createFdBridge(fds) {
  const handlers = new Map();
  const earlySockets = new Map();
  const sockets = new Map();
  let stderrTail = '';
  let childExited = false;

  const pythonBin = process.env.CELEBORN_ORACLE_PYTHON ?? 'python3';
  const child = spawn(pythonBin, [acceptorScript, String(fds.length)], {
    stdio: ['pipe', 'pipe', 'pipe', ...fds],
  });

  child.stdin.on('error', () => {});
  child.stderr.on('data', chunk => {
    stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-MAX_STDERR_BYTES);
  });
  child.stderr.on('error', () => {});

  await new Promise((resolveSpawn, rejectSpawn) => {
    const onSpawn = () => {
      child.off('error', onError);
      resolveSpawn();
    };
    const onError = error => {
      child.off('spawn', onSpawn);
      childExited = true;
      rejectSpawn(new Error(`Failed to spawn fd-acceptor (${pythonBin}): ${error.message}`));
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });

  child.on('error', () => {
    childExited = true;
    for (const socket of sockets.values()) socket.notifyBridgeShutdown();
    sockets.clear();
  });
  child.on('exit', () => {
    childExited = true;
    for (const socket of sockets.values()) socket.notifyBridgeShutdown();
    sockets.clear();
  });

  function sendCommand(cmd, target, payload) {
    if (!childExited && !child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(packCmd(cmd, target, payload));
    }
  }

  let pending = Buffer.alloc(0);
  child.stdout.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 9) {
      const kind = pending[0];
      const arg = pending.readUInt32BE(1);
      const length = pending.readUInt32BE(5);
      if (pending.length < 9 + length) break;
      const payload = Buffer.from(pending.subarray(9, 9 + length));
      pending = pending.subarray(9 + length);
      if (kind === MSG_OPEN) {
        const connId = payload.readUInt32BE(0);
        const socket = new BridgedSocket(connId, sendCommand, id => sockets.delete(id));
        sockets.set(connId, socket);
        const handler = handlers.get(arg);
        if (handler) {
          handler(socket);
        } else {
          let queued = earlySockets.get(arg);
          if (!queued) {
            queued = [];
            earlySockets.set(arg, queued);
          }
          queued.push(socket);
        }
      } else if (kind === MSG_DATA) {
        const socket = sockets.get(arg);
        if (socket) socket.pushIncoming(payload);
      } else if (kind === MSG_CLOSE) {
        const socket = sockets.get(arg);
        if (socket) socket.notifyRemoteClose();
      }
    }
  });

  return {
    onConnection(fdIndex, handler) {
      handlers.set(fdIndex, handler);
      const queued = earlySockets.get(fdIndex);
      if (queued) {
        earlySockets.delete(fdIndex);
        for (const socket of queued) handler(socket);
      }
    },
    disableFd(fdIndex) {
      sendCommand(CMD_DISABLE_FD, fdIndex);
    },
    enableFd(fdIndex) {
      sendCommand(CMD_ENABLE_FD, fdIndex);
    },
    stderr() {
      return stderrTail;
    },
    async close() {
      for (const socket of sockets.values()) socket.destroy();
      sockets.clear();
      earlySockets.clear();
      try {
        child.stdin.end();
      } catch {
        void 0;
      }
      await new Promise(resolveClose => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveClose();
          return;
        }
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            void 0;
          }
          resolveClose();
        }, 1000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolveClose();
        });
      });
    },
  };
}
