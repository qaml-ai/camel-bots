// A counter: `/counter add [amount]` and `/counter show`, a button that adds one, a reply when mentioned (written by
// ctx.ai), and a daily post of the count in the channel it was last used in.
// Release it with: node --experimental-strip-types scripts/release.ts examples/counter-bot --bot counter ...

export const manifest = {
  commands: [
    { name: "add", description: "Add to the counter", options: [{ name: "amount", description: "How much (default 1)", type: "integer" as const }] },
    { name: "show", description: "Show the counter" },
  ],
  schedules: [{ name: "daily", every: "0 9 * * *" }],
};

type Ctx = any;

async function add(ctx: Ctx, amount: number): Promise<number> {
  await ctx.sql.exec("create table if not exists counter (id integer primary key check (id = 1), value integer not null)");
  await ctx.sql.exec("insert into counter (id, value) values (1, ?) on conflict (id) do update set value = value + excluded.value", amount);
  return current(ctx);
}

async function current(ctx: Ctx): Promise<number> {
  const exists = await ctx.sql.query("select 1 from sqlite_schema where name = 'counter'");
  if (!exists.length) return 0;
  const [row] = await ctx.sql.query("select value from counter where id = 1");
  return row?.value ?? 0;
}

const view = (count: number) => ({
  content: `The count is **${count}**.`,
  components: [{ type: "row" as const, components: [{ type: "button" as const, customId: "add-one", label: "+1", style: "primary" as const }] }],
});

export default {
  async command(event: { name: string; options: { amount?: number }; channel: string }, ctx: Ctx) {
    await ctx.kv.set("channel", event.channel);
    if (event.name === "add") return ctx.reply(view(await add(ctx, event.options.amount ?? 1)));
    if (event.name === "show") return ctx.reply(view(await current(ctx)));
  },

  async interaction(event: { customId: string; message?: { id: string } }, ctx: Ctx) {
    if (event.customId !== "add-one" || !event.message) return;
    await ctx.discord.edit(event.message.id, view(await add(ctx, 1)));
  },

  async message(event: { message: { content: string; mentionsBot: boolean }; user: { name: string } }, ctx: Ctx) {
    if (!event.message.mentionsBot) return;
    const count = await current(ctx);
    const { text } = await ctx.ai({
      system: `You are Counter, a cheerful Discord bot that keeps a count (now ${count}). Answer in one or two short sentences.`,
      prompt: `${event.user.name} says: ${event.message.content}`,
    });
    await ctx.reply(text || `The count is ${count}.`);
  },

  async schedule(event: { name: string }, ctx: Ctx) {
    const channel = await ctx.kv.get("channel");
    if (event.name === "daily" && channel) await ctx.discord.send(channel, `Daily count: **${await current(ctx)}**.`);
  },
};
