/**
 * A smoke test of the Discord edge against a real test guild. Not run in CI. Needs:
 *   DISCORD_TOKEN            the camel app's bot token
 *   DISCORD_APPLICATION_ID   the app's id
 *   DISCORD_TEST_GUILD       a guild the app is installed in
 *   DISCORD_TEST_CHANNEL     a text channel there the bot can see and write to
 *   DISCORD_PUBLIC_KEY       optional: also serve the interactions endpoint on PORT (default 8787), for a tunnel
 *                            pointed at by the app's Interactions Endpoint URL
 *
 *   node --experimental-strip-types scripts/discord-smoke.ts
 *
 * It registers a `/smoke` command, sends, edits and reacts to a message with a button, connects the gateway and waits
 * for "smoke hi" in the channel, then removes the command. Secrets are never printed.
 *
 * Use a guild with no other camel bots: registration makes the guild's commands match this script's in-memory
 * directory, which only knows the smoke bot, so it would delete other bots' commands there.
 */

import { createServer } from "node:http";
import type { CommandEvent, InteractionEvent, MessageEvent, ScheduleEvent } from "../src/types.ts";
import { EDGE_INTENTS } from "../src/discord/api.ts";
import { CommandRegistrar } from "../src/discord/commands.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { Gateway, gatewayHandler } from "../src/discord/gateway.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { DiscordBotHost, SendLimiter } from "../src/discord/host.ts";
import { nodeListener } from "../src/discord/http.ts";
import { installUrl } from "../src/discord/install.ts";
import { createInteractionHandler } from "../src/discord/interactions.ts";
import { DiscordRest } from "../src/discord/rest.ts";

function env(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`missing ${name}`);
    process.exit(2);
  }
  return value;
}

const token = env("DISCORD_TOKEN");
const app = env("DISCORD_APPLICATION_ID");
const guild = env("DISCORD_TEST_GUILD");
const channel = env("DISCORD_TEST_CHANNEL");
const publicKey = process.env.DISCORD_PUBLIC_KEY;

const step = (s: string) => console.log(`\n== ${s}`);
const rest = new DiscordRest({ token });
const limiter = new SendLimiter();
const directory = new MemoryBotDirectory();
await directory.upsertBot({ id: "smoke", name: "smoke", description: "camel-bots smoke test", prefix: "s!" });
await directory.bind("smoke", guild, [channel]);
await directory.setManifest("smoke", {
  commands: [
    { name: "ping", description: "Answer with pong" },
    { name: "roll", description: "Roll a die", options: [{ name: "sides", description: "Sides", type: "integer", required: true, choices: [{ name: "d6", value: 6 }, { name: "d20", value: 20 }] }] },
    { name: "whisper", description: "Answer privately", ephemeral: true },
    { name: "form", description: "Open a form", modal: { title: "Smoke form", fields: [{ id: "text", label: "Say something", style: "paragraph" }] } },
  ],
});
const registrar = new CommandRegistrar({ rest, applicationId: app, directory });
const threads = new ThreadMap({ rest });

let gateway: Gateway | null = null;
let server: ReturnType<typeof createServer> | null = null;
try {
  step("identity");
  const me = await rest.get<{ id: string; username: string }>("/users/@me");
  console.log(`bot user ${me.username} (${me.id})`);
  console.log("install URL:", installUrl({ clientId: app, redirectUri: "https://example.invalid/installed", state: "smoke-test-state-0123456789" }));

  step("register commands (twice: the second must be a no-op)");
  console.log(await registrar.syncGuild(guild));
  const again = await registrar.syncGuild(guild);
  console.log(again);
  if (again.created.length || again.updated.length || again.deleted.length) throw new Error("re-registration wasn't a no-op");

  step("send, edit, react");
  const schedule: ScheduleEvent = { kind: "schedule", bot: "smoke", name: "smoke", guild: null, channel: null, user: null, at: Date.now(), scheduledAt: Date.now(), firedAt: Date.now() };
  const host = new DiscordBotHost({ rest, applicationId: app, directory, limiter, event: schedule });
  const { id } = await host.send(channel, {
    content: "camel-bots smoke test",
    embeds: [{ title: "Smoke", description: "Validated and namespaced", color: 0x22c55e }],
    components: [{ type: "row", components: [{ type: "button", customId: "press", label: "Press" }, { type: "button", label: "Docs", url: "https://discord.com/developers/docs" }] }],
  });
  await host.edit(channel, id, { content: "camel-bots smoke test (edited)" });
  await host.react(channel, id, "✅");
  console.log(`message ${id} sent, edited and reacted to`);

  if (publicKey) {
    step("interactions endpoint");
    const handler = createInteractionHandler({
      publicKey,
      applicationId: app,
      directory,
      rest,
      dispatch: async (event: CommandEvent | InteractionEvent) => {
        console.log("interaction event:", event.kind, event.kind === "command" ? event.name : event.customId);
        const h = new DiscordBotHost({ rest, applicationId: app, directory, limiter, event, threads });
        const text = event.kind === "command" ? `pong (${JSON.stringify(event.options)})` : event.fields ? `form: ${JSON.stringify(event.fields)}` : "pressed";
        await h.reply(event, event.kind === "interaction" && !event.fields ? { content: text, ephemeral: true } : text);
        await h.finalize({ ok: true });
      },
    });
    const port = Number(process.env.PORT ?? 8787);
    server = createServer(nodeListener(handler)).listen(port);
    console.log(`listening on :${port}; point the app's Interactions Endpoint URL here through a tunnel, then use /smoke ping and the button`);
  }

  step("gateway: say \"smoke hi\" in the channel (or a thread of it) within 60 s");
  const seen = new Promise<MessageEvent>((resolve) => {
    gateway = new Gateway({ token, intents: EDGE_INTENTS, rest, totalShards: 1 });
    gateway.on("fatal", (code: number) => console.error(`gateway closed fatally (${code}); is the Message Content intent enabled for the app?`));
    gateway.on(
      "dispatch",
      gatewayHandler({
        directory,
        threads,
        dispatch: (event) => {
          if (event.bot === "smoke") resolve(event as MessageEvent);
        },
      }),
    );
  });
  await gateway!.start();
  const event = await Promise.race([seen, new Promise<null>((r) => setTimeout(r, 60_000, null))]);
  if (!event) throw new Error("no routed message within 60 s");
  console.log(`routed: "${event.message.content}" from ${event.user.name} (mentionsBot=${event.message.mentionsBot})`);
  const reply = new DiscordBotHost({ rest, applicationId: app, directory, limiter, event, threads });
  await reply.reply(event, "hi from the smoke test");

  if (server) {
    console.log("interactions: try /smoke ping, /smoke whisper, /smoke form and the Press button now; waiting 60 s");
    await new Promise((r) => setTimeout(r, 60_000));
  }
  step("ok");
} finally {
  step("clean up");
  (gateway as Gateway | null)?.stop();
  server?.close();
  await directory.unbind("smoke", guild);
  console.log(await registrar.syncGuild(guild).catch((e) => String(e)));
}
