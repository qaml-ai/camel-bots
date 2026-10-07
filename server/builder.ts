import { Agents, schema, tool, type Mount } from "@camelai/run";
import { verifyBuilderSourceMounts } from "./builder-source-mounts.ts";
import { builderDeploymentGuidance } from "./builder-intent.ts";
import type { BuilderPublishSession } from "./builder-deploy.ts";
import { type Bot, type Files, validateFiles, starter } from "./domain.ts";
import { testFiles } from "./sandbox.ts";
import type { Store } from "./store.ts";
import type { SourceWorkspace } from "./source-workspace.ts";
async function provider<T>(
  action: () => Promise<T>,
  message: string,
): Promise<T> {
  try {
    return await action();
  } catch {
    throw Error(message);
  }
}
export class Builder {
  private agents?: Agents;
  private cancellations = new Map<string, AbortController>();
  cancel(id: string) {
    this.cancellations.get(id)?.abort();
  }
  constructor(
    private store: Store,
    public mode: "fixture" | "camelrun",
    private rehearse = (bot: Bot) => testFiles(bot.files),
    private source?: SourceWorkspace,
    private agentFactory = () => new Agents(),
  ) {}
  async chat(
    bot: Bot,
    text: string,
    operationId: string,
    beforeRun: () => void = () => {},
    publisher?: BuilderPublishSession,
  ) {
    this.store.assertActive(bot);
    if (bot.workspace && bot.workspace.status !== "ready")
      throw Error("Source workspace needs reconciliation before building");
    if (bot.messages.length >= 200)
      throw new Error("Conversation limit reached; create a new bot");
    if (
      /(?:art_[A-Za-z0-9]{15,}|[A-Za-z\d_-]{24,}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{25,})/.test(
        text,
      )
    )
      throw new Error(
        "Do not send credentials in chat. Use the private server setup.",
      );
    bot.messages.push({ role: "user", text, at: new Date().toISOString() });
    this.store.save(bot);
    if (this.mode === "fixture") {
      const quoted = text.match(/["“]([^"”]{1,500})["”]/)?.[1];
      if (
        !quoted &&
        !/counter|mention|hello|welcome|friendly|starter|mochi/i.test(text)
      ) {
        bot.messages.push({
          role: "assistant",
          text: "The local fixture can create a mention counter or change its reply using quoted text. Connect camelRun server-side for open-ended coding.",
          at: new Date().toISOString(),
        });
        this.store.save(bot);
        return;
      }
      const files = starter(
        bot.name,
        quoted || "Hey {author}! You are mention #{count}.",
      );
      if (bot.workspace) {
        if (!this.source) throw Error("Source workspace unavailable");
        await this.source.fixtureWrite(bot, files, operationId);
      } else bot.files = files;
      delete bot.test;
      bot.messages.push(
        {
          role: "tool",
          text:
            (bot.workspace ? "source workspace" : "write_files") +
            " · bot.js, bot.json, migrations.json, README.md",
          at: new Date().toISOString(),
        },
        {
          role: "assistant",
          text: "I wrote a mention reply with a persistent counter. Try it in the playground, then publish a tested version. Your data stays with the bot when the code changes.",
          at: new Date().toISOString(),
        },
      );
      this.store.save(bot);
      return;
    }
    if (!process.env.CAMELAI_API_KEY)
      throw new Error(
        "camelRun is not connected. Add CAMELAI_API_KEY privately on the server; never in chat.",
      );
    this.agents ??= this.agentFactory();
    let open = true;
    let running = false;
    const cancellation = new AbortController();
    this.cancellations.set(bot.id, cancellation);
    const assertOpen = () => {
      this.store.assertActive(bot);
      cancellation.signal.throwIfAborted();
      if (!open) throw new Error("This build session has expired");
    };
    let agent: Awaited<ReturnType<Agents["upsert"]>> | undefined;
    try {
      const mounts: Mount[] = bot.workspace
        ? [
            {
              volumeId: bot.workspace.volumeId,
              path: "/workspace/project",
              subpath: bot.workspace.prefix,
              mode: "rw",
            },
          ]
        : [];
      agent = await provider(
        () =>
          this.agents!.upsert("discord-" + bot.id, {
            subject: bot.owner,
            name: bot.name + " builder",
            fileTools: Boolean(bot.workspace),
            mounts,
            runLimits: { maxResponses: 12, maxSeconds: 90 },
            spendLimit: { usd: 0.25 },
            instructions: `Build a Discord bot for the user. ${builderDeploymentGuidance(bot.connector.secretReady, Boolean(publisher))} ${bot.workspace ? "Source files in /workspace/project are authoritative; use built-in file tools or js_exec fs. There are no read_files/write_files callbacks. Only this project's source volume is mounted. prepare_project creates a server-owned snapshot and private unmounted export fork; import_project accepts the returned small reference and returns an immutable private release. Never invent volume/snapshot IDs or URLs. test_bot exports and rehearses the current workspace. Export forks are server-private and must never be mounted or edited." : "Persistent project files are authoritative via read_files/write_files. Built-in file tools are disabled; do not keep a separate workspace copy."} Exactly one root bot.js or bot.ts, bot.json, migrations.json and README.md; static relative imports may name src/*.js, *.ts or *.json already in this private project. Dependency packages, node_modules and package.json are forbidden. Optional docs/ and assets/ bytes are preserved in packages but are not filesystem or network capabilities in the Worker. Export synchronous handle(event,storage). Preserve v1 mention rehearsal compatibility: version:1 returns {actions:[{type:'reply',text}]}, and unmentioned v1 events return no actions. For version:2 events return {actions:[{type:'reply',response:{text,embeds?,buttons?}}]} for messages, or first reply then an optional followup for commands or buttons. Embeds admit only title, description, color and up to 5 {name,value,inline?} fields; no images, URLs, files, mentions or modals. Responses may include up to 5 buttons with unique {key,label}; key follows command-name rules and label is <=80 characters. Never provide custom component IDs or destinations; the platform mints short-lived binding/release/user-scoped IDs. Do not put response buttons in discord.dm replies; that response form is rejected. v2 events include stable authorId plus trusted identityId, applicationId, credentialGeneration, bindingId, releaseHash, guildId/channelId; these describe authority and cannot be overridden by actions. discord.command includes command and typed arguments, without any interaction token. Opt-in v2 events also include discord.button with button key and componentId, discord.member-join with joinedAt, discord.dm with text, and discord.reaction with messageId, emoji and operation:add. Non-mention discord.message has mentioned:false. Check kind before reading event-specific fields. Event availability requires owner opt-in and platform capabilities; member joins and non-mention messages additionally require trusted Discord approval and connected privileged intents. Shared bot DMs are unavailable; private DMs require exactly one subscribed project. Reaction remove/re-add does not produce another initial-add event. The trusted platform defers commands and buttons before executing the Worker, chooses command public/ephemeral visibility from the manifest and always makes button responses private, and completes replies/followups. Never return tokens, acknowledgements, channel destinations or async handlers. The platform manages Discord tokens, Gateway sockets, heartbeat/reconnect/resume, routing and REST rate limits. Never create a Discord client or use raw Discord HTTP requests. Event has version:1,kind:discord.message,guildId,id,channelId,author,text,mentioned. Generated Worker modules run in pinned workerd inside gVisor; no Node compatibility, external imports, dependencies, host filesystem, sockets, outbound networking or secrets. Native Durable Object SQLite is exposed through revocable storage.sql and transactionSync capabilities. Cursors and methods expire immediately when handle returns or throws. No async/KV methods, returned promises, deferred storage callbacks or mutable-intrinsic assumptions are supported. Use synchronous SQL; asynchronous handlers are unsupported in this bounded prototype. Max 2 responses; text <=1900 characters, up to 2 embeds, response <=6000 UTF-8 bytes and full output <=12000 bytes; 150ms event deadline. Actions cannot specify a tenant, guild or channel. bot.json has schemaVersion:1,name,description and optional commands:{version:1,commands:[{name,description,options:[{name,description,type,required?}],memberPermissions?,ephemeral?}]}. At most 8 commands and 8 primitive options each; option types string, integer, number, boolean, user, channel, role; IDs remain strings. memberPermissions is a decimal bitmask string, ephemeral defaults true. Shared identities use an optional guild-unique alias or collision-safe legacy per-project command namespace; private BYOB identities use top-level commands and retain only explicitly owned command IDs. The platform registers after a verified installation; manifest support does not itself install/register anything. migrations.json contains consecutive numbered additive SQL migrations {version,statements}; never rewrite existing migrations or request destructive data changes. Code rollback is not data rollback. Persisted live state survives code releases. Automated test_bot checks use isolated disposable databases. Manual playground messages retain separate per-project test data until an explicit confirmed reset. Always test changes with test_bot. ${publisher ? "Publish tested changes only through the scoped camel_publish_bot tool." : "Do not deploy from this unapproved build request."} Never ask for tokens, embed secrets, or invent successful test results. Explain bounded unsupported features. Do not delegate.`,
            tools: {
              ...(publisher
                ? {
                    camel_publish_bot: tool({
                      description:
                        "Publish this project's passing immutable source package through the trusted platform. Use hash and sourceRelease.packageHash from test_bot. One successful activation per authorized build. Never specify another project or Discord destination.",
                      input: schema.Object(
                        {
                          testedSourceHash: schema.String({
                            pattern: "^[a-f0-9]{64}$",
                          }),
                          testedPackageHash: schema.String({
                            pattern: "^[a-f0-9]{64}$",
                          }),
                        },
                        { additionalProperties: false },
                      ),
                      timeoutMs: 60000,
                      executionMode: "sequential",
                      execute: async (input, context) => {
                        assertOpen();
                        if (!running)
                          throw Error(
                            "Builder publish is outside the authorized model run",
                          );
                        context.signal.throwIfAborted();
                        if (!this.source || !bot.workspace)
                          throw Error(
                            "Source-backed builder required for agent publishing",
                          );
                        this.source.authorize(bot, context.identity);
                        return publisher.call(
                          input,
                          context.idempotencyKey,
                          AbortSignal.any([
                            context.signal,
                            cancellation.signal,
                          ]),
                          () => {
                            assertOpen();
                            if (!running)
                              throw Error("Builder publish run has ended");
                            this.source!.authorize(bot, context.identity);
                          },
                        );
                      },
                    }),
                  }
                : {}),
              ...(!bot.workspace
                ? {
                    read_files: tool({
                      description: "Read this bot project",
                      input: schema.Object({}),
                      execute: () => {
                        assertOpen();
                        return bot.files;
                      },
                    }),
                    write_files: tool({
                      description: "Replace persistent bot project files",
                      input: schema.Object({
                        files: schema.Record(schema.String(), schema.String()),
                      }),
                      execute: ({ files }) => {
                        assertOpen();
                        bot.files = validateFiles(files);
                        delete bot.test;
                        bot.messages.push({
                          role: "tool",
                          text:
                            "write_files · " + Object.keys(files).join(", "),
                          at: new Date().toISOString(),
                        });
                        this.store.save(bot);
                        return { saved: true };
                      },
                    }),
                  }
                : {
                    prepare_project: tool({
                      description:
                        "Freeze the current source project into a server-private export; return its small reference.",
                      input: schema.Object({}, { additionalProperties: false }),
                      execute: async (_input, context) => {
                        assertOpen();
                        if (!this.source)
                          throw Error("Source workspace unavailable");
                        return this.source.prepareTool(
                          bot,
                          context.idempotencyKey,
                          context.identity,
                          context.signal,
                        );
                      },
                    }),
                    import_project: tool({
                      description:
                        "Import only the reference returned by prepare_project; return an immutable release.",
                      input: schema.Object(
                        {
                          projectId: schema.String({ maxLength: 80 }),
                          snapshotId: schema.String({ maxLength: 120 }),
                          expectedManifestHash: schema.String({
                            pattern: "^[a-f0-9]{64}$",
                          }),
                        },
                        { additionalProperties: false },
                      ),
                      execute: async (ref, context) => {
                        assertOpen();
                        if (!this.source)
                          throw Error("Source workspace unavailable");
                        return this.source.importTool(
                          bot,
                          ref,
                          context.idempotencyKey,
                          context.identity,
                          context.signal,
                        );
                      },
                    }),
                  }),
              test_bot: tool({
                description:
                  "Run mention and state contract tests against saved source",
                input: schema.Object({}),
                execute: async (_input, context) => {
                  assertOpen();
                  if (bot.workspace) {
                    if (!this.source)
                      throw Error("Source workspace unavailable");
                    this.source.authorize(bot, context.identity);
                    await this.source.capture(
                      bot,
                      "tool-test-" + context.idempotencyKey,
                      context.signal,
                    );
                  }
                  const report = await this.rehearse(bot);
                  assertOpen();
                  bot.test = {
                    ...report,
                    ...(bot.sourceRelease
                      ? { sourceRelease: structuredClone(bot.sourceRelease) }
                      : {}),
                  };
                  this.store.save(bot);
                  return bot.test;
                },
              }),
            },
          }),
        "Builder provider configuration failed",
      );
      // Upsert mounts apply at creation; existing agents need the SDK's explicit
      // replacement API. Verify the actual full mount set before any model run.
      try {
        await verifyBuilderSourceMounts(this.agents.runtime, agent.id, mounts);
      } catch {
        throw Error(
          "Builder source mounts could not be verified; no build started",
        );
      }
      if (bot.workspace) {
        if (!this.source) throw Error("Source workspace unavailable");
        await this.source.bindAgent(
          bot,
          agent.id,
          (
            await provider(
              () => this.agents!.runtime.me(),
              "Builder provider identity failed",
            )
          ).tenant,
        );
      }
      assertOpen();
      beforeRun(); // Reserve spend only after verified mounts and persisted ownership.
      running = true;
      const run = await provider(
        () =>
          agent!.run(text, {
            user: bot.owner,
            idempotencyKey: operationId,
            spendLimit: { usd: 0.25 },
            signal: AbortSignal.any([
              AbortSignal.timeout(100000),
              cancellation.signal,
            ]),
            throwOnError: false,
          }),
        "Builder provider run failed",
      );
      running = false;
      // Trusted provider result only, including failed or later-cancelled runs.
      // Missing cost is not a zero-cost receipt and does not release reservations.
      this.store.recordModelUsage(bot, operationId, run);
      assertOpen();
      if (run.status !== "completed")
        throw new Error(
          "Builder stopped: " +
            (/^[A-Za-z0-9_-]{1,80}$/.test(run.error?.code || "")
              ? run.error!.code
              : run.status),
        );
      if (bot.workspace)
        await this.source!.capture(bot, "build-result-" + operationId);
      bot.messages.push({
        role: "assistant",
        text: run.text.slice(0, 12000),
        at: new Date().toISOString(),
      });
      this.store.save(bot);
    } finally {
      running = false;
      open = false;
      if (this.cancellations.get(bot.id) === cancellation)
        this.cancellations.delete(bot.id);
      await agent?.abort().catch(() => {});
      if (agent)
        await provider(
          () => agent!.close(),
          "Builder connection cleanup failed",
        );
    }
  }
  async close() {
    if (this.agents)
      await provider(
        () => this.agents!.close(),
        "Builder connection cleanup failed",
      );
  }
}
