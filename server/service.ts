import { randomUUID } from "node:crypto";
import { type Bot, digest, validateFiles } from "./domain.ts";
import { testFiles } from "./sandbox.ts";
import { type Store } from "./store.ts";
import { type Builder } from "./builder.ts";
import { type Hosting } from "./hosting.ts";
export class BotService {
  private busy = new Set<string>();
  constructor(
    public store: Store,
    public builder: Builder,
    public hosting: Hosting,
  ) {}
  async operation(
    owner: string,
    id: string,
    key: string,
    action: (bot: Bot) => Promise<unknown>,
  ) {
    const bot = this.store.get(id, owner);
    const cached = this.store.db
      .prepare("SELECT result FROM operations WHERE bot=? AND id=?")
      .get(id, key) as { result: string } | undefined;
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
    this.busy.add(id);
    try {
      const result = await action(bot);
      this.store.db
        .prepare("INSERT INTO operations VALUES(?,?,?)")
        .run(id, key, JSON.stringify(result ?? { ok: true }));
      return result;
    } finally {
      this.busy.delete(id);
    }
  }
  async chat(bot: Bot, text: string, key: string) {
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
    await this.builder.chat(bot, text, key);
    return bot;
  }
  async test(bot: Bot) {
    bot.test = await testFiles(bot.files);
    this.store.save(bot);
    return bot;
  }
  async publish(bot: Bot, versionId?: string) {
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
      if (
        bot.versions.length >= 30 &&
        !bot.versions.some(
          (v) =>
            v.hash === digest(bot.files) &&
            (this.hosting.mode !== "live" ||
              v.runnerImage ===
                (this.hosting.image || process.env.RUNNER_IMAGE)),
        )
      )
        throw new Error("Maximum 30 versions per bot");
      version = bot.versions.find(
        (v) =>
          v.hash === digest(bot.files) &&
          (this.hosting.mode !== "live" ||
            v.runnerImage === (this.hosting.image || process.env.RUNNER_IMAGE)),
      ) || {
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        hash: digest(bot.files),
        files: structuredClone(bot.files),
        tests: structuredClone(bot.test),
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
    if (this.hosting.mode === "live") {
      if (bot.deploymentAttempt)
        throw new Error(
          "A previous live deploy is uncertain. An operator must reconcile the runner before retrying.",
        );
      bot.deploymentAttempt = { version: version.id, state: "in-progress" };
      this.store.save(bot);
    }
    try {
      bot.deployment = await this.hosting.deploy(bot, version);
      delete bot.deploymentAttempt;
    } catch (error) {
      if (this.hosting.mode === "live") {
        bot.deploymentAttempt = { version: version.id, state: "uncertain" };
        this.store.save(bot);
      }
      throw error;
    }
    this.store.save(bot);
    return bot;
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
