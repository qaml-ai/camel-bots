import { Agents } from "@camelai/run";
import { dirname, join } from "node:path";
import { LocalObjectStore } from "./file-pipeline/store.mjs";
import type { Store } from "./store.ts";
import { SourceWorkspace, type SourceRuntime } from "./source-workspace.ts";
import { LocalSourceRuntime } from "./source-local.ts";
import { S3ObjectStore } from "./source-s3.ts";
import { SourceObjectClient } from "./source-objects.ts";
import type { ObjectStore } from "./file-pipeline/store.mjs";
export function configureSource(
  store: Store,
  dataPath: string,
  fixture: boolean,
  runtime?: SourceRuntime,
  objectStore?: ObjectStore,
  maxExports?: number,
) {
  const mode =
    runtime?.kind ||
    (fixture ? "local" : process.env.SOURCE_WORKSPACE_MODE || "disabled");
  if (mode === "disabled")
    return { workspace: undefined, close: async () => {} };
  if (!["local", "camelrun"].includes(mode) || (mode === "local" && !fixture))
    throw Error("Local source adapter requires labelled fixture mode");
  let agents: Agents | undefined;
  if (!runtime) {
    if (mode === "local") runtime = new LocalSourceRuntime(store);
    else {
      agents = new Agents();
      const call = async <T>(fn: () => Promise<T>): Promise<T> => {
        try {
          return await fn();
        } catch {
          throw Error("Private source provider request failed");
        }
      };
      runtime = {
        kind: "camelrun",
        me: () => call(() => agents!.runtime.me()),
        createVolume: (o) => call(() => agents!.runtime.createVolume(o)),
        volume: (id) => {
          const v = agents!.runtime.volume(id);
          return {
            list: (o) => call(() => v.list(o)),
            read: (path, o) => call(() => v.read(path, o)),
            write: (path, data, o) => call(() => v.write(path, data, o)),
            snapshot: (o) => call(() => v.snapshot(o)),
            fork: (o) => call(() => v.fork(o)),
          };
        },
      };
    }
  }
  let s3: S3ObjectStore | undefined;
  if (
    process.env.SOURCE_OBJECT_STORE &&
    !["local", "s3", "proxy"].includes(process.env.SOURCE_OBJECT_STORE)
  )
    throw Error("Unknown source object store");
  if (process.env.SOURCE_OBJECT_STORE === "s3" && !fixture) {
    if (
      !process.env.SOURCE_S3_BUCKET ||
      !process.env.SOURCE_S3_PREFIX ||
      !process.env.AWS_REGION
    )
      throw Error("Private S3 bucket, prefix and region are required");
    // No arbitrary endpoint from bot/client input, and no persistent credentials.
    s3 = new S3ObjectStore(
      process.env.SOURCE_S3_BUCKET,
      process.env.SOURCE_S3_PREFIX,
      { region: process.env.AWS_REGION },
      process.env.SOURCE_S3_KMS_KEY_ID,
    );
  }
  if (
    process.env.PRODUCT_MODE === "launch" &&
    !objectStore &&
    process.env.SOURCE_OBJECT_STORE !== "proxy"
  )
    throw Error("Launch source publishing requires isolated object service");
  const objects =
    objectStore ||
    (process.env.SOURCE_OBJECT_STORE === "proxy" && !fixture
      ? new SourceObjectClient(process.env.SOURCE_OBJECT_SOCKET || "")
      : s3 || new LocalObjectStore(join(dirname(dataPath), "source-objects")));
  return {
    workspace: new SourceWorkspace(store, objects, runtime, maxExports),
    close: async () => {
      s3?.close();
      await agents?.close();
    },
  };
}
