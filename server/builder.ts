import { Agents, schema, tool } from "@camelai/run";
import { type Bot, type Files, validateFiles, starter } from "./domain.ts";
import { testFiles } from "./sandbox.ts";
import type { Store } from "./store.ts";
export class Builder {
  private agents?: Agents;
  constructor(
    private store: Store,
    public mode: "fixture" | "camelrun",
  ) {}
  async chat(bot: Bot, text: string, operationId: string) {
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
      bot.files = starter(
        bot.name,
        quoted || "Hey {author}! You are mention #{count}.",
      );
      delete bot.test;
      bot.messages.push(
        {
          role: "tool",
          text: "write_files · bot.js, bot.json, README.md",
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
    this.agents ??= new Agents();
    let open = true;
    const assertOpen = () => {
      if (!open) throw new Error("This build session has expired");
    };
    let agent: Awaited<ReturnType<Agents["upsert"]>> | undefined;
    try {
      agent = await this.agents.upsert("discord-" + bot.id, {
        subject: bot.owner,
        name: bot.name + " builder",
        fileTools: true,
        runLimits: { maxResponses: 12, maxSeconds: 90 },
        spendLimit: { usd: 0.25 },
        instructions: `Build a Discord bot for the user. Persistent project files are authoritative via read_files/write_files. Keep your own workspace copy using file tools if useful. Only bot.js, bot.json, README.md allowed. bot.js defines synchronous function handle(event,state) returning {state,actions:[{type:'reply',text}]}. Event has id,channelId,author,text,mentioned. It runs in QuickJS with no Node, imports, async, filesystem, network or secrets. State <=8KB; max 2 replies <=1900 chars; 150ms event deadline. bot.json must have schemaVersion:1,name,description. Only schema version 1 is supported; do not invent migrations. Always test changes with test_bot. Never deploy, ask for tokens, embed secrets, or invent successful test results. Explain bounded unsupported features. Do not delegate.`,
        tools: {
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
                text: "write_files · " + Object.keys(files).join(", "),
                at: new Date().toISOString(),
              });
              this.store.save(bot);
              return { saved: true };
            },
          }),
          test_bot: tool({
            description:
              "Run mention and state contract tests against saved source",
            input: schema.Object({}),
            execute: async () => {
              assertOpen();
              const report = await testFiles(bot.files);
              assertOpen();
              bot.test = report;
              this.store.save(bot);
              return report;
            },
          }),
        },
      });
      const run = await agent.run(text, {
        user: bot.owner,
        idempotencyKey: operationId,
        spendLimit: { usd: 0.25 },
        signal: AbortSignal.timeout(100000),
        throwOnError: false,
      });
      if (run.status !== "completed")
        throw new Error("Builder stopped: " + (run.error?.code || run.status));
      bot.messages.push({
        role: "assistant",
        text: run.text.slice(0, 12000),
        at: new Date().toISOString(),
      });
      this.store.save(bot);
    } finally {
      open = false;
      await agent?.abort().catch(() => {});
      await agent?.close();
    }
  }
  async close() {
    await this.agents?.close();
  }
}
