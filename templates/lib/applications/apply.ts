// Apply, from the panel (`applications:apply:{position}`, or its select): the checks, then a private thread in the
// panel's channel with the applicant its only member, the intro and the first question. A stale panel is re-rendered
// after the click (a code change can't edit it by itself).
import type { Ctx, InteractionEvent } from "camel-bots";
import { channelMention, errorText, fitText, privately } from "../core/index.ts";
import { COPY } from "./copy.ts";
import { armDraft } from "./end.ts";
import { whyNot } from "./eligibility.ts";
import { refreshPanels } from "./panel.ts";
import type { AppsCore, AppsSettings } from "./settings.ts";
import { appsOf, deleteApp, getApp, insertApp, listPositions, nextNumber, saveApp, type Position } from "./store.ts";
import { orBusy, startThread } from "./thread.ts";
import { linkButton, messageLink, row } from "./views.ts";

export async function applyClick(event: InteractionEvent, ctx: Ctx, core: AppsCore, positionId: string): Promise<void> {
  const guild = event.guild!;
  const settings = await core.settings(guild);
  const positions = await listPositions(ctx, guild);
  const position = positions.find(found => found.id === positionId);
  const why = await whyNot(ctx, core, guild, event.user.id, position, await appsOf(ctx, guild, event.user.id), settings);
  if (why) await ctx.reply(privately(why));
  else await openApplication(event, ctx, core, position!, settings);
  await refreshPanels(ctx, core, guild, positions, settings);
}

async function openApplication(event: InteractionEvent, ctx: Ctx, core: AppsCore, position: Position, settings: AppsSettings): Promise<void> {
  const guild = event.guild!;
  const number = await nextNumber(ctx, guild);
  // Write first; a thread Discord refused leaves nothing stored.
  await insertApp(ctx, guild, { number, position_id: position.id, position_name: position.name, emoji: position.emoji, user_id: event.user.id, user_name: event.user.name, questions: position.questions });
  let thread: string;
  try {
    thread = (await ctx.discord.createThread(event.channel, { name: fitText(`${position.name} · ${event.user.name}`, 100), private: true, members: [event.user.id], autoArchive: 10080 })).id;
  } catch (error) {
    const said = fitText(errorText(error), 200);
    await deleteApp(ctx, guild, number);
    await core.problem(guild, "thread", COPY.threadProblem(channelMention(event.channel), said));
    await ctx.reply(privately(COPY.threadRefused(said)));
    return;
  }
  const app = (await getApp(ctx, guild, number))!;
  await saveApp(ctx, app, { thread_id: thread });
  await core.problem(guild, "thread", null);
  await startThread(ctx, core, app);
  await armDraft(core, app, settings);
  await orBusy(ctx.reply({ ...privately(COPY.ready(channelMention(thread))), components: [row(linkButton(messageLink(guild, thread), COPY.goToIt))] }));
}
