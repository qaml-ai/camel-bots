export interface ObjectStore {
  get(key: string): Promise<Buffer | null>;
  putIfAbsent(key: string, bytes: Uint8Array): Promise<void>;
}
export class LocalObjectStore implements ObjectStore {
  constructor(root: string);
  get(key: string): Promise<Buffer | null>;
  putIfAbsent(key: string, bytes: Uint8Array): Promise<void>;
}
