// Counting: a channel where members count up together, one number a message, taking turns. Saves soften a slip, ties
// aren't mistakes, and before calling one the bot reads back once (it may have missed, lost or misread a number).
// `count stats` shows the count and top counters; `count restore` fixes it. README.md says what to change where.
import type { Command, Ctx } from "camel-bots";
import { card, channelMention, defineModule, escapeMarkdown, privately, timestamp } from "../core/index.ts";
import { COPY } from "./copy.ts";
import { introText, onCountingMessage } from "./count.ts";
import { nextNumber } from "./rules.ts";
import { SETTINGS, type CountingCore } from "./settings.ts";
import { MIGRATIONS, findChannel, getChannel, saveChannel, topCounters } from "./store.ts";

const COMMANDS: Command[] = [
  { name: "stats", group: "count", description: "The count, best run and top counters" },
  {
    name: "restore", group: "count", description: "Set where the count is", requires: ["manageServer"], ephemeral: true,
    options: [{ name: "number", description: "The last number counted", type: "integer", required: true }],
  },
];
const RESTORE_MAX = 10_000_000;
const INTRO_TRIES = 6;
const INTRO_AGAIN_MS = 30_000;

/** How counting works, posted in the channel; Discord saying "slow down" posts it again soon. */
async function postIntro(ctx: Ctx, core: CountingCore, guild: string, channel: string, tries: number): Promise<void> {
  const settings = await core.settings(guild);
  const row = await getChannel(ctx, guild, channel);
  const posted = await core.post({ guild, channel, purpose: "counting-intro" }, card({ title: COPY.intro.title, text: introText(settings, row.current) }));
  if (!posted.ok && posted.problem === "busy" && tries < INTRO_TRIES) await core.timers.set({ guild, kind: "intro", key: channel, when: INTRO_AGAIN_MS, data: { tries: tries + 1 } });
}
const TOP = 10;

async function statsCard(ctx: Parameters<typeof findChannel>[0], core: CountingCore, guild: string) {
  const channel = (await core.settings(guild)).channel;
  if (!channel) return card({ title: COPY.statsTitle, text: COPY.off });
  const row = await findChannel(ctx, guild, channel);
  if (!row || row.best === 0) return card({ title: COPY.statsTitle, text: COPY.nobodyYet(channelMention(channel), nextNumber(0)) });
  const settings = await core.settings(guild);
  const top = await topCounters(ctx, guild, TOP);
  return card({
    title: COPY.statsTitle,
    text: [
      COPY.statsAt(channelMention(channel), row.current, row.best, timestamp(row.best_at)),
      settings.saves && settings.onMistake === "reset" ? COPY.statsSaves(row.saves) : "",
      top.length ? [COPY.topTitle, ...top.map((member, index) => COPY.topLine(index + 1, escapeMarkdown(member.name), member.counts))].join("\n") : "",
    ],
  });
}

export default defineModule({
  id: "counting",
  title: "Counting",
  description: "A counting channel: take turns, saves, ties and missed or deleted numbers handled, records and top counters.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  // `history`: the look-back reads the counting channel's last messages before calling a mistake.
  manifest: { history: true, commands: COMMANDS },

  async message(event, ctx, core) {
    // Only the counting channel, and only people: everything else costs nothing (the settings are read already).
    if (!event.guild || event.message.fromBot || event.message.forOtherBot) return;
    const settings = await core.settings(event.guild);
    if (event.channel !== settings.channel) return;
    await onCountingMessage(event, ctx, core, settings);
  },

  async command(event, ctx, core) {
    const guild = event.guild;
    if (!guild) return ctx.reply(privately(COPY.inServers));
    if (event.name === "stats") return ctx.reply(await statsCard(ctx, core, guild));
    if (event.name === "restore") {
      const number = Number(event.options.number);
      const channel = (await core.settings(guild)).channel;
      if (!channel) return ctx.reply(privately(COPY.restoreNoChannel));
      if (!Number.isInteger(number) || number < 0 || number > RESTORE_MAX) return ctx.reply(privately(COPY.restoreRange));
      const row = await getChannel(ctx, guild, channel);
      // Anyone may count next: nobody is "the last counter" after a fix.
      await saveChannel(ctx, guild, channel, {
        ...row, current: number, last_user_id: "", last_name: "", last_message_id: "", guard_id: "", last_at: event.at,
        best: Math.max(row.best, number), best_at: number > row.best ? event.at : row.best_at, beaten: number >= row.best ? 1 : 0,
      });
      return ctx.reply(privately(COPY.restored(channelMention(channel), number, nextNumber(number))));
    }
  },

  // A new counting channel: say how it works there (its sentences follow the settings) and where the count is.
  async settingsChanged(guild, changed, ctx, core) {
    if (!changed.includes("channel")) return;
    const settings = await core.settings(guild);
    if (settings.channel) await postIntro(ctx, core, guild, settings.channel, 0);
  },

  // The intro Discord said "slow down" to, posted again (up to INTRO_TRIES times) if the channel is still the one.
  async timer(timer, ctx, core) {
    if (timer.kind !== "intro" || (await core.settings(timer.guild)).channel !== timer.key) return;
    await postIntro(ctx, core, timer.guild, timer.key, Number((timer.data as { tries?: number } | null)?.tries ?? INTRO_TRIES));
  },

  async panelText(guild, ctx, core) {
    const channel = (await core.settings(guild)).channel;
    if (!channel) return COPY.panelOff;
    const row = await findChannel(ctx, guild, channel);
    return COPY.panelOn(channelMention(channel), row?.current ?? 0, row?.best ?? 0);
  },
});
