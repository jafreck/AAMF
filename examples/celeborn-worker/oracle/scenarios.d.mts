import type { FrameClient } from './client.mjs';
import type { PbStreamHandler } from './generated/transport-messages.mjs';

export function allocateFreePort(): Promise<number>;
export function assert(condition: unknown, message: string): asserts condition;
export function assertStatus(actual: number, expected: number, context: string): void;
export function assertBytesEqual(expected: Buffer, actual: Buffer, label: string): void;
export function delay(ms: number): Promise<void>;
export function listFilesRecursive(dir: string): Promise<string[]>;
export function readAllChunks(client: FrameClient, handler: PbStreamHandler, timeoutMs?: number): Promise<Buffer>;
