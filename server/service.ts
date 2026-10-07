import { randomUUID } from "node:crypto";
import { type Bot, digest, validateFiles } from "./domain.ts";
import { compileFiles, verifyArtifact } from "./engine.ts";
import { testFiles } from "./sandbox.ts";
import { type Store } from "./store.ts";
import { type Builder } from "./builder.ts";
import { type Hosting } from "./hosting.ts";
import { isPublishRequest } from "./builder-intent.ts";
import { BuilderPublishSession } from "./builder-deploy.ts";
import type { SourceWorkspace } from "./source-workspace.ts";
import type { LaunchApproval } from "../scripts/launch-config.ts";
export class BotService {
  private busy = new Set<string>();
  constructor(
    public store: Store,
    public builder: Builder,
    public hosting: Hosting,
    public source?: SourceWorkspace,
    private launch?: LaunchApproval,
  ) {
    if (
      launch &&
      JSON.stringify(launch.productQuotas ?? null) !==
        JSON.stringify(store.quotas.policy ?? null)
    )
      throw Error("Trusted product quota configuration differs from the store");
    store.db.exec(
      "CREATE TABLE IF NOT EXISTS operation_inputs(bot TEXT NOT NULL,id TEXT NOT NULL,fingerprint TEXT NOT NULL,PRIMARY KEY(bot,id))",
    );
  }
  async operation(
    owner: string,
    id: string,
    key: string,
    action: (bot: Bot) => Promise<unknown>,
    fingerprint?: string,
  ) {
    const bot = this.store.get(id, owner);
    const cached = this.store.db
      .prepare("SELECT result FROM operations WHERE bot=? AND id=?")
      .get(id, key) as { result: string } | undefined;
    const prior = this.store.db
      .prepare("SELECT fingerprint FROM operation_inputs WHERE bot=? AND id=?")
      .get(id, key) as { fingerprint: string } | undefined;
    if (
      fingerprint &&
      ((prior && prior.fingerprint !== fingerprint) || (cached && !prior))
    )
      throw Object.assign(
        Error(
          "Operation ID already used for different or legacy input; use a new ID",
        ),
        { statusCode: 409 },
      );
    if (cached) return JSON.parse(cached.result);
    if (this.busy.has(id))
      throw Object.assign(
        new Error("A bot operation is already running. Wait, then retry."),
        { statusCode: 409 },
      );
    if (this.busy.size >= 4)
      throw Object.assign(new Error("Builder is busy. Retry shortly."), {
        statusCode: 429,
      });
    if (
      Number(
        (
          this.store.db
            .prepare("SELECT count(*) n FROM operations WHERE bot=?")
            .get(id) as any
        ).n,
      ) >= 10000
    )
      throw new Error("Operation quota reached");
    if (
      fingerprint &&
      !prior &&
      Number(
        (
          this.store.db
            .prepare("SELECT count(*) n FROM operation_inputs WHERE bot=?")
            .get(id) as { n: number }
        ).n,
      ) >= 10000
    )
      throw Error("Operation input quota reached");
    if (fingerprint && !prior)
      this.store.db
        .prepare("INSERT INTO operation_inputs VALUES(?,?,?)")
        .run(id, key, fingerprint);
    this.busy.add(id);
    try {
      const result = await action(bot);
      this.store.assertActive(bot);
      this.store.db
        .prepare("INSERT INTO operations VALUES(?,?,?)")
        .run(id, key, JSON.stringify(result ?? { ok: true }));
      return result;
    } finally {
      this.busy.delete(id);
    }
  }
  async chat(
    bot: Bot,
    text: string,
    key: string,
    allowDeployment = false,
    authorize: () => void = () => {},
  ) {
    this.store.assertActive(bot);
    authorize();
    if (isPublishRequest(text) && !allowDeployment)
      throw Object.assign(
        Error(
          "Use Publish to activate the tested release. MCP clients must call camel_publish_bot with deployment confirmation; a coding request does not grant deployment authority.",
        ),
        { statusCode: 400 },
      );
    const publisher = allowDeployment
      ? new BuilderPublishSession(
          this.store,
          bot,
          key,
          (publishKey, guard) =>
            this.publish(bot, undefined, publishKey, guard),
          authorize,
        )
      : undefined;
    if (this.launch) {
      if (!this.source)
        throw Error(
          "Launch source publisher unavailable; no model run started",
        );
      if (bot.workspace?.status === "uncertain")
        await this.source.reconcileMigration(bot);
      if (!bot.workspace) await this.source.migrate(bot);
      if (bot.workspace?.status !== "ready")
        throw Error(
          "Source workspace needs reconciliation before building; no model run reserved",
        );
      this.store.refundUnboundSourceBuilds(bot);
      await this.builder.chat(
        bot,
        text,
        key,
        () =>
          this.store.reserveModelBuild(this.launch!, bot.owner, bot.id, key),
        publisher,
      );
      publisher?.confirmed();
      return bot;
    }
    const day = new Date().toISOString().slice(0, 10);
    const row = this.store.db
      .prepare("SELECT builds FROM budgets WHERE owner=? AND day=?")
      .get(bot.owner, day) as { builds: number } | undefined;
    if ((row?.builds || 0) >= 4)
      throw new Error(
        "Daily build allowance reached (4 builds / $1 maximum model budget). Try tomorrow.",
      );
    this.store.db
      .prepare(
        "INSERT INTO budgets VALUES(?,?,1) ON CONFLICT(owner,day) DO UPDATE SET builds=builds+1",
      )
      .run(bot.owner, day);
    if (allowDeployment && !bot.workspace) {
      if (!this.source)
        throw Error("Private source workspace required for agent publishing");
      await this.source.migrate(bot);
    }
    await this.builder.chat(bot, text, key, undefined, publisher);
    if (allowDeployment && this.builder.mode === "fixture") {
      await this.test(bot, "fixture-agent-test-" + key);
      await publisher!.call(
        {
          testedSourceHash: bot.test!.hash,
          testedPackageHash: bot.test!.sourceRelease!.packageHash,
        },
        "fixture-agent-publish",
        new AbortController().signal,
      );
    }
    publisher?.confirmed();
    return bot;
  }
  async test(bot: Bot, key: string = randomUUID()) {
    if (bot.workspace) {
      if (!this.source) throw Error("Source workspace unavailable");
      await this.source.capture(bot, "test-" + key);
    }
    bot.test = this.hosting.test
      ? await this.hosting.test(bot)
      : await testFiles(bot.files);
    if (bot.sourceRelease)
      bot.test.sourceRelease = structuredClone(bot.sourceRelease);
    this.store.save(bot);
    return bot;
  }
  async publish(
    bot: Bot,
    versionId?: string,
    key: string = randomUUID(),
    authorize: () => void = () => {},
  ) {
    this.store.assertActive(bot);
    authorize();
    if (bot.workspace && !versionId) {
      if (!this.source) throw Error("Source workspace unavailable");
      await this.source.capture(bot, "publish-" + key);
      if (
        !bot.sourceRelease ||
        bot.test?.sourceRelease?.packageHash !== bot.sourceRelease.packageHash
      )
        throw Error(
          "Run passing tests on the current source package before publishing",
        );
    }
    validateFiles(bot.files);
    if (
      this.hosting.mode === "live" &&
      !/(?:@|^)sha256:[a-f0-9]{64}$/.test(
        this.hosting.image || process.env.RUNNER_IMAGE || "",
      )
    )
      throw new Error(
        "Configure an approved immutable runner image before publishing",
      );
    let version = versionId
      ? bot.versions.find((v) => v.id === versionId)
      : undefined;
    if (versionId && !version) throw new Error("Version not found");
    if (!version) {
      if (!bot.test?.passed || bot.test.hash !== digest(bot.files))
        throw new Error(
          "Run passing tests on the current source before publishing",
        );
      const matchesCurrent = (v: (typeof bot.versions)[number]) =>
        v.hash === digest(bot.files) &&
        v.sourceRelease?.packageHash === bot.sourceRelease?.packageHash &&
        (this.hosting.mode !== "live" ||
          v.runnerImage === (this.hosting.image || process.env.RUNNER_IMAGE));
      if (bot.versions.length >= 30 && !bot.versions.some(matchesCurrent))
        throw new Error("Maximum 30 versions per bot");
      version = bot.versions.find(matchesCurrent) || {
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        hash: digest(bot.files),
        files: structuredClone(bot.files),
        tests: structuredClone(bot.test),
        artifact: structuredClone(bot.test.artifact),
        ...(bot.sourceRelease
          ? { sourceRelease: structuredClone(bot.sourceRelease) }
          : {}),
        runnerImage:
          this.hosting.mode === "live"
            ? this.hosting.image || process.env.RUNNER_IMAGE
            : undefined,
      };
      if (!bot.versions.some((v) => v.id === version!.id))
        bot.versions.push(version);
      this.store.save(bot);
    }
    if (!version.tests?.passed || version.tests.hash !== version.hash)
      throw new Error("Version has no passing test report");
    if (version.sourceRelease) {
      if (
        !this.source ||
        version.sourceRelease.sourceHash !== version.hash ||
        version.tests.sourceRelease?.packageHash !==
          version.sourceRelease.packageHash
      )
        throw Error("Version source package requires reconciliation");
      const { files } = await this.source.resolve(version.sourceRelease);
      if (
        digest(files) !== version.hash ||
        digest(version.files) !== version.hash
      )
        throw Error("Immutable source package mismatch");
    }
    const artifact = verifyArtifact(version.artifact);
    if (
      artifact.hash !== (await compileFiles(version.files)).hash ||
      version.tests.artifact?.hash !== artifact.hash ||
      version.tests.engine !== artifact.runtime
    )
      throw Error(
        "Version requires fresh workerd rehearsal; legacy Node/QuickJS versions cannot deploy",
      );
    if (this.hosting.mode === "live") {
      if (bot.deploymentAttempt)
        throw new Error(
          "A previous live deploy is uncertain. An operator must reconcile the runner before retrying.",
        );
    }
    // Reuse only a verified current version with authoritative runner status.
    // Keep fresh package, artifact and test checks above; never bypass an
    // uncertain attempt or infer activation merely from a control-side record.
    if (
      bot.deployment?.state === "started" &&
      bot.deployment.version === version.id
    ) {
      const status = await this.hosting.status(bot);
      authorize();
      this.store.assertActive(bot);
      if (
        status?.state === "started" &&
        status.version === version.id &&
        status.mode === this.hosting.mode &&
        (!status.commands ||
          ["ready", "not-required", "pending", "uncertain"].includes(
            status.commands.state,
          ))
      ) {
        bot.deployment = status;
        this.store.save(bot);
        return bot;
      }
    }
    if (this.hosting.mode === "live") {
      authorize();
      bot.deploymentAttempt = { version: version.id, state: "in-progress" };
      this.store.save(bot);
    }
    let activationRequested = false;
    try {
      this.store.assertActive(bot);
      authorize();
      activationRequested = true;
      bot.deployment = await this.hosting.deploy(bot, version);
      this.store.assertActive(bot);
      delete bot.deploymentAttempt;
    } catch (error) {
      if (this.hosting.mode === "live") {
        // Only the trusted runner's explicit pre-activation rejection is known
        // safe to retry. Lost replies, cleanup/activation errors remain uncertain.
        if (
          !activationRequested ||
          (error as { code?: string }).code === "MIGRATION_VALIDATION_FAILED"
        )
          delete bot.deploymentAttempt;
        else
          bot.deploymentAttempt = { version: version.id, state: "uncertain" };
        this.store.save(bot);
      }
      throw error;
    }
    this.store.save(bot);
    return bot;
  }
  async remove(owner: string, id: string, confirmName: string) {
    const bot = this.store.archivedBot(id, owner);
    if (confirmName !== bot.name)
      throw Object.assign(Error("Type the bot name to confirm deletion"), {
        statusCode: 400,
      });
    const record = this.store.archive(id, owner);
    this.builder.cancel(id);
    if (record.status === "archived") return record;
    try {
      if (this.hosting.mode === "live" && !this.hosting.archive)
        throw Error("Runtime deletion capability unavailable");
      const receipt = (await this.hosting.archive?.(bot)) as
        | {
            owner?: string;
            bot?: string;
            archived?: boolean;
            retained?: boolean;
          }
        | undefined;
      if (
        this.hosting.mode === "live" &&
        (!receipt ||
          receipt.owner !== owner ||
          receipt.bot !== id ||
          receipt.archived !== true ||
          receipt.retained !== true)
      )
        throw Error("Runtime deletion receipt could not be verified");
      return this.store.finishDeletion(id, owner);
    } catch {
      return this.store.deletion(id, owner)!;
    }
  }
  async reconcileDeletions() {
    for (const record of this.store.deletions())
      if (record.status === "runtime-pending")
        await this.remove(record.owner, record.id, record.name);
  }
  async reconcile(bot: Bot) {
    if (this.hosting.mode !== "live" || !bot.deploymentAttempt)
      throw Error("No uncertain runner release");
    const status = await this.hosting.status(bot);
    if (status && status.version !== bot.deploymentAttempt.version)
      throw Error("Runner has another version; operator review required");
    if (status) bot.deployment = status;
    delete bot.deploymentAttempt;
    this.store.save(bot);
    return bot;
  }
  async stop(bot: Bot) {
    bot.runtimeLogs = await this.hosting
      .logs(bot)
      .catch(() => bot.runtimeLogs || []);
    bot.deployment = await this.hosting.stop(bot);
    this.store.save(bot);
    return bot;
  }
}
