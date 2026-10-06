import type { Volume, Limits } from "./package.mjs";
import type { ObjectStore } from "./store.mjs";
export interface Receipt {
  release: string;
  manifestHash: string;
  packageHash: string;
  fileCount: number;
  totalBytes: number;
}
export interface Identity {
  tenant: string;
  agent: string;
  subject: string;
  user?: string;
  actor?: string;
}
export class ImportService {
  constructor(
    store: ObjectStore,
    options?: {
      limits?: Limits;
      fault?: (event: {
        phase: string;
        index?: number;
      }) => void | Promise<void>;
    },
  );
  register(
    id: string,
    binding: {
      tenant: string;
      agent: string;
      subject: string;
      snapshotId: string;
      volume: Volume;
      prefix: string;
    },
  ): void;
  importReference(
    ref: {
      projectId: string;
      snapshotId: string;
      expectedManifestHash?: string;
    },
    context: {
      identity: Identity;
      idempotencyKey: string;
      signal?: AbortSignal;
    },
  ): Promise<Receipt>;
}
