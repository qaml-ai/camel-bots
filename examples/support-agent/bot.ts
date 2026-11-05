// A support agent (docs/agents.md): a camelRun agent per channel that answers questions about Acme's orders with a
// lookup tool over the bot's own database and web search. Its answers stream into Discord: a reply to a message in its
// channel (a voice message too), or the response to `/support ask`. `/support reset` starts the channel's conversation over.
import type { Bot, Manifest, Tools } from "camel-bots";

export const manifest = {
  commands: [
    { name: "ask", description: "Ask the support agent", options: [{ name: "question", description: "Your question", type: "string", required: true }] },
    { name: "reset", description: "Start this channel's conversation over" },
  ],
  agents: {
    support: {
      instructions: [
        "You are Acme's support agent. Acme sells mechanical keyboards.",
        "Look an order up with lookup_order before you say anything about it; order numbers look like A-1001.",
        "For questions about keyboards in general, search the web and say where an answer comes from.",
        "Never promise refunds: say a person will follow up.",
      ].join("\n"),
      builtins: ["web"],
      tools: ["lookup_order"],
      limits: { maxSeconds: 300 },
    },
  },
} satisfies Manifest;

const ORDERS = [
  { id: "A-1001", item: "Corne keyboard kit", status: "shipped", eta: "2026-10-12" },
  { id: "A-1002", item: "Box Jade switches (90)", status: "processing", eta: "2026-10-20" },
  { id: "A-1003", item: "Walnut wrist rest", status: "delivered", eta: null },
];

export const tools = {
  lookup_order: {
    description: "Find one of Acme's orders by its number (like A-1001): what it is, its status, and when it should arrive",
    input: { type: "object", properties: { order: { type: "string", description: "The order number" } }, required: ["order"] },
    timeoutMs: 10_000,
    working: "📦 looking up the order",
    async run(args: { order: string }, ctx) {
      await ctx.sql.exec("create table if not exists orders (id text primary key not null, item text not null, status text not null, eta text)");
      for (const order of ORDERS) await ctx.sql.exec("insert or ignore into orders values (?, ?, ?, ?)", order.id, order.item, order.status, order.eta);
      const [row] = await ctx.sql.query<{ id: string; item: string; status: string; eta: string | null }>("select * from orders where id = ?", args.order.trim().toUpperCase());
      return row ?? { error: `There is no order ${args.order}` };
    },
  },
} satisfies Tools;

export default {
  async message(event, ctx) {
    // A voice message's recording goes along: camelRun transcribes it, and the agent reads what was said.
    const audio = event.message.attachments?.filter(file => file.voice);
    await ctx.agent(event.channel).send(event.message.content, { stream: true, audio });
  },
  async command(event, ctx) {
    if (event.name === "reset") {
      await ctx.agent(event.channel).reset();
      await ctx.reply("Started over: I've forgotten this channel's conversation.");
      return;
    }
    await ctx.agent(event.channel).send(String(event.options.question), { stream: true });
  },
  // Each turn as it ended, for the owner's records.
  async agent(event, ctx) {
    await ctx.sql.exec("create table if not exists turns (turn text primary key not null, channel text, phase text not null, stopped text, error text)");
    await ctx.sql.exec("insert into turns values (?, ?, ?, ?, ?)", event.turn, event.channel, event.phase, event.stopped ?? null, event.error?.code ?? null);
  },
} satisfies Bot;
