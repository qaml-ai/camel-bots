import { createHash } from "node:crypto";
import { z } from "zod";
import { digest, type Bot } from "./domain.ts";
import type { Store } from "./store.ts";

export const builderPublishInput = z
  .object({
    testedSourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    testedPackageHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type BuilderPublishInput = z.infer<typeof builderPublishInput>;
export type BuilderPublishReceipt = {
  projectId: string;
  versionId: string;
  sourceHash: string;
  sourceRelease: string;
  state: "started";
};
// One human-authorized build, one project, one successful activation. No bearer
// credential is minted or given to the model. Calls use the SDK's attached MCP.
export class BuilderPublishSession {
  private inFlight?: {
    key: string;
    fingerprint: string;
    promise: Promise<BuilderPublishReceipt>;
  };
  constructor(
    private store: Store,
    private bot: Bot,
    private run: string,
    private publish: (key: string, guard: () => void) => Promise<Bot>,
    private authorize: () => void,
  ) {
    store.db.exec(
      "CREATE TABLE IF NOT EXISTS builder_publish_calls(bot TEXT NOT NULL,run TEXT NOT NULL,call TEXT NOT NULL,fingerprint TEXT NOT NULL,status TEXT NOT NULL,result TEXT,PRIMARY KEY(bot,run,call))",
    );
    store.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS builder_publish_claim ON builder_publish_calls(bot,run) WHERE status IN ('in-progress','completed','uncertain')",
    );
  }
  async call(
    value: unknown,
    call: string,
    signal: AbortSignal,
    verifyIdentity: () => void = () => {},
  ) {
    const guard = () => {
      this.authorize();
      verifyIdentity();
      signal.throwIfAborted();
      this.store.assertActive(this.bot);
    };
    guard();
    this.store.get(this.bot.id, this.bot.owner);
    const input = builderPublishInput.parse(value);
    if (!call || call.length > 300) throw Error("Invalid builder publish call");
    const hash = (v: unknown) =>
      createHash("sha256").update(JSON.stringify(v)).digest("hex");
    const key = hash([this.bot.owner, this.bot.id, this.run, call]);
    const fingerprint = hash(input);
    if (this.inFlight) {
      if (
        this.inFlight.key !== key ||
        this.inFlight.fingerprint !== fingerprint
      )
        throw Error("A builder publish is already running");
      return this.inFlight.promise;
    }
    const old = this.store.db
      .prepare(
        "SELECT fingerprint,status,result FROM builder_publish_calls WHERE bot=? AND run=? AND call=?",
      )
      .get(this.bot.id, this.run, key) as
      | { fingerprint: string; status: string; result: string | null }
      | undefined;
    if (old) {
      if (old.fingerprint !== fingerprint)
        throw Error("Builder publish call reused with different tested source");
      if (old.status !== "completed")
        throw Error(
          "Previous builder publish was rejected or is uncertain; inspect runtime before a new request",
        );
      return JSON.parse(old.result!) as BuilderPublishReceipt;
    }
    const rows = this.store.db
      .prepare("SELECT status FROM builder_publish_calls WHERE bot=? AND run=?")
      .all(this.bot.id, this.run) as { status: string }[];
    if (rows.some((r) => r.status === "completed"))
      throw Error(
        "This build already published a version; start a new authorized request for further changes",
      );
    if (
      rows.length >= 4 ||
      Number(
        (
          this.store.db
            .prepare("SELECT count(*) n FROM builder_publish_calls")
            .get() as { n: number }
        ).n,
      ) >= 10000
    )
      throw Error("Builder publish allowance reached");
    const current = this.store.get(this.bot.id, this.bot.owner);
    if (
      !current.test?.passed ||
      current.test.hash !== input.testedSourceHash ||
      digest(current.files) !== input.testedSourceHash ||
      current.sourceRelease?.packageHash !== input.testedPackageHash ||
      current.test.sourceRelease?.packageHash !== input.testedPackageHash
    )
      throw Error(
        "Run passing tests on this exact source package before agent publishing",
      );
    this.store.db
      .prepare(
        "INSERT INTO builder_publish_calls VALUES(?,?,?,?, 'in-progress',NULL)",
      )
      .run(this.bot.id, this.run, key, fingerprint);
    const promise = Promise.resolve().then(async () => {
      let returned = false;
      try {
        guard();
        const published = await this.publish("builder-publish-" + key, guard);
        returned = true;
        const deployment = published.deployment;
        const version = published.versions.find(
          (v) => v.id === deployment?.version,
        );
        if (
          deployment?.state !== "started" ||
          version?.hash !== input.testedSourceHash ||
          version.sourceRelease?.packageHash !== input.testedPackageHash
        )
          throw Error("Builder activation receipt requires reconciliation");
        const result: BuilderPublishReceipt = {
          projectId: published.id,
          versionId: version.id,
          sourceHash: version.hash,
          sourceRelease: version.sourceRelease.release,
          state: "started",
        };
        this.store.db
          .prepare(
            "UPDATE builder_publish_calls SET status='completed',result=? WHERE bot=? AND run=? AND call=?",
          )
          .run(JSON.stringify(result), this.bot.id, this.run, key);
        return result;
      } catch (error) {
        this.store.db
          .prepare(
            "UPDATE builder_publish_calls SET status=? WHERE bot=? AND run=? AND call=?",
          )
          .run(
            returned || this.bot.deploymentAttempt ? "uncertain" : "rejected",
            this.bot.id,
            this.run,
            key,
          );
        throw error;
      } finally {
        this.inFlight = undefined;
      }
    });
    this.inFlight = { key, fingerprint, promise };
    return promise;
  }
  confirmed() {
    this.authorize();
    this.store.assertActive(this.bot);
    const row = this.store.db
      .prepare(
        "SELECT result FROM builder_publish_calls WHERE bot=? AND run=? AND status='completed'",
      )
      .get(this.bot.id, this.run) as { result: string } | undefined;
    if (!row)
      throw Error(
        "Build finished without a confirmed deployment. Source is saved; inspect failed tests or runtime before another request.",
      );
    return JSON.parse(row.result) as BuilderPublishReceipt;
  }
}
