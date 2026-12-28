export const DEFAULT_HDFS_IMAGE: string;
export const ARM64_HDFS_IMAGE: string;

export interface ContainerRuntimeSpec {
  id: string;
  command: string;
  prefixArgs: string[];
  probeArgs: string[];
}

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: { encoding?: string; timeout?: number },
) => CommandResult;

export interface HdfsContainerSpec {
  command: string;
  runArgs: string[];
  containerName: string;
  image: string;
  hdfsUri: string;
  webHdfsUri: string;
  ports: {
    nnPort: number;
    nnHttpPort: number;
    dnPort: number;
    dnIpcPort: number;
    dnHttpPort: number;
  };
}

export function runtimeSpecForId(id: string): ContainerRuntimeSpec;
export function discoverColimaRuntime(runner?: CommandRunner): ContainerRuntimeSpec;
export function detectContainerRuntime(
  preferred?: string,
  runner?: CommandRunner,
): ContainerRuntimeSpec;
export function ensureHdfsImage(
  runtime: ContainerRuntimeSpec,
  requestedImage?: string,
  arch?: string,
  runner?: CommandRunner,
): string;
export function buildHdfsBootstrapScript(ports: {
  nnPort: number;
  nnHttpPort: number;
  dnPort: number;
  dnIpcPort: number;
  dnHttpPort: number;
}): string;
export function buildHdfsContainerSpec(options: {
  runtime: ContainerRuntimeSpec;
  image?: string;
  containerName: string;
  nnPort: number;
  nnHttpPort: number;
  dnPort: number;
  dnIpcPort: number;
  dnHttpPort: number;
}): HdfsContainerSpec;
export function normalizeHdfsPath(pathOrUri: string): string;
