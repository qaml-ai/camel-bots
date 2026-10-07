import { allowanceExpired } from "../scripts/host-config.ts";
import { DatabaseSync } from "node:sqlite";
import { assertNoMaintenance } from "../scripts/maintenance.ts";
import {
  mkdirSync,
  chmodSync,
  rmSync,
  mkdtempSync,
  existsSync,
  cpSync,
  readdirSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { BotState } from "./state.ts";
import { RunnerOwnership } from "./ownership.ts";
import { PlaygroundState } from "./playground-state.ts";
import { type Executor } from "./gvisor.ts";
import {
  digest,
  validateFiles,
  Event,
  type BotEvent,
  type Version,
  type Bot,
  Proposal,
} from "../server/domain.ts";
import { compileFiles, verifyArtifact } from "../server/engine.ts";
import { checkStorage, requireBoundedFilesystem } from "./storage.ts";
import { testFiles } from "../server/sandbox.ts";
import { DiscordRouting } from "./discord-routing.ts";
import {
  CapabilityEvent,
  CommandManifest,
  type ProjectScope,
} from "../server/discord-capabilities.ts";
export const Allowance = z
  .object({
    owner: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
    bot: z.string().uuid(),
    guildId: z.string().regex(/^\d{17,20}$/),
    channelIds: z
      .array(z.string().regex(/^\d{17,20}$/))
      .min(1)
      .max(16),
    expiresAt: z.string().datetime().nullable(),
  })
  .strict();
export type Allowance = z.infer<typeof Allowance>;
export const EnrollmentProof = z
  .object({
    id: z.string().uuid(),
    owner: z.string().regex(/^discord-[a-f0-9]{64}$/),
    guildId: z.string().regex(/^\d{17,20}$/),
    channelId: z.string().regex(/^\d{17,20}$/),
    expiresAt: z.string().datetime(),
  })
  .strict();
export type EnrollmentProof = z.infer<typeof EnrollmentProof>;
export const EnrollmentRecord = z
  .object({
    allowance: Allowance,
    slot: z.number().int().min(0).max(9),
    state: z.enum(["reserved", "ready"]),
  })
  .strict();
export type EnrollmentRecord = z.infer<typeof EnrollmentRecord>;
const scope = (owner: string, bot: string) =>
  createHash("sha256")
    .update(JSON.stringify([owner, bot]))
    .digest("hex");
type Release = { version: Version; deployment: NonNullable<Bot["deployment"]> };
export class Broker {
  private discordRouting?: DiscordRouting;
  setDiscordRouting(routing: DiscordRouting) {
    if (routing.db !== this.db)
      throw Error("Capability registry must share trusted broker persistence");
    if (this.discordRouting && this.discordRouting !== routing)
      throw Error("Capability registry already attached");
    this.discordRouting = routing;
  }
  capabilityProjectActive(scope: ProjectScope) {
    const a = this.allowances.find(
      (a) => a.owner === scope.ownerId && a.bot === scope.projectId,
    );
    return (
      !!a &&
      !this.closed &&
      !this.isArchived(scope.ownerId, scope.projectId) &&
      !allowanceExpired(a)
    );
  }
  capabilityRelease(scope: ProjectScope) {
    if (
      !this.capabilityProjectActive(scope) ||
      this.status(scope.ownerId, scope.projectId)?.state !== "started"
    )
      return null;
    const version = this.release(scope.ownerId, scope.projectId)!.version;
    return {
      hash: version.hash,
      manifest: CommandManifest.parse(
        JSON.parse(version.files["bot.json"]).commands ?? {
          version: 1,
          commands: [],
        },
      ),
    };
  }
  readonly db: DatabaseSync;
  private states = new Map<string, BotState>();
  private queues = new Map<string, { tail: Promise<unknown>; count: number }>();
  private closed = false;
  private draining = false;
  private closing?: Promise<void>;
  private archives = new Set<Promise<unknown>>();
  private ownership: RunnerOwnership;
  private playground?: PlaygroundState;
  private gateway = "disabled; no Discord delivery";
  setGatewayConnected(connected = true) {
    this.gateway = connected ? "Discord connected" : "Discord disconnected";
  }
  readonly allowances: Allowance[];
  constructor(
    private directory: string,
    private executor: Executor,
    allowances: unknown,
    private options: {
      serviceMode?: "ongoing";
      publicRehearsalUntil?: string | null;
      publicHosting?: { slots: number; expiresAt: string | null };
    } = {},
  ) {
    assertNoMaintenance(directory);
    this.allowances = z.array(Allowance).max(10).parse(allowances);
    const routes = new Set<string>(),
      scopes = new Set<string>();
    for (const a of this.allowances) {
      if (a.expiresAt === null && options.serviceMode !== "ongoing")
        throw Error(
          "Non-expiring allowance requires trusted ongoing service policy",
        );
      const key = scope(a.owner, a.bot);
      if (scopes.has(key)) throw Error("Duplicate bot allowance");
      scopes.add(key);
      for (const c of a.channelIds) {
        const route = a.guildId + ":" + c;
        if (routes.has(route)) throw Error("Ambiguous Discord route");
        routes.add(route);
      }
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    this.ownership = new RunnerOwnership(directory);
    let initialized: DatabaseSync | undefined;
    try {
      this.db = initialized = new DatabaseSync(
        join(directory, "registry.sqlite"),
      );
      this.db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA max_page_count=4096; CREATE TABLE IF NOT EXISTS releases(scope TEXT PRIMARY KEY,json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS versions(scope TEXT, id TEXT, json TEXT NOT NULL, PRIMARY KEY(scope,id))",
      );
      this.db.exec(
        "CREATE TABLE IF NOT EXISTS enrollments(scope TEXT PRIMARY KEY,slot INTEGER UNIQUE NOT NULL,json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS enrollment_proofs(id TEXT PRIMARY KEY)",
      );
      this.db.exec(
        "CREATE TABLE IF NOT EXISTS bot_tombstones(scope TEXT PRIMARY KEY,owner TEXT NOT NULL,bot TEXT NOT NULL,json TEXT NOT NULL)",
      );
      for (let n = this.allowances.length - 1; n >= 0; n--)
        if (this.isArchived(this.allowances[n].owner, this.allowances[n].bot))
          this.allowances.splice(n, 1);
      routes.clear();
      scopes.clear();
      for (const a of this.allowances) {
        scopes.add(scope(a.owner, a.bot));
        for (const c of a.channelIds) routes.add(a.guildId + ":" + c);
      }
      const enrolled = this.db
        .prepare("SELECT scope,slot,json FROM enrollments ORDER BY slot")
        .all() as { scope: string; slot: number; json: string }[];
      if (enrolled.length && !options.publicHosting)
        throw Error(
          "Persisted public enrollments require approved hosting policy",
        );
      if (options.publicHosting) {
        if (
          options.publicHosting.slots !== 10 ||
          (options.publicHosting.expiresAt === null &&
            options.serviceMode !== "ongoing") ||
          allowanceExpired(options.publicHosting)
        )
          throw Error("Explicit bounded public hosting policy required");
        for (let slot = 0; slot < 10; slot++) {
          const root = this.slotRoot(slot);
          if (!lstatSync(root).isDirectory() || realpathSync(root) !== root)
            throw Error("Prepared real tenant slot required");
          if (executor.kind === "gvisor") requireBoundedFilesystem(root);
          checkStorage(root);
        }
        if (enrolled.length + this.allowances.length > 10)
          throw Error("Hosted bot capacity reached");
      }
      for (const row of enrolled) {
        const record = EnrollmentRecord.parse(JSON.parse(row.json)),
          a = record.allowance;
        if (
          row.scope !== scope(a.owner, a.bot) ||
          row.slot !== record.slot ||
          a.channelIds.length !== 1 ||
          !/^discord-[a-f0-9]{64}$/.test(a.owner) ||
          (a.expiresAt === null && options.serviceMode !== "ongoing") ||
          (options.publicHosting!.expiresAt !== null &&
            (a.expiresAt === null ||
              Date.parse(a.expiresAt) >
                Date.parse(options.publicHosting!.expiresAt)))
        )
          throw Error("Enrollment identity differs from policy");
        if (this.isArchived(a.owner, a.bot)) {
          if (record.state === "ready") this.verifySlot(record, a.owner, a.bot);
          continue;
        }
        if (scopes.has(row.scope))
          throw Error("Persisted enrollment scope conflicts");
        scopes.add(row.scope);
        for (const channel of a.channelIds) {
          const route = a.guildId + ":" + channel;
          if (routes.has(route))
            throw Error("Persisted enrollment route conflicts");
          routes.add(route);
        }
        if (record.state === "ready") {
          this.verifySlot(record, a.owner, a.bot);
          if (
            this.allowances.some(
              (old) =>
                (old.owner === a.owner && old.bot === a.bot) ||
                (old.guildId === a.guildId &&
                  old.channelIds.some((c) => a.channelIds.includes(c))),
            )
          )
            throw Error("Persisted Discord route conflicts");
          this.allowances.push(a);
        }
      }
    } catch (error) {
      initialized?.close();
      this.ownership.close();
      throw error;
    }
  }

  private enrollmentVerifier?: (
    guild: string,
    channel: string,
  ) => Promise<void>;
  setEnrollmentVerifier(
    verifier?: (guild: string, channel: string) => Promise<void>,
  ) {
    this.enrollmentVerifier = verifier;
  }
  private slotRoot(slot: number) {
    return join(this.directory, "slots", `slot-${slot}`);
  }
  private enrollmentRecord(owner: string, bot: string) {
    const row = this.db
      .prepare("SELECT json FROM enrollments WHERE scope=?")
      .get(scope(owner, bot)) as { json: string } | undefined;
    return row ? EnrollmentRecord.parse(JSON.parse(row.json)) : undefined;
  }
  private verifySlot(record: EnrollmentRecord, owner: string, bot: string) {
    const root = this.slotRoot(record.slot),
      key = scope(owner, bot),
      marker = join(root, ".tenant-scope");
    if (
      realpathSync(root) !== root ||
      !lstatSync(marker).isFile() ||
      lstatSync(marker).nlink !== 1 ||
      readFileSync(marker, "utf8") !== key
    )
      throw Error("Tenant slot identity differs; preserve data");
    const data = join(root, "tenant");
    if (realpathSync(data) !== data || !lstatSync(data).isDirectory())
      throw Error("Private tenant slot directory required");
    return data;
  }
  private tenantDirectory(owner: string, bot: string) {
    const record = this.enrollmentRecord(owner, bot);
    if (record) {
      if (record.state !== "ready")
        throw Error("Tenant enrollment needs reconciliation");
      return this.verifySlot(record, owner, bot);
    }
    return join(this.directory, "tenants", scope(owner, bot));
  }
  enrollment(owner: string, bot: string) {
    if (this.isArchived(owner, bot)) return null;
    const record = this.enrollmentRecord(owner, bot);
    return record?.state === "ready"
      ? record.allowance
      : this.allowances.find((a) => a.owner === owner && a.bot === bot) || null;
  }
  // Only trusted control socket calls this after Current User/guild OAuth proof.
  // Generated Workers never receive this socket, proof or Gateway credential.
  enroll(owner: string, bot: string, input: unknown) {
    const proof = EnrollmentProof.parse(input),
      policy = this.options.publicHosting;
    if (
      !policy ||
      !this.enrollmentVerifier ||
      owner !== proof.owner ||
      !z.string().uuid().safeParse(bot).success ||
      Date.parse(proof.expiresAt) <= Date.now() ||
      Date.parse(proof.expiresAt) > Date.now() + 60000
    )
      throw Error("Verified public enrollment capability required");
    return this.enqueue(
      owner,
      bot,
      async () => {
        await this.enrollmentVerifier!(proof.guildId, proof.channelId);
        this.assertActive(owner, bot);
        if (
          Date.parse(proof.expiresAt) <= Date.now() ||
          allowanceExpired(policy) ||
          this.closed
        )
          throw Error("Enrollment window expired");
        if (
          this.db
            .prepare("SELECT id FROM enrollment_proofs WHERE id=?")
            .get(proof.id)
        )
          throw Error("Enrollment proof already consumed");
        const fixed = this.allowances.find(
            (a) => a.owner === owner && a.bot === bot,
          ),
          old = this.enrollmentRecord(owner, bot);
        if (
          old &&
          (old.allowance.guildId !== proof.guildId ||
            old.allowance.channelIds.length !== 1 ||
            old.allowance.channelIds[0] !== proof.channelId)
        )
          throw Error(
            "An enrolled bot keeps its server and channel; existing data retained",
          );
        if (fixed && !old)
          throw Error(
            "Fixed operator route cannot be changed through public enrollment",
          );
        if (
          this.allowances.some(
            (a) =>
              !(a.owner === owner && a.bot === bot) &&
              a.guildId === proof.guildId &&
              a.channelIds.includes(proof.channelId),
          )
        )
          throw Error("Discord channel already assigned to another bot");
        for (const row of this.db
          .prepare("SELECT scope,json FROM enrollments")
          .all() as { scope: string; json: string }[]) {
          const reserved = EnrollmentRecord.parse(JSON.parse(row.json));
          if (this.isArchived(reserved.allowance.owner, reserved.allowance.bot))
            continue;
          if (
            row.scope !== scope(owner, bot) &&
            reserved.allowance.guildId === proof.guildId &&
            reserved.allowance.channelIds.includes(proof.channelId)
          )
            throw Error(
              "Discord channel already reserved; reconcile existing enrollment",
            );
        }
        if (
          !old &&
          this.allowances.length +
            (
              this.db
                .prepare(
                  "SELECT count(*) n FROM enrollments WHERE json_extract(json,'$.state')='reserved'",
                )
                .get() as { n: number }
            ).n >=
            policy.slots
        )
          throw Error("Hosted bot capacity reached; existing data retained");
        if (
          (
            this.db
              .prepare("SELECT count(*) n FROM enrollment_proofs")
              .get() as { n: number }
          ).n >= 10000
        )
          throw Error("Enrollment proof capacity reached");
        const used = new Set(
          (
            this.db.prepare("SELECT slot FROM enrollments").all() as {
              slot: number;
            }[]
          ).map((r) => r.slot),
        );
        const slot =
          old?.slot ??
          Array.from({ length: policy.slots }, (_, i) => i).find(
            (i) => !used.has(i),
          );
        if (slot === undefined) throw Error("Hosted bot capacity reached");
        const record: EnrollmentRecord = {
          slot,
          state: "reserved",
          allowance: Allowance.parse({
            owner,
            bot,
            guildId: proof.guildId,
            channelIds: [proof.channelId],
            expiresAt: policy.expiresAt,
          }),
        };
        const root = this.slotRoot(slot),
          key = scope(owner, bot),
          marker = join(root, ".tenant-scope");
        if (!old && readdirSync(root).length)
          throw Error("Unused slot contains data; preserve and reconcile");
        this.db.exec("BEGIN IMMEDIATE");
        try {
          this.db
            .prepare("INSERT INTO enrollment_proofs VALUES(?)")
            .run(proof.id);
          this.db
            .prepare(
              "INSERT INTO enrollments VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET json=excluded.json",
            )
            .run(key, slot, JSON.stringify(record));
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
        // Reserve before creating filesystem state. A crash retains this mapping;
        // a new verified proof can finish it, never reuse the slot for another user.
        if (!existsSync(marker))
          writeFileSync(marker, key, { mode: 0o600, flag: "wx" });
        if (readFileSync(marker, "utf8") !== key)
          throw Error("Tenant slot identity differs");
        mkdirSync(join(root, "tenant"), { recursive: true, mode: 0o700 });
        this.verifySlot(record, owner, bot);
        record.state = "ready";
        this.db
          .prepare("UPDATE enrollments SET json=? WHERE scope=?")
          .run(JSON.stringify(record), key);
        const index = this.allowances.findIndex(
          (a) => a.owner === owner && a.bot === bot,
        );
        if (index < 0) this.allowances.push(record.allowance);
        else this.allowances[index] = record.allowance;
        return record.allowance;
      },
      true,
    );
  }
  private allowance(owner: string, bot: string) {
    this.assertActive(owner, bot);
    const a = this.allowances.find((a) => a.owner === owner && a.bot === bot);
    if (!a) throw Error("Bot hosting scope denied");
    return a;
  }
  private state(owner: string, bot: string) {
    this.allowance(owner, bot);
    const key = scope(owner, bot);
    let state = this.states.get(key);
    if (!state) {
      state = new BotState(join(this.directory, key + ".sqlite"));
      this.states.set(key, state);
    }
    return state;
  }
  private release(owner: string, bot: string): Release | undefined {
    this.allowance(owner, bot);
    const row = this.db
      .prepare("SELECT json FROM releases WHERE scope=?")
      .get(scope(owner, bot)) as { json: string } | undefined;
    return row ? JSON.parse(row.json) : undefined;
  }
  private save(owner: string, bot: string, record: Release) {
    this.assertActive(owner, bot);
    this.db
      .prepare(
        "INSERT INTO releases VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET json=excluded.json",
      )
      .run(scope(owner, bot), JSON.stringify(record));
  }
  private enqueue<T>(
    owner: string,
    bot: string,
    action: () => Promise<T>,
    rehearsal = false,
    settlement = false,
  ): Promise<T> {
    if (this.closed || (this.draining && (!settlement || this.closing)))
      return Promise.reject(Error("Runner shutting down"));
    if (this.isArchived(owner, bot))
      return Promise.reject(Error("Bot deleted; runtime access revoked"));
    if (rehearsal && this.options.publicRehearsalUntil !== undefined) {
      if (
        !/^discord-[a-f0-9]{64}$/.test(owner) ||
        !z.string().uuid().safeParse(bot).success ||
        (this.options.publicRehearsalUntil === null &&
          this.options.serviceMode !== "ongoing") ||
        allowanceExpired({ expiresAt: this.options.publicRehearsalUntil })
      )
        return Promise.reject(Error("Public rehearsal scope or expiry denied"));
    } else this.allowance(owner, bot);
    const key = scope(owner, bot),
      q = this.queues.get(key) || { tail: Promise.resolve(), count: 0 };
    if (q.count >= 32 || (!this.queues.has(key) && this.queues.size >= 4))
      return Promise.reject(Error("Runner queue capacity"));
    q.count++;
    this.queues.set(key, q);
    const result = q.tail.then(() => {
      this.assertActive(owner, bot);
      return action();
    });
    const completed = result.finally(() => {
      if (--q.count === 0) this.queues.delete(key);
    });
    q.tail = completed.catch(() => {});
    return completed;
  }
  rehearse(owner: string, bot: string, input: unknown, event?: unknown) {
    return this.enqueue(
      owner,
      bot,
      async () => {
        const allowance = this.allowances.find(
          (a) => a.owner === owner && a.bot === bot,
        );
        if (allowance && allowanceExpired(allowance))
          throw Error("Hosting allowance expired");
        const files = validateFiles(input),
          base = join(this.directory, "rehearsals");
        mkdirSync(base, { recursive: true, mode: 0o700 });
        const run = async (
          artifact: import("../server/engine.ts").Artifact,
          ev: BotEvent,
          directory: string,
          namespace: string,
        ) =>
          Proposal.parse(
            await this.executor.execute(artifact, ev, directory, namespace),
          );
        if (event === undefined) return testFiles(files, run, base);
        return this.playgroundState().simulate(owner, bot, files, event);
      },
      true,
    );
  }
  private playgroundState() {
    return (this.playground ??= new PlaygroundState(
      join(this.directory, "rehearsals", "playground"),
      (artifact, event, directory, namespace) =>
        this.executor.execute(artifact, event, directory, namespace),
      this.executor.kind === "gvisor",
    ));
  }
  resetPlayground(
    owner: string,
    bot: string,
    resetId: string,
    confirmed: boolean,
  ) {
    return this.enqueue(
      owner,
      bot,
      () => {
        const allowance = this.allowances.find(
          (a) => a.owner === owner && a.bot === bot,
        );
        if (allowance && allowanceExpired(allowance))
          throw Error("Hosting allowance expired");
        return this.playgroundState().reset(owner, bot, resetId, confirmed);
      },
      true,
    );
  }
  deploy(owner: string, bot: string, version: Version) {
    return this.enqueue(owner, bot, async () => {
      const a = this.allowance(owner, bot);
      if (allowanceExpired(a)) throw Error("Hosting allowance expired");
      validateFiles(version.files);
      if (
        !z.string().uuid().safeParse(version.id).success ||
        version.hash !== digest(version.files) ||
        !version.tests?.passed ||
        version.tests.hash !== version.hash ||
        version.runnerImage !== this.executor.image
      )
        throw Error("Release verification failed");
      if (version.sourceRelease) {
        const receipt = z
          .object({
            release: z.string().regex(/^release:sha256:[a-f0-9]{64}$/),
            manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
            packageHash: z.string().regex(/^[a-f0-9]{64}$/),
            sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
            fileCount: z.number().int().min(1).max(64),
            totalBytes: z.number().int().min(0).max(2097152),
          })
          .strict()
          .parse(version.sourceRelease);
        if (
          receipt.sourceHash !== version.hash ||
          receipt.release !== "release:sha256:" + receipt.manifestHash ||
          version.tests.sourceRelease?.packageHash !== receipt.packageHash
        )
          throw Error("Source release verification failed");
      }
      const compiled = await compileFiles(version.files);
      this.assertActive(owner, bot);
      const artifact = verifyArtifact(version.artifact);
      if (
        artifact.hash !== compiled.hash ||
        version.tests.artifact?.hash !== artifact.hash ||
        version.tests.engine !== artifact.runtime
      )
        throw Error("Release artifact mismatch; rerun workerd tests");
      const key = scope(owner, bot);
      this.db.exec(
        "CREATE TABLE IF NOT EXISTS migrations(scope TEXT,version INTEGER,hash TEXT,PRIMARY KEY(scope,version))",
      );
      for (const m of artifact.migrations) {
        const applied = this.db
          .prepare("SELECT hash FROM migrations WHERE scope=? AND version=?")
          .get(key, m.version) as { hash: string } | undefined;
        if (applied && applied.hash !== m.hash)
          throw Error(
            "Immutable migration conflict; code rollback is not data rollback",
          );
      }
      const old = this.db
        .prepare("SELECT json FROM versions WHERE scope=? AND id=?")
        .get(key, version.id) as { json: string } | undefined;
      if (
        !old &&
        Number(
          (
            this.db
              .prepare("SELECT count(*) n FROM versions WHERE scope=?")
              .get(key) as { n: number }
          ).n,
        ) >= 30
      )
        throw Error("Runner version quota reached");
      if (old && old.json !== JSON.stringify(version))
        throw Error("Immutable version conflict");
      // This bot's serialized queue is held and each prior one-event process
      // has exited. Rehearse only migrations against a consistent closed-volume
      // copy, never a handler and never the original. Legacy broker DBs are not
      // copied/imported/converted here.
      const source = this.tenantDirectory(owner, bot),
        base = join(this.directory, "rehearsals");
      mkdirSync(base, { recursive: true, mode: 0o700 });
      const copy = mkdtempSync(join(base, "migration-"));
      const snapshot = () => {
        const hash = createHash("sha256");
        if (existsSync(source)) {
          checkStorage(source);
          const files = readdirSync(source, { recursive: true })
            .map(String)
            .sort();
          for (const name of files) {
            const path = join(source, name);
            if (lstatSync(path).isFile())
              hash.update(name).update(readFileSync(path));
          }
        }
        return hash.digest("hex");
      };
      let before = "";
      try {
        before = snapshot();
        if (existsSync(source))
          cpSync(source, copy, { recursive: true, errorOnExist: false });
        const event: BotEvent = {
          version: 1,
          kind: "discord.message",
          guildId: a.guildId,
          channelId: a.channelIds[0],
          id: "migration-check",
          author: "platform",
          text: "",
          mentioned: false,
        };
        const result = Proposal.parse(
          await this.executor.execute(artifact, event, copy, key, "migrate"),
        );
        if (result.actions.length || snapshot() !== before)
          throw Error("Migration rehearsal consistency failed");
      } catch {
        throw Object.assign(
          Error(
            "Migration validation on current data failed; previous release and original data retained",
          ),
          { code: "MIGRATION_VALIDATION_FAILED" },
        );
      } finally {
        rmSync(copy, { recursive: true, force: true });
      }
      this.db.exec(
        "CREATE TABLE IF NOT EXISTS migration_checks(scope TEXT,version TEXT,artifact TEXT,snapshot TEXT,migrations TEXT,checkedAt TEXT,PRIMARY KEY(scope,version))",
      );
      const deployment: NonNullable<Bot["deployment"]> = {
        version: version.id,
        machineId: "event-driven",
        volumeId: "private-native-do-sqlite",
        app: "linux-gvisor",
        mode: "live",
        state: "started",
      };
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db
          .prepare("INSERT OR IGNORE INTO versions VALUES(?,?,?)")
          .run(key, version.id, JSON.stringify(version));
        this.db
          .prepare(
            "INSERT INTO migration_checks VALUES(?,?,?,?,?,?) ON CONFLICT(scope,version) DO UPDATE SET snapshot=excluded.snapshot,checkedAt=excluded.checkedAt",
          )
          .run(
            key,
            version.id,
            artifact.hash,
            before,
            JSON.stringify(artifact.migrations),
            new Date().toISOString(),
          );
        // Reserve only successfully validated migration versions/hashes.
        for (const m of artifact.migrations)
          this.db
            .prepare("INSERT OR IGNORE INTO migrations VALUES(?,?,?)")
            .run(key, m.version, m.hash);
        this.save(owner, bot, {
          version: structuredClone(version),
          deployment,
        });
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      this.state(owner, bot).log(
        "Release activated; current-data migration copy validated",
      );
      return deployment;
    });
  }
  stop(owner: string, bot: string) {
    return this.enqueue(owner, bot, async () => {
      const r = this.release(owner, bot);
      if (!r) throw Error("No deployment yet");
      r.deployment.state = "stopped";
      this.save(owner, bot, r);
      this.state(owner, bot).log("Bot stopped; data retained");
      return r.deployment;
    });
  }
  status(owner: string, bot: string) {
    if (this.isArchived(owner, bot)) return null;
    const r = this.release(owner, bot);
    if (!r) return null;
    if (allowanceExpired(this.allowance(owner, bot))) {
      r.deployment.state = "expired";
      this.save(owner, bot, r);
    }
    return r.deployment;
  }
  logs(owner: string, bot: string) {
    return this.state(owner, bot)
      .db.prepare("SELECT at,text FROM logs ORDER BY rowid DESC LIMIT 100")
      .all()
      .reverse()
      .concat([{ at: new Date().toISOString(), text: this.gateway }]);
  }
  dispatch(owner: string, bot: string, guild: string, event: BotEvent) {
    return this.enqueue(owner, bot, async () => {
      Event.parse(event);
      const a = this.allowance(owner, bot);
      if (
        a.guildId !== guild ||
        event.guildId !== guild ||
        !a.channelIds.includes(event.channelId)
      )
        throw Error("Discord route denied");
      if (this.status(owner, bot)?.state !== "started")
        throw Error("Bot is not active");
      const r = this.release(owner, bot)!;
      try {
        const result = await this.state(owner, bot).event(
          verifyArtifact(r.version.artifact),
          event,
          async (artifact, ev) => {
            const key = scope(owner, bot),
              directory = this.tenantDirectory(owner, bot);
            mkdirSync(directory, { recursive: true, mode: 0o700 });
            for (const m of artifact.migrations)
              this.db
                .prepare("INSERT OR IGNORE INTO migrations VALUES(?,?,?)")
                .run(key, m.version, m.hash);
            return this.executor.execute(artifact, ev, directory, key);
          },
        );
        this.state(owner, bot).log(
          result.duplicate ? "Duplicate event ignored" : "Event committed",
        );
        return result;
      } catch {
        this.state(owner, bot).log("Event rejected or sandbox failed");
        throw Error("Event rejected or sandbox failed");
      }
    });
  }
  // Trusted Gateway only; no control-socket or web request dispatch endpoint.
  // v2 receipts are durable; effects are owned exclusively by DiscordActions.
  dispatchCapability(scopeInput: ProjectScope, input: unknown) {
    const scopeInputCopy = {
        ownerId: scopeInput.ownerId,
        projectId: scopeInput.projectId,
      },
      event = CapabilityEvent.parse(input);
    if (!this.discordRouting) throw Error("Capability routing not configured");
    const routing = this.discordRouting;
    return this.enqueue(
      scopeInputCopy.ownerId,
      scopeInputCopy.projectId,
      async () => {
        routing.assertEvent(scopeInputCopy, event);
        const release = this.capabilityRelease(scopeInputCopy);
        if (!release || release.hash !== event.releaseHash)
          throw Error("Capability release denied");
        const r = this.release(
          scopeInputCopy.ownerId,
          scopeInputCopy.projectId,
        )!;
        const result = await this.state(
          scopeInputCopy.ownerId,
          scopeInputCopy.projectId,
        ).event(
          verifyArtifact(r.version.artifact),
          event,
          async (artifact, ev) => {
            const key = scope(scopeInputCopy.ownerId, scopeInputCopy.projectId),
              directory = this.tenantDirectory(
                scopeInputCopy.ownerId,
                scopeInputCopy.projectId,
              );
            mkdirSync(directory, { recursive: true, mode: 0o700 });
            for (const m of artifact.migrations)
              this.db
                .prepare("INSERT OR IGNORE INTO migrations VALUES(?,?,?)")
                .run(key, m.version, m.hash);
            return this.executor.execute(artifact, ev, directory, key);
          },
        );
        routing.assertEvent(scopeInputCopy, event);
        return { actions: result.actions };
      },
    );
  }
  // Trusted gateway only: the web socket has no dispatch or delivery endpoint.
  assertGatewayRelease(owner: string, bot: string, sourceHash: string) {
    if (
      this.status(owner, bot)?.state !== "started" ||
      this.release(owner, bot)?.version.hash !== sourceHash
    )
      throw Error("Gateway release denied");
  }
  // Bounded relay only. Claim is durable before a reply leaves the trusted host.
  claimReply(owner: string, bot: string, eventId: string) {
    return this.enqueue(owner, bot, async () => {
      if (this.status(owner, bot)?.state !== "started")
        throw Error("Bot is not active");
      const state = this.state(owner, bot);
      const rows = state.db
        .prepare("SELECT id,channel,text,status FROM outbox WHERE id GLOB ?")
        .all(eventId + "-*") as {
        id: string;
        channel: string;
        text: string;
        status: string;
      }[];
      if (
        rows.length !== 1 ||
        rows[0].id !== eventId + "-0" ||
        rows[0].status !== "pending" ||
        !this.allowance(owner, bot).channelIds.includes(rows[0].channel)
      )
        throw Error("Bounded reply denied");
      state.db
        .prepare(
          "UPDATE outbox SET status='sending' WHERE id=? AND status='pending'",
        )
        .run(rows[0].id);
      return {
        replyId: rows[0].id,
        channelId: rows[0].channel,
        text: rows[0].text,
        nonce: rows[0].id.slice(-25),
      };
    });
  }
  settleReply(
    owner: string,
    bot: string,
    replyId: string,
    outcome: "sent" | "uncertain",
  ) {
    return this.enqueue(
      owner,
      bot,
      async () => {
        const db = this.state(owner, bot).db;
        const row = db
          .prepare("SELECT status FROM outbox WHERE id=?")
          .get(replyId) as { status: string } | undefined;
        if (!row) {
          if (outcome === "uncertain") return;
          throw Error("Reply unavailable");
        }
        if (row.status === outcome) return;
        if (
          row.status !== "sending" &&
          !(row.status === "pending" && outcome === "uncertain")
        )
          throw Error("Reply outcome conflict");
        db.prepare("UPDATE outbox SET status=? WHERE id=?").run(
          outcome,
          replyId,
        );
      },
      false,
      true,
    );
  }
  drain(
    owner: string,
    bot: string,
    send: (channel: string, text: string, nonce: string) => Promise<void>,
  ) {
    return this.enqueue(owner, bot, async () => {
      if (this.status(owner, bot)?.state !== "started") return;
      const state = this.state(owner, bot),
        a = this.allowance(owner, bot);
      const rows = state.db
        .prepare(
          "SELECT id,channel,text FROM outbox WHERE status='pending' LIMIT 2",
        )
        .all() as { id: string; channel: string; text: string }[];
      for (const row of rows) {
        if (this.isArchived(owner, bot)) return;
        if (this.status(owner, bot)?.state !== "started") return;
        if (!a.channelIds.includes(row.channel))
          throw Error("Outbox route denied");
        state.db
          .prepare("UPDATE outbox SET status='sending' WHERE id=?")
          .run(row.id);
        try {
          await send(row.channel, row.text, row.id.slice(-25));
          state.db
            .prepare("UPDATE outbox SET status='sent' WHERE id=?")
            .run(row.id);
        } catch {
          state.db
            .prepare("UPDATE outbox SET status='uncertain' WHERE id=?")
            .run(row.id);
          state.log("Reply failed or uncertain; no automatic resend");
        }
      }
    });
  }
  private isArchived(owner: string, bot: string) {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM bot_tombstones WHERE scope=?")
        .get(scope(owner, bot)),
    );
  }
  private assertActive(owner: string, bot: string) {
    if (this.isArchived(owner, bot))
      throw Error("Bot deleted; runtime access revoked");
  }
  canDeliver(owner: string, bot: string, channel: string) {
    if (this.closed || this.isArchived(owner, bot)) return false;
    const a = this.allowances.find((a) => a.owner === owner && a.bot === bot);
    return Boolean(
      a &&
      !allowanceExpired(a) &&
      a.channelIds.includes(channel) &&
      this.status(owner, bot)?.state === "started",
    );
  }
  archive(owner: string, bot: string) {
    if (this.draining || this.closed)
      return Promise.reject(Error("Runner shutting down"));
    const work = this.archiveActive(owner, bot);
    this.archives.add(work);
    void work.then(
      () => this.archives.delete(work),
      () => this.archives.delete(work),
    );
    return work;
  }
  private async archiveActive(owner: string, bot: string) {
    z.string()
      .regex(/^[a-zA-Z0-9_-]{1,100}$/)
      .parse(owner);
    z.string().uuid().parse(bot);
    const key = scope(owner, bot);
    this.discordRouting?.fenceProject({ ownerId: owner, projectId: bot });
    // Fence before waiting on any current event, rehearsal, migration or reply.
    this.db
      .prepare("INSERT OR IGNORE INTO bot_tombstones VALUES(?,?,?,?)")
      .run(
        key,
        owner,
        bot,
        JSON.stringify({ at: new Date().toISOString(), status: "pending" }),
      );
    for (let n = this.allowances.length - 1; n >= 0; n--)
      if (this.allowances[n].owner === owner && this.allowances[n].bot === bot)
        this.allowances.splice(n, 1);
    this.executor.cancel?.(key);
    if (this.playground)
      this.executor.cancel?.(this.playground.namespace(owner, bot));
    await this.queues.get(key)?.tail;
    const row = this.db
      .prepare("SELECT json FROM releases WHERE scope=?")
      .get(key) as { json: string } | undefined;
    if (row) {
      const release = JSON.parse(row.json) as Release;
      release.deployment.state = "stopped";
      this.db
        .prepare("UPDATE releases SET json=? WHERE scope=?")
        .run(JSON.stringify(release), key);
    }
    const state = this.states.get(key);
    if (state) {
      state.db
        .prepare(
          "UPDATE outbox SET status='uncertain' WHERE status IN ('pending','sending')",
        )
        .run();
      state.close();
      this.states.delete(key);
    }
    this.db
      .prepare("UPDATE bot_tombstones SET json=? WHERE scope=?")
      .run(JSON.stringify({ status: "archived", retained: true }), key);
    return { owner, bot, archived: true, retained: true };
  }
  assertControlAdmission() {
    if (this.draining || this.closed) throw Error("Runner shutting down");
  }
  beginDrain() {
    this.draining = true;
  }
  async waitForIdle() {
    await Promise.all([...this.queues.values()].map((q) => q.tail));
    await Promise.all([...this.archives].map((work) => work.catch(() => {})));
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.beginDrain();
    return (this.closing = (async () => {
      await this.waitForIdle();
      this.closed = true;
      await this.playground?.close();
      for (const state of this.states.values()) state.close();
      this.db.close();
      this.ownership.close();
    })());
  }
}
