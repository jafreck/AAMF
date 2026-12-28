#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { startHdfsBackend } from './harness/hdfs-container.ts';
import { startGarageBackend } from './harness/s3-container.ts';

const FLAGS = {
  'container-runtime': { type: 'string' },
  'hdfs-image': { type: 'string' },
  'garage-image': { type: 'string' },
  timeout: { type: 'string' },
  help: { type: 'boolean', default: false },
} as const;

function usage(): string {
  return [
    'services.ts <hdfs|s3> [options]',
    '  hdfs [--container-runtime <docker|podman|nerdctl|colima>] [--hdfs-image <image>] [--timeout <ms>]',
    '  s3   [--container-runtime <docker|podman|nerdctl|colima>] [--garage-image <image>] [--timeout <ms>]',
  ].join('\n');
}

function parseTimeout(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid --timeout: ${raw}`);
  }
  return parsed;
}

async function runService(
  kind: 'hdfs' | 's3',
  options: {
    readonly preferredRuntime?: string;
    readonly hdfsImage?: string;
    readonly garageImage?: string;
    readonly timeout?: string;
  },
): Promise<void> {
  const abortController = new AbortController();
  let close: (() => Promise<void>) | undefined;
  let shuttingDown = false;
  let keepAlive: ReturnType<typeof setInterval> | undefined;

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    abortController.abort(new Error('Service interrupted'));
    if (keepAlive) clearInterval(keepAlive);
    if (!close) return;
    try {
      await close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());

  let readyPayload: { readonly ready: true; readonly env: Record<string, string>; readonly ports: readonly number[] };

  if (kind === 'hdfs') {
    const hdfs = await startHdfsBackend({
      preferredRuntime: options.preferredRuntime,
      image: options.hdfsImage,
      timeoutMs: parseTimeout(options.timeout, 120_000),
      signal: abortController.signal,
    });
    close = () => hdfs.close();
    const env: Record<string, string> = { RAA_HDFS_URI: hdfs.hdfsUri };
    if (hdfs.webHdfsUri) env.RAA_WEBHDFS_URI = hdfs.webHdfsUri;
    readyPayload = {
      ready: true,
      env,
      ports: hdfs.ports ?? [Number(new URL(hdfs.hdfsUri).port)].filter(port => Number.isInteger(port) && port > 0),
    };
  } else {
    const s3 = await startGarageBackend({
      preferredRuntime: options.preferredRuntime,
      image: options.garageImage,
      timeoutMs: parseTimeout(options.timeout, 90_000),
      signal: abortController.signal,
    });
    close = () => s3.close();
    readyPayload = {
      ready: true,
      env: {
        RAA_S3_ENDPOINT: s3.endpoint,
        RAA_S3_BUCKET: s3.bucket,
        RAA_S3_REGION: s3.region,
        RAA_S3_ACCESS_KEY: s3.accessKey,
        RAA_S3_SECRET_KEY: s3.secretKey,
      },
      ports: s3.ports ?? [Number(new URL(s3.endpoint).port)].filter(port => Number.isInteger(port) && port > 0),
    };
  }

  if (shuttingDown) {
    await close();
    process.exit(0);
  }

  keepAlive = setInterval(() => undefined, 60_000);
  process.stdout.write(`${JSON.stringify(readyPayload)}\n`);
}

async function main(): Promise<void> {
  const raw = process.argv.slice(2);
  const command = raw[0];
  if (!command || command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }
  const { values } = parseArgs({ args: raw.slice(1), options: FLAGS, allowPositionals: true });
  if (values.help) {
    console.log(usage());
    return;
  }
  if (command !== 'hdfs' && command !== 's3') {
    throw new Error(`Unknown service: ${command}\n${usage()}`);
  }
  await runService(command, {
    preferredRuntime: values['container-runtime'],
    hdfsImage: values['hdfs-image'],
    garageImage: values['garage-image'],
    timeout: values.timeout,
  });
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
