import { Client, GatewayIntentBits, Events } from "discord.js";
import { readFileSync, mkdirSync } from "node:fs";
import { BotState } from "./state.ts";
const source = readFileSync("/app/source/bot.js", "utf8");
mkdirSync("/data", { recursive: true });
const state = new BotState("/data/bot.sqlite");
const token = process.env.DISCORD_TOKEN,
  guild = process.env.DISCORD_GUILD_ID;
if (!token || !guild)
  throw new Error(
    "Discord connector needs server-side token and authorized guild",
  );
const deadline = Date.parse(process.env.BOT_DEADLINE || "");
if (!Number.isFinite(deadline) || deadline <= Date.now())
  throw new Error("Hosting allowance missing or expired");
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
});
let queue = Promise.resolve(),
  pending = 0,
  closing = false;
async function drain() {
  const rows = state.db
    .prepare(
      "SELECT id,channel,text FROM outbox WHERE status='pending' LIMIT 2",
    )
    .all() as { id: string; channel: string; text: string }[];
  for (const row of rows) {
    // Mark before delivery: no automatic duplicate sends after an uncertain API outcome.
    state.db
      .prepare("UPDATE outbox SET status='sending' WHERE id=?")
      .run(row.id);
    try {
      const channel = await client.channels.fetch(row.channel);
      if (
        !channel ||
        !("guildId" in channel) ||
        channel.guildId !== guild ||
        !channel.isTextBased() ||
        !("send" in channel)
      )
        throw new Error("Channel outside authorized guild");
      await channel.send({
        content: row.text,
        allowedMentions: { parse: [] },
        nonce: row.id.slice(-25),
        enforceNonce: true,
      });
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
}
client.once(Events.ClientReady, async () => {
  state.log("Discord connected · " + process.env.BOT_VERSION);
  await drain();
});
client.on(Events.MessageCreate, (message) => {
  if (closing || message.author.bot || message.guildId !== guild) return;
  if (pending >= 32) {
    state.log("Event queue full");
    return;
  }
  pending++;
  queue = queue
    .then(async () => {
      try {
        await state.event(source, {
          id: message.id,
          channelId: message.channelId,
          author: message.author.username,
          text: message.content.slice(0, 4000),
          mentioned: message.mentions.has(client.user!),
        });
        await drain();
      } catch {
        state.log("Event rejected or sandbox failed");
      }
    })
    .finally(() => {
      pending--;
    });
});
client.on(Events.Error, () => state.log("Discord connection error"));
await client.login(token);
const shutdown = () => {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(0), 5000).unref();
  void queue.finally(() => {
    client.destroy();
    state.close();
    process.exit(0);
  });
};
setTimeout(shutdown, Math.min(deadline - Date.now(), 2147483647));
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, shutdown);
