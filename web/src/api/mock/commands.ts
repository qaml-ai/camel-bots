import type { CommandModal, CommandSpec, OutgoingMessage, PreviewAction } from "../types";

/** What the mock bots can do: each command's spec, its source snippet, and how it answers in the preview. */

export interface RunContext {
  user: { id: string; name: string };
  botName: string;
  options: Record<string, string | number | boolean>;
  /** A select's chosen values. */
  values?: string[];
  /** The bot's test data (per bot, survives until "Reset test data"). */
  data: Record<string, number | string>;
  log(level: "info" | "warn" | "error", message: string): void;
}
export type Run = (ctx: RunContext) => PreviewAction[];

export interface CommandDef {
  spec: CommandSpec;
  source: string;
  run: Run;
}

const reply = (message: OutgoingMessage | string): PreviewAction => ({ type: "reply", message: typeof message === "string" ? { content: message } : message });

/** A square picture to show in the mock, without the network: an emoji on a color. */
const art = (emoji: string, color: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" fill="${color}"/><text x="40" y="54" font-size="40" text-anchor="middle">${emoji}</text></svg>`)}`;

const TRIVIA = [
  { q: "Which planet has the most moons?", answers: ["Jupiter", "Saturn", "Neptune"], correct: 1 },
  { q: "What's the only food that never spoils?", answers: ["Rice", "Honey", "Salt"], correct: 1 },
  { q: "How many hearts does an octopus have?", answers: ["One", "Two", "Three"], correct: 2 },
];

export const COMMANDS: Record<string, CommandDef> = {
  roll: {
    spec: {
      name: "roll",
      description: "Roll some dice",
      options: [
        { name: "sides", description: "How many sides (default 20)", type: "integer" },
        { name: "count", description: "How many dice (default 1)", type: "integer" },
      ],
    },
    source: `  if (event.name === "roll") {
    const sides = event.options.sides ?? 20;
    const rolls = rollDice(sides, event.options.count ?? 1);
    await ctx.kv.set(\`rolls:\${event.user.id}\`, rolls.length);
    return ctx.reply({
      content: \`🎲 **\${event.user.name}** rolled \${rolls.join(" + ")}\`,
      components: [{ type: "row", components: [{ type: "button", customId: \`roll:\${sides}\`, label: "Roll again" }] }],
    });
  }`,
    run(ctx) {
      const sides = Number(ctx.options.sides ?? 20);
      const count = Math.min(Number(ctx.options.count ?? 1), 10);
      if (sides < 1) throw new TypeError("Cannot read properties of undefined (reading 'length')");
      const rolls = Array.from({ length: count }, () => 1 + Math.floor(Math.random() * sides));
      ctx.data.rolls = Number(ctx.data.rolls ?? 0) + count;
      ctx.data.best = Math.max(Number(ctx.data.best ?? 0), ...rolls);
      ctx.log("info", `rolled d${sides} x${count}: ${rolls.join(", ")}`);
      const total = rolls.reduce((sum, value) => sum + value, 0);
      return [reply({
        content: `🎲 **${ctx.user.name}** rolled ${count > 1 ? `${rolls.join(" + ")} = **${total}**` : `a d${sides}: **${total}**`}${total === sides && count === 1 ? " — natural max! ✨" : ""}`,
        components: [{ type: "row", components: [{ type: "button", customId: `roll:${sides}`, label: "Roll again", emoji: "🎲", style: "primary" }] }],
      })];
    },
  },
  stats: {
    spec: { name: "stats", description: "Your rolling stats" },
    source: `  if (event.name === "stats") {
    const [row] = await ctx.sql.query("select count(*) as rolls, max(value) as best from rolls where user_id = ?", event.user.id);
    return ctx.reply({ embeds: [{ title: "Your luck", fields: [{ name: "Rolls", value: String(row.rolls), inline: true }] }], ephemeral: true });
  }`,
    run(ctx) {
      return [reply({
        ephemeral: true,
        embeds: [{
          title: `${ctx.user.name}'s luck`,
          color: 0x5865f2,
          fields: [
            { name: "Rolls", value: String(ctx.data.rolls ?? 0), inline: true },
            { name: "Best roll", value: String(ctx.data.best ?? "—"), inline: true },
          ],
          footer: { text: "Counts every roll in this server" },
        }],
      })];
    },
  },
  trivia: {
    spec: { name: "trivia", description: "Ask a trivia question" },
    source: `  if (event.name === "trivia") {
    const question = pickQuestion();
    return ctx.reply({ embeds: [{ title: question.q }], components: [answerButtons(question)] });
  }`,
    run(ctx) {
      const index = Number(ctx.data.next ?? 0) % TRIVIA.length;
      ctx.data.next = index + 1;
      const item = TRIVIA[index];
      return [reply({
        embeds: [{ title: "🧠 Trivia time", description: item.q, color: 0xf5a623, footer: { text: "First right answer gets a point" } }],
        components: [{ type: "row", components: item.answers.map((label, answer) => ({ type: "button" as const, customId: `answer:${index}:${answer}`, label, style: "secondary" as const })) }],
      })];
    },
  },
  score: {
    spec: { name: "score", description: "See your trivia points" },
    source: `  if (event.name === "score") {
    const points = (await ctx.kv.get(\`points:\${event.user.id}\`)) ?? 0;
    return ctx.reply({ content: \`You have **\${points}** points\`, ephemeral: true });
  }`,
    run: (ctx) => [reply({ content: `You have **${ctx.data.points ?? 0}** points 🏅`, ephemeral: true })],
  },
  welcome: {
    spec: { name: "welcome", description: "Welcome someone", options: [{ name: "who", description: "Who to welcome", type: "user", required: true }] },
    source: `  if (event.name === "welcome") {
    return ctx.reply({ embeds: [{ title: \`Welcome, \${event.options.who}!\`, description: "Grab a role in #roles and say hi 👋" }] });
  }`,
    run: (ctx) => [reply({
      embeds: [{ title: `Welcome, ${String(ctx.options.who ?? "friend")}! 👋`, description: "We're glad you're here. Grab a role in **#roles** and say hi in **#general**.", color: 0x57f287 }],
    })],
  },
  rules: {
    spec: { name: "rules", description: "Show the server rules" },
    source: `  if (event.name === "rules") {
    return ctx.reply({ layout: [{ type: "container", accentColor: 0x57f287, components: [
      { type: "section", text: ["## House rules", RULES], accessory: { type: "thumbnail", url: LOGO } },
      { type: "separator" },
      { type: "row", components: [{ type: "button", customId: "rules:accept", label: "I agree", style: "success" }] },
    ] }] });
  }`,
    // A layout (Discord's Components V2): a container with its accent bar, a section with a thumbnail, a gallery, a
    // spoiler, a separator, and a button and a select inside it.
    run: () => [reply({
      layout: [
        {
          type: "container", accentColor: 0x57f287, components: [
            { type: "section", text: ["## House rules", "1. Be kind\n2. No spam\n3. Keep it in the right channel\n4. Have fun"], accessory: { type: "thumbnail", url: art("📜", "#57f287"), description: "Rules" } },
            { type: "separator" },
            { type: "gallery", items: [{ url: art("🎲", "#5865f2"), description: "Game night" }, { url: art("📚", "#eb459e"), description: "Book club", spoiler: true }] },
            { type: "separator", spacing: "large", divider: false },
            { type: "row", components: [{ type: "button", customId: "rules:accept", label: "I agree", style: "success", emoji: "✅" }] },
            { type: "row", components: [{ type: "select", customId: "rules:role", placeholder: "Pick your roles", options: [{ label: "Gamer", value: "gamer" }, { label: "Reader", value: "reader" }] }] },
          ],
        },
        { type: "text", content: "-# Questions? Ask a moderator." },
        // A button that opens the manifest's form, and a select of the server's roles.
        { type: "row", components: [{ type: "button", customId: "rules:apply", label: "Apply to be a mod", style: "secondary", modal: "apply" }] },
        { type: "row", components: [{ type: "roleSelect", customId: "rules:pick", placeholder: "Pick a role" }] },
      ],
    })],
  },
  poll: {
    spec: {
      name: "poll",
      description: "Start a quick poll",
      options: [
        { name: "question", description: "What to ask", type: "string", required: true },
        { name: "choices", description: "Comma-separated choices", type: "string" },
      ],
    },
    source: `  if (event.name === "poll") {
    const choices = (event.options.choices ?? "Yes, No").split(",").map(s => s.trim());
    return ctx.reply({ embeds: [{ title: event.options.question }], components: [voteButtons(choices)] });
  }`,
    run(ctx) {
      const choices = String(ctx.options.choices ?? "Yes, No").split(",").map((choice) => choice.trim()).filter(Boolean).slice(0, 5);
      return [reply({
        embeds: [{ title: `📊 ${String(ctx.options.question ?? "Quick poll")}`, description: choices.map((choice) => `**${choice}** — 0 votes`).join("\n"), color: 0xeb459e }],
        components: [{ type: "row", components: choices.map((label) => ({ type: "button" as const, customId: `vote:${label}`, label, style: "secondary" as const })) }],
      })];
    },
  },
  // A form: Discord opens it instead of running the bot; its submit is the bot's interaction (not in any kind's
  // features: tests give it to a bot).
  feedback: {
    spec: { name: "feedback", description: "Send feedback", ephemeral: true, modal: { title: "Feedback", fields: [{ id: "what", label: "What's on your mind?", style: "paragraph" }] } },
    source: `  // manifest: { name: "feedback", description: "Send feedback", ephemeral: true, modal: { title: "Feedback", fields: [{ id: "what", label: "What's on your mind?", style: "paragraph" }] } }`,
    run: () => [],
  },
  ping: {
    spec: { name: "ping", description: "Check the bot is awake" },
    source: `  if (event.name === "ping") return ctx.reply("Pong! 🏓");`,
    run: () => [reply("Pong! 🏓")],
  },
  hello: {
    spec: { name: "hello", description: "Say hi" },
    source: `  if (event.name === "hello") return ctx.reply(\`Hi \${event.user.name}! 👋\`);`,
    run: (ctx) => [reply(`Hi ${ctx.user.name}! 👋 Nice to see you.`)],
  },
  help: {
    spec: { name: "help", description: "What can this bot do?" },
    source: `  if (event.name === "help") return ctx.reply({ embeds: [helpEmbed(manifest)], ephemeral: true });`,
    run: (ctx) => [reply({ ephemeral: true, embeds: [{ title: `What ${ctx.botName} can do`, description: "Type `/` to see my commands. Mention me any time to say hi.", color: 0x5865f2 }] })],
  },
};

/** The mock bots' forms by name (the manifest's `modals`), which their buttons open. */
export const MODALS: Record<string, CommandModal> = {
  apply: {
    title: "Become a moderator",
    fields: [
      { type: "text", id: "", label: "", content: "Tell us a little about you." },
      { id: "why", label: "Why do you want to help?", style: "paragraph" },
      { id: "shift", label: "When are you around?", type: "radio", options: [{ label: "Mornings", value: "am" }, { label: "Evenings", value: "pm" }] },
      { id: "vouch", label: "Who vouches for you?", type: "userSelect", required: false },
      { id: "rules", label: "I've read the rules", type: "checkbox" },
    ],
  },
};

/** Buttons the mock bots put on their messages. */
export function runInteraction(customId: string, ctx: RunContext): PreviewAction[] {
  const [kind, a, b] = customId.split(":");
  if (kind === "roll") return COMMANDS.roll.run({ ...ctx, options: { sides: Number(a) } });
  if (kind === "answer") {
    const item = TRIVIA[Number(a) % TRIVIA.length];
    const right = Number(b) === item.correct;
    if (right) ctx.data.points = Number(ctx.data.points ?? 0) + 1;
    return [reply({ ephemeral: true, content: right ? "✅ Correct! +1 point" : `❌ Not quite — it was **${item.answers[item.correct]}**.` })];
  }
  if (kind === "rules") {
    return [reply({ ephemeral: true, layout: [{ type: "text", content: a === "accept" ? "✅ Thanks for agreeing to the rules!" : `🎭 You picked **${ctx.values?.join(", ") || "nothing"}**.` }] })];
  }
  if (kind === "vote") return [reply({ ephemeral: true, content: `🗳️ You voted for **${a}**.` })];
  return [];
}
