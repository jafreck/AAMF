export interface MockS3Spec {
  readonly fd?: number;
  readonly port?: number;
}

export interface MockS3Stats {
  readonly multipartInitiated: number;
  readonly partsUploaded: number;
  readonly multipartCompleted: number;
  readonly multipartAborted: number;
  readonly singlePuts: number;
  readonly gets: number;
  readonly deletes: number;
  readonly objectKeys: string[];
  readonly objects: Map<string, { readonly data: Buffer; readonly etag: string; readonly lastModified: string }>;
}

export interface MockS3Server {
  readonly port: number;
  reset(): void;
  stats(): MockS3Stats;
  close(): Promise<void>;
}

export function startMockS3(spec: MockS3Spec): Promise<MockS3Server>;
