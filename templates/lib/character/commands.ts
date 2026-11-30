// Commands: `memories` for everyone (no group, so an own app can show it in DMs when enabled), and staff's `chat` group, which
// Discord shows only to those with Manage Messages (`requires`).
import type { Command, CommandEvent, Ctx } from "camel-bots";
import { fillTemplate, privately, timestamp } from "../core/index.ts";
import { BOT, SAY } from "./copy.ts";
import { MEMORIES_IN_DMS } from "./config.ts";
import type { CharacterCore } from "./settings.ts";
import { loadConvo, saveConvo } from "./store.ts";
import { clean } from "./turn.ts";
import { restSaid } from "./converse.ts";
import { say } from "./say.ts";
import { QUIET_FOR, introCard, memoriesCard, startOver } from "./cards.ts";
import { sendLine } from "./reply.ts";

const staff: Pick<Command, "group" | "requires" | "ephemeral"> = { group: "chat", requires: ["manageMessages"], ephemeral: true };

export const COMMANDS: Command[] = [
  { name: "memories", description: "See and clear what I remember about you", ephemeral: true, ...(MEMORIES_IN_DMS ? { dms: true } : {}) },
  { name: "restart", description: "Start this channel's conversation over", ...staff },
  {
    name: "quiet", description: "Keep me out of this channel's conversations for a while", ...staff,
    options: [{
      name: "for", description: "How long", type: "string", required: true,
      choices: [{ name: "1 hour", value: "1h" }, { name: "8 hours", value: "8h" }, { name: "1 day", value: "1d" }, { name: "Join in again now", value: "now" }],
    }],
  },
  { name: "say", description: "Have me tell this channel something, in my own words", ...staff, options: [{ name: "what", description: "What to tell them", type: "string", required: true }] },
  { name: "intro", description: "Post a card here that introduces me", ...staff },
];

export async function command(event: CommandEvent, ctx: Ctx, core: CharacterCore): Promise<void> {
  if (event.name === "memories") {
    const message = await memoriesCard(ctx, core, event.guild ?? "", event.user.id);
    await sendLine(event.guild ?? "", () => ctx.reply(message));
    return;
  }
  const guild = event.guild;
  if (!guild) {
    await sendLine("", () => ctx.reply(privately(SAY.serverOnly)));
    return;
  }
  const answer = (text: string) => ctx.reply(privately(text));
  const channel = event.channel;
  if (event.name === "restart") {
    await startOver(ctx, guild, `c:${channel}`, channel);
    await answer(SAY.restarted);
  } else if (event.name === "quiet") {
    const choice = QUIET_FOR[String(event.options.for)];
    const convo = await loadConvo(ctx, guild, `c:${channel}`, channel);
    convo.quiet_until = choice ? Date.now() + choice.ms : null;
    // "Join in again now" lifts a member's hush too.
    if (!choice) convo.hush_until = null;
    await saveConvo(ctx, convo);
    await answer(choice ? fillTemplate(SAY.quieted, { for: choice.words }) : SAY.unquieted);
  } else if (event.name === "say") {
    const what = clean(String(event.options.what ?? ""), 500);
    const said = await say(ctx, core, { guild, channel, prompt: fillTemplate(BOT.staffSay, { what }), kind: "say", own: true });
    if (said.result === "sent") await answer(SAY.saying);
    else if (said.result === "queued") await answer(SAY.sayQueued);
    else if (said.result === "resting") await answer(said.until
      ? fillTemplate(SAY.sayResting, { time: timestamp(said.until) })
      : fillTemplate(SAY.sayOutOfAi, { said: (await restSaid(ctx, Date.now())).said }));
    else if (said.result === "quiet") await answer(SAY.sayQuiet);
    else await answer(SAY.sayRefused);
  } else if (event.name === "intro") {
    const settings = await core.settings(guild);
    const posted = await core.post({ guild, channel, purpose: "intro" }, introCard(settings.chatChannels.includes(channel), settings.pictures));
    await answer(posted.ok ? SAY.introPosted : posted.text);
  }
}
