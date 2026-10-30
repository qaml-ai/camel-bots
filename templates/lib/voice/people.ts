// Who asked, for the memory tools. From a text chat, camel says (`call.user`). From a call it doesn't (a voice tool
// call has no user or channel), so the voice passes the name that follows "asked by" in camel's request, and it is
// matched, whole, to the people who spoke in this server's call lately. One match, or nobody: never a guess, so a
// note can only ever be about the person asking.
import type { Ctx, ToolCall } from "camel-bots";
import { IN_CALL_MS } from "./config.ts";
import { recentSpeakers } from "./store.ts";

/** A name (or a note's words) as compared: case, accents and extra spaces aside ("Zoë " is "zoe"). */
export const nameKey = (name: string) => name.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

/** Whether a tool call comes from a voice call (camel's agent conversation "voice-<server>"), not a text chat. */
export const fromCall = (call: ToolCall) => call.agent.key.startsWith("voice-");

export async function whoAsked(ctx: Ctx, guild: string, call: ToolCall, asker: unknown): Promise<{ id: string; name: string } | null> {
  if (call.user) return call.user;
  const wanted = typeof asker === "string" ? nameKey(asker) : "";
  if (!wanted) return null;
  const found = (await recentSpeakers(ctx, guild, Date.now() - IN_CALL_MS)).filter(person => nameKey(person.name) === wanted);
  return found.length === 1 ? { id: found[0]!.user_id, name: found[0]!.name } : null;
}
