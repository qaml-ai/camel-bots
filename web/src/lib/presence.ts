import { translate as translateText } from "@/i18n";
import type { ActivityType, AppPatch, DiscordApp, PresenceStatus } from "@/api/types";

/** The status choices, as Discord's own menu names them. */
export const STATUS_LABELS: Record<PresenceStatus, string> = { online: "Online", idle: "Idle", dnd: "Do Not Disturb", invisible: "Invisible" };

/** The activity kinds, as Discord shows each before the text ("Playing trivia"); custom shows the text alone. */
export const TYPE_LABELS: Record<ActivityType, string> = {
  custom: "Custom status", playing: "Playing", streaming: "Streaming", listening: "Listening to", watching: "Watching", competing: "Competing in",
};

/** What the profile form holds for the presence. */
export interface PresenceForm {
  status: PresenceStatus;
  type: ActivityType;
  text: string;
  url: string;
}

export const presenceForm = (app: Pick<DiscordApp, "presenceStatus" | "activityType" | "activity" | "activityUrl">): PresenceForm => ({
  status: app.presenceStatus, type: app.activityType, text: app.activity ?? "", url: app.activityUrl ?? "",
});

/** Its stream's link, for streaming only. */
const formUrl = (form: PresenceForm) => (form.type === "streaming" ? form.url.trim() : "");

/** The change to send for the presence, or null when it's what Discord shows now. */
export function presencePatch(app: Pick<DiscordApp, "presenceStatus" | "activityType" | "activity" | "activityUrl">, form: PresenceForm): AppPatch | null {
  const saved = presenceForm(app);
  const text = form.text.trim();
  const url = formUrl(form);
  if (form.status === saved.status && form.type === saved.type && text === saved.text && url === saved.url) return null;
  return { presenceStatus: form.status, activityType: form.type, activity: text || null, ...(form.type === "streaming" ? { activityUrl: url || null } : {}) };
}

/** What stops the presence from saving, in words, or null. The server checks the same. */
export function presenceProblem(form: PresenceForm): string | null {
  if (form.type !== "streaming") return null;
  const url = formUrl(form);
  if (!url) return translateText("Streaming needs its stream's link.");
  try {
    if (new URL(url).protocol === "https:") return null;
  } catch {
    // Not a URL.
  }
  return translateText("The link must start with https://.");
}

/** The line Discord shows under the bot's name, for a preview. */
export function presenceLine(form: PresenceForm): string {
  const text = form.text.trim();
  if (!text) return "";
  return form.type === "custom" ? text : `${translateText(TYPE_LABELS[form.type])} ${text}`;
}
