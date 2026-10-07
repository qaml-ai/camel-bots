import { createHash } from "node:crypto";
import type { Store } from "./store.ts";
import {
  digest,
  validateFiles,
  type Bot,
  type Files,
  type SourceRelease,
} from "./domain.ts";
import { compileFiles } from "./engine.ts";
import {
  exportVolume,
  validatePackage,
  hash,
  LIMITS,
  pathKey,
  type Volume,
  type Package,
  bounded,
  guard,
} from "./file-pipeline/package.mjs";
import {
  ImportService,
  type Identity,
} from "./file-pipeline/import-service.mjs";
import type { ObjectStore } from "./file-pipeline/store.mjs";
export interface SourceVolume extends Volume {
  write(
    path: string,
    data: string | Uint8Array,
    options?: { version?: number; contentType?: string },
  ): Promise<unknown>;
  snapshot(options?: { name?: string }): Promise<{ id: string }>;
  fork(options: { snapshot: string; name?: string }): Promise<{ id: string }>;
}
export interface SourceRuntime {
  readonly kind: "local" | "camelrun";
  me(): Promise<{ tenant: string }>;
  createVolume(options: { name: string }): Promise<{ id: string }>;
  volume(id: string): SourceVolume;
}
type Selection = {
  phase: "snapshot-intent" | "fork-intent" | "export";
  snapshotId?: string;
  forkId?: string;
  expectedManifestHash?: string;
};
export class SourceWorkspace {
  private importer: ImportService;
  private locks = new Map<string, Promise<unknown>>();
  constructor(
    private store: Store,
    private objects: ObjectStore,
    public runtime: SourceRuntime,
    private maxExports = Number.POSITIVE_INFINITY,
  ) {
    this.importer = new ImportService(objects);
    store.db.exec(
      "CREATE TABLE IF NOT EXISTS source_migrations(bot TEXT PRIMARY KEY,owner TEXT NOT NULL,files TEXT NOT NULL,hash TEXT NOT NULL); CREATE TABLE IF NOT EXISTS source_exports(bot TEXT,operation TEXT,json TEXT NOT NULL,PRIMARY KEY(bot,operation))",
    );
  }
  private async serial<T>(id: string, action: () => Promise<T>): Promise<T> {
    const prior = this.locks.get(id) || Promise.resolve();
    const task = prior
      .catch(() => {})
      .then(() => {
        const row = this.store.db
          .prepare("SELECT owner FROM bots WHERE id=?")
          .get(id) as { owner: string } | undefined;
        if (!row) throw Error("Bot not found");
        this.store.assertActive({ id, owner: row.owner });
        return action();
      });
    this.locks.set(id, task);
    try {
      return await task;
    } finally {
      if (this.locks.get(id) === task) this.locks.delete(id);
    }
  }
  private scope(bot: Bot) {
    this.store.assertActive(bot);
    if (
      !bot.workspace ||
      bot.workspace.status !== "ready" ||
      bot.workspace.kind !== this.runtime.kind
    )
      throw Error("Source workspace is unavailable or needs reconciliation");
    return bot.workspace;
  }
  async migrate(bot: Bot) {
    return this.serial(bot.id, async () => {
      if (bot.workspace?.status === "ready") return bot;
      if (bot.workspace)
        throw Error(
          "Source migration is uncertain; reconcile the recorded volume before retrying",
        );
      const check = guard(),
        until = performance.now() + LIMITS.maxMs;
      const call = <T>(action: () => Promise<T>) => {
        this.store.assertActive(bot);
        return bounded(action, check, Math.max(1, until - performance.now()));
      };
      const files = validateFiles(bot.files),
        tenant = (await call(() => this.runtime.me())).tenant;
      this.store.assertActive(bot);
      this.store.db
        .prepare("INSERT INTO source_migrations VALUES(?,?,?,?)")
        .run(bot.id, bot.owner, JSON.stringify(files), digest(files));
      bot.workspace = {
        kind: this.runtime.kind,
        tenant,
        volumeId: "",
        prefix: "project",
        status: "uncertain",
      };
      this.store.save(bot); // Creation has no SDK idempotency key: never blindly retry.
      const volume = await call(() =>
        this.runtime.createVolume({ name: "bot-source-" + bot.id }),
      );
      bot.workspace.volumeId = volume.id;
      this.store.save(bot);
      const handle = this.runtime.volume(volume.id);
      for (const [path, data] of Object.entries(files))
        await call(() =>
          handle.write("project/" + path, data, {
            version: 0,
            contentType: mime(path),
          }),
        );
      bot.workspace.status = "ready";
      this.store.save(bot);
      try {
        await this.captureUnlocked(bot, "migration-v1");
      } catch (error) {
        bot.workspace.status = "uncertain";
        this.store.save(bot);
        throw error;
      }
      return bot;
    });
  }
  async reconcileMigration(bot: Bot) {
    return this.serial(bot.id, async () => {
      const current = this.store.get(bot.id, bot.owner);
      const workspace = current.workspace;
      if (workspace?.status === "ready") return Object.assign(bot, current);
      const migration = this.store.db
        .prepare("SELECT owner,hash FROM source_migrations WHERE bot=?")
        .get(bot.id) as { owner: string; hash: string } | undefined;
      const row = this.store.db
        .prepare(
          "SELECT json FROM source_exports WHERE bot=? AND operation='migration-v1'",
        )
        .get(bot.id) as { json: string } | undefined;
      const selection = row ? (JSON.parse(row.json) as Selection) : undefined;
      if (
        !workspace ||
        workspace.kind !== this.runtime.kind ||
        !workspace.volumeId ||
        workspace.agentId ||
        current.sourceRelease ||
        !migration ||
        migration.owner !== current.owner ||
        migration.hash !== digest(current.files) ||
        !selection ||
        selection.phase !== "export" ||
        !selection.snapshotId ||
        !selection.forkId ||
        !selection.expectedManifestHash
      )
        throw Error(
          "Source migration cannot be safely resumed; recorded volume, snapshot, fork and manifest are required",
        );
      const tenant = (await bounded(() => this.runtime.me(), guard())).tenant;
      if (tenant !== workspace.tenant)
        throw Error("Source recovery tenant mismatch");
      const pkg = await exportVolume(
        this.runtime.volume(selection.forkId),
        workspace.prefix,
      );
      if (pkg.manifestHash !== selection.expectedManifestHash)
        throw Error("Source recovery snapshot manifest changed");
      // Never create resources or write the working source. Keep the persisted
      // workspace uncertain until the same immutable import has fully committed.
      await this.listVersions(
        this.runtime.volume(workspace.volumeId),
        workspace.prefix,
      );
      const recovered = structuredClone(current);
      recovered.workspace!.status = "ready";
      await this.importSelection(
        recovered,
        selection,
        "migration-v1",
        {
          tenant,
          agent: "trusted-controller",
          subject: current.owner,
          user: current.owner,
        },
        undefined,
        false,
      );
      this.store.assertActive(current);
      this.store.refundUnstartedSourceBuilds(current);
      this.store.save(recovered);
      return Object.assign(bot, recovered);
    });
  }
  async bindAgent(bot: Bot, agentId: string, tenant: string) {
    const scope = this.scope(bot);
    if (tenant !== scope.tenant) throw Error("Builder tenant mismatch");
    if (scope.agentId && scope.agentId !== agentId)
      throw Error("Builder agent changed; reconcile source ownership");
    scope.agentId = agentId;
    this.store.save(bot);
  }
  authorize(bot: Bot, identity?: Identity) {
    const s = this.scope(bot);
    if (
      !identity ||
      identity.tenant !== s.tenant ||
      identity.agent !== s.agentId ||
      identity.subject !== bot.owner ||
      (identity.user ?? identity.actor ?? identity.subject) !== bot.owner ||
      (identity.actor !== undefined && identity.actor !== bot.owner)
    )
      throw Error("Source tool access denied");
  }
  private async prepare(bot: Bot, operation: string, signal?: AbortSignal) {
    if (!operation || operation.length > 300)
      throw Error("Invalid source operation");
    const check = guard(LIMITS, signal),
      until = performance.now() + LIMITS.maxMs;
    const call = <T>(action: () => Promise<T>) => {
      this.store.assertActive(bot);
      return bounded(action, check, Math.max(1, until - performance.now()));
    };
    const s = this.scope(bot);
    const old = this.store.db
      .prepare("SELECT json FROM source_exports WHERE bot=? AND operation=?")
      .get(bot.id, operation) as { json: string } | undefined;
    let selection: Selection = old
      ? JSON.parse(old.json)
      : { phase: "snapshot-intent" };
    const save = () =>
      this.store.db
        .prepare(
          "INSERT INTO source_exports VALUES(?,?,?) ON CONFLICT(bot,operation) DO UPDATE SET json=excluded.json",
        )
        .run(bot.id, operation, JSON.stringify(selection));
    if (!old) {
      if (
        (
          this.store.db
            .prepare("SELECT count(*) n FROM source_exports")
            .get() as { n: number }
        ).n >= this.maxExports
      )
        throw Error(
          "Global source export allowance reached; no new snapshot requested",
        );
      const count = this.store.db
        .prepare("SELECT count(*) n FROM source_exports WHERE bot=?")
        .get(bot.id) as { n: number };
      if (count.n >= 100)
        throw Error(
          "Source snapshot allowance reached; operator cleanup required",
        );
      this.store.db
        .prepare("INSERT INTO source_exports VALUES(?,?,?)")
        .run(bot.id, operation, JSON.stringify(selection));
      const snapshot = await call(() =>
        this.runtime.volume(s.volumeId).snapshot({ name: "bot-export" }),
      );
      selection.snapshotId = snapshot.id;
      selection.phase = "fork-intent";
      save();
      const fork = await call(() =>
        this.runtime
          .volume(s.volumeId)
          .fork({ snapshot: snapshot.id, name: "bot-private-export" }),
      );
      selection.forkId = fork.id;
      selection.phase = "export";
      save();
    }
    if (!selection.forkId || !selection.snapshotId)
      throw Error(
        "Source export creation is uncertain; reconcile recorded resources before retrying",
      );
    // Only source volume is mounted in the agent. Fork handle stays server-private.
    const volume = this.runtime.volume(selection.forkId);
    if (!selection.expectedManifestHash) {
      const pkg = await exportVolume(volume, s.prefix, LIMITS, signal);
      selection.expectedManifestHash = pkg.manifestHash;
      save();
    }
    return { selection, volume };
  }
  async prepareTool(
    bot: Bot,
    operation: string,
    identity?: Identity,
    signal?: AbortSignal,
  ) {
    this.authorize(bot, identity);
    return this.serial(bot.id, async () => {
      const { selection } = await this.prepare(
        bot,
        "tool-" + operation,
        signal,
      );
      return {
        projectId: bot.id,
        snapshotId: selection.snapshotId!,
        expectedManifestHash: selection.expectedManifestHash!,
      };
    });
  }
  async importTool(
    bot: Bot,
    ref: {
      projectId: string;
      snapshotId: string;
      expectedManifestHash: string;
    },
    operation: string,
    identity?: Identity,
    signal?: AbortSignal,
  ) {
    this.authorize(bot, identity);
    return this.serial(bot.id, async () => {
      const rows = this.store.db
        .prepare("SELECT operation,json FROM source_exports WHERE bot=?")
        .all(bot.id) as { operation: string; json: string }[];
      const row = rows.find((r) => {
        const s = JSON.parse(r.json) as Selection;
        return (
          s.snapshotId === ref.snapshotId &&
          s.expectedManifestHash === ref.expectedManifestHash &&
          s.forkId
        );
      });
      if (ref.projectId !== bot.id || !row)
        throw Error("Source selection is not authorized");
      return this.importSelection(
        bot,
        JSON.parse(row.json),
        "import-" + operation,
        identity!,
        signal,
      );
    });
  }
  async capture(bot: Bot, operation: string, signal?: AbortSignal) {
    return this.serial(bot.id, () =>
      this.captureUnlocked(bot, operation, signal),
    );
  }
  private async captureUnlocked(
    bot: Bot,
    operation: string,
    signal?: AbortSignal,
  ) {
    // Trusted controller route already authorizes owner and serializes bot operations.
    // migrate holds our local lock: capture itself must not acquire it recursively.
    const { selection } = await this.prepare(bot, operation, signal),
      s = this.scope(bot);
    return this.importSelection(
      bot,
      selection,
      operation,
      {
        tenant: s.tenant,
        agent: s.agentId || "trusted-controller",
        subject: bot.owner,
        user: bot.owner,
      },
      signal,
    );
  }
  private async importSelection(
    bot: Bot,
    selection: Selection,
    operation: string,
    identity: Identity,
    signal?: AbortSignal,
    persist = true,
  ) {
    const s = this.scope(bot);
    this.importer.register(bot.id, {
      tenant: s.tenant,
      agent: identity.agent,
      subject: bot.owner,
      snapshotId: selection.snapshotId!,
      volume: this.runtime.volume(selection.forkId!),
      prefix: s.prefix,
    });
    const receipt = await this.importer.importReference(
      {
        projectId: bot.id,
        snapshotId: selection.snapshotId!,
        expectedManifestHash: selection.expectedManifestHash!,
      },
      {
        identity,
        idempotencyKey: hash(JSON.stringify([bot.owner, bot.id, operation])),
        signal,
      },
    );
    const release: SourceRelease = { ...receipt, sourceHash: "" };
    const { files } = await this.resolve(release, false);
    await compileFiles(files); // Transform data only; never run/install tenant source here.
    release.sourceHash = digest(files);
    if (
      bot.sourceRelease?.packageHash !== release.packageHash ||
      digest(bot.files) !== release.sourceHash
    )
      delete bot.test;
    bot.sourceVersions = await this.listVersions(
      this.runtime.volume(selection.forkId!),
      s.prefix,
    );
    bot.files = files;
    bot.sourceRelease = release;
    if (persist) this.store.save(bot);
    return receipt;
  }
  async resolve(
    release: SourceRelease,
    checkSource = true,
  ): Promise<{ files: Files; pkg: Package }> {
    if (
      !/^[a-f0-9]{64}$/.test(release.packageHash) ||
      !/^[a-f0-9]{64}$/.test(release.manifestHash) ||
      release.release !== "release:sha256:" + release.manifestHash
    )
      throw Error("Invalid source release");
    const check = guard(),
      until = performance.now() + LIMITS.maxMs;
    const call = <T>(action: () => Promise<T>) =>
      bounded(action, check, Math.max(1, until - performance.now()));
    const bytes = await call(() =>
      this.objects.get("packages/" + release.packageHash),
    );
    if (!bytes || hash(bytes) !== release.packageHash)
      throw Error("Source package unavailable or corrupt");
    const pkg = validatePackage(bytes);
    if (
      pkg.manifestHash !== release.manifestHash ||
      pkg.manifest.files.length !== release.fileCount ||
      pkg.manifest.totalBytes !== release.totalBytes
    )
      throw Error("Source release mismatch");
    const committed = await call(() =>
      this.objects.get("releases/" + release.manifestHash),
    );
    if (
      !committed ||
      !committed.equals(
        Buffer.from(
          JSON.stringify({
            release: release.release,
            manifestHash: release.manifestHash,
            packageHash: release.packageHash,
            fileCount: release.fileCount,
            totalBytes: release.totalBytes,
          }),
        ),
      )
    )
      throw Error("Source release is not committed");
    const files: Files = {};
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const e of pkg.entries) {
      const stored = await call(() =>
        this.objects.get("blobs/" + hash(e.data)),
      );
      if (!stored || !stored.equals(Buffer.from(e.data)))
        throw Error("Source blob unavailable or corrupt");
      if (
        /^(?:bot\.(?:js|ts)|bot\.json|migrations\.json|README\.md|src\/[A-Za-z0-9_./-]+\.(?:js|ts|json))$/.test(
          e.path,
        )
      )
        files[e.path] = decoder.decode(e.data);
      else if (
        !e.path.startsWith("assets/") &&
        !/^(?:docs\/|[A-Za-z0-9_-]+\.(?:md|txt)$)/.test(e.path)
      )
        throw Error(
          "Unsupported project file; dependencies and executable assets are forbidden",
        );
    }
    validateFiles(files);
    if (checkSource && digest(files) !== release.sourceHash)
      throw Error("Source release hash mismatch");
    return { files, pkg };
  }
  async saveFile(bot: Bot, path: string, text: string, version: number) {
    const s = this.scope(bot);
    pathKey(path);
    validateFiles({ ...bot.files, [path]: text });
    await this.runtime
      .volume(s.volumeId)
      .write(s.prefix + "/" + path, text, { version, contentType: mime(path) });
    delete bot.test;
    await this.capture(
      bot,
      "edit-" +
        createHash("sha256")
          .update(JSON.stringify([path, version, text]))
          .digest("hex"),
    );
    return bot;
  }
  async fixtureWrite(bot: Bot, files: Files, key: string) {
    if (this.runtime.kind !== "local")
      throw Error("Fixture write requires local source adapter");
    const versions = await this.fileVersions(bot),
      scope = this.scope(bot);
    for (const [path, data] of Object.entries(validateFiles(files))) {
      this.store.assertActive(bot);
      await this.runtime
        .volume(scope.volumeId)
        .write(scope.prefix + "/" + path, data, {
          version: versions[path] || 0,
          contentType: mime(path),
        });
    }
    await this.capture(bot, "fixture-" + key);
  }
  async fileVersions(bot: Bot) {
    const s = this.scope(bot);
    return this.listVersions(this.runtime.volume(s.volumeId), s.prefix);
  }
  private async listVersions(volume: SourceVolume, prefix: string) {
    const out: Record<string, number> = {};
    let after: string | undefined;
    const cursors = new Set<string>();
    const started = Date.now();
    const check = guard();
    do {
      if (Date.now() - started > 20000) throw Error("Source listing deadline");
      const page = await bounded(
        () => volume.list({ prefix: prefix + "/", after, limit: 32 }),
        check,
        Math.max(1, 20000 - (Date.now() - started)),
      );
      if (page.files.length > 32 || (!page.files.length && page.next))
        throw Error("Invalid source listing");
      for (const f of page.files) {
        const path = f.path.replace(/^\//, "");
        pathKey(path);
        if (
          !path.startsWith(prefix + "/") ||
          Object.keys(out).length >= LIMITS.maxFiles ||
          !Number.isSafeInteger(f.version) ||
          f.version < 1 ||
          Object.hasOwn(out, path.slice(prefix.length + 1))
        )
          throw Error("Invalid source listing");
        out[path.slice(prefix.length + 1)] = f.version;
      }
      after = page.next;
      if (after) {
        if (cursors.has(after)) throw Error("Invalid source listing cursor");
        cursors.add(after);
      }
    } while (after);
    return out;
  }
}
export function mime(path: string) {
  return /\.(?:js|ts)$/.test(path)
    ? "application/javascript"
    : path.endsWith(".json")
      ? "application/json"
      : "text/plain";
}
