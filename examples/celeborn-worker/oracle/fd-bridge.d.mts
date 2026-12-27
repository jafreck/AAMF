import type { Duplex } from 'node:stream';

export interface FdBridge {
  onConnection(fdIndex: number, handler: (socket: Duplex) => void): void;
  disableFd(fdIndex: number): void;
  enableFd(fdIndex: number): void;
  stderr(): string;
  close(): Promise<void>;
}

export function createFdBridge(fds: readonly number[]): Promise<FdBridge>;
