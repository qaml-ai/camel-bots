// say(): the character tells a channel something in its own words, streamed there: staff's `chat say`, the starter,
// and other modules' events through this module's listeners (welcome's welcome:welcomed). It counts as a reply. The
// answers: "sent"; "queued" (a turn was running there: it goes with the next one); "quiet" (a quiet or quieted
// channel); "resting" (out of replies here or out of AI, with `until` when known); "refused" (camel couldn't post
// there, in its words). A custom feature that wants it to speak (a daily good morning) calls this from a timer here.
import type { Ctx } from "camel-bots";
import type { CharacterCore } from "./settings.ts";
import { countServer, dailyCap, giveReply, loadConvo, nextMidnight, ownEvent } from "./store.ts";
import { answer, restSaid, restingUntil, type Kind, type Place, type Sent } from "./converse.ts";

export type Said = { result: Sent["result"] | "quiet"; text?: string; until?: number };

export async function say(ctx: Ctx, core: CharacterCore, input: { guild: string; channel: string; prompt: string; kind: Kind; own?: boolean }): Promise<Said> {
  const { guild, channel } = input;
  const own = input.own ?? ownEvent(core, guild);
  const now = Date.now();
  const settings = await core.settings(guild);
  if (settings.quietChannels.includes(channel)) return { result: "quiet" };
  const convo = await loadConvo(ctx, guild, `c:${channel}`, channel);
  if ((convo.quiet_until ?? 0) > now) return { result: "quiet" };
  if (await restingUntil(ctx, now)) {
    const { back } = await restSaid(ctx, now);
    return { result: "resting", ...(back ? { until: back } : {}) };
  }
  const server = await countServer(ctx, guild, now, 1, 0);
  if (server.replies > dailyCap(ctx, settings, own)) {
    await giveReply(ctx, guild, now);
    return { result: "resting", until: nextMidnight(now) };
  }
  // Its failures are the caller's to show (staff's private answer, the starter's /settings problem), not the channel's.
  const place: Place = { guild, convo, settings, tell: async () => {} };
  // The prompt is a ⟦bot⟧ line: what it fills in from people (staff's words, names) is clean()ed by the caller.
  const heard = { id: null, user: null, text: input.prompt, images: [], audio: [], flags: null, at: now };
  const said = await answer(ctx, core, place, heard, { channel }, input.kind);
  if (said.result === "refused" || said.result === "resting") await giveReply(ctx, guild, now);
  return said;
}
