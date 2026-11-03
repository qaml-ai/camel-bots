// Applications' settings, as /settings shows them (in this order). Change a default here; read them with
// `await core.settings(guild)`. Each position's own settings (roles, who can apply, its reviewers) are in the builder
// (`apply positions`), not here.
import type { Core, Settings } from "../core/index.ts";
import { DAY } from "./config.ts";

export const SETTINGS = {
  reviewChannel: { kind: "channel", label: "Review channel", empty: "Made when the panel is posted", channelTypes: ["text"], help: "New applications go here. Keep it staff-only." },
  reviewerRoles: { kind: "roles", label: "Reviewer roles", max: 10, help: "They may vote, decide and see records. A position can have its own." },
  pingRole: { kind: "role", label: "Ping a role", empty: "Nobody", help: "Pinged for each new application and its reminder. Off until you pick one." },
  reapplyWait: { kind: "duration", label: "Wait after a no", default: 7 * DAY, min: 0, max: 365 * DAY, help: "After a no, before they can apply for that position again." },
  atOnce: { kind: "choice", label: "Applications at once", default: "one", choices: { one: "One at a time", perPosition: "One per position" } },
  timeToFinish: { kind: "duration", label: "Time to finish", default: 7 * DAY, min: 3_600_000, max: 30 * DAY, help: "How long someone has to finish after their last answer." },
  remindAfter: { kind: "duration", label: "Remind reviewers after", default: 3 * DAY, min: 0, max: 30 * DAY, help: "One reminder to the people who asked for pings when an application waits this long. 0 turns it off." },
  aiNotes: { kind: "toggle", label: "AI notes", default: true, help: "Scores answers against what staff look for and flags low-effort or copied ones. It never decides. Off, no AI reads anything people write here." },
  announceChannel: { kind: "channel", label: "Welcome accepted members in", empty: "Nowhere", channelTypes: ["text", "announcement"] },
  announceText: { kind: "text", label: "Welcome message", default: "🎉 Welcome to the team, {user}! They're our new **{position}**.", max: 300, help: "{user} mentions them, {name} is their name, {position} the position." },
  blockedRoles: { kind: "roles", label: "Can't apply roles", max: 10, help: "Members with one of these can't apply for anything." },
  keepAnswers: { kind: "duration", label: "Keep answers for", default: 90 * DAY, min: 7 * DAY, max: 365 * DAY, help: "After a decision, answers, AI notes, votes, notes and the thread are deleted. The outcome and its reason stay a year." },
  panelTitle: { kind: "text", label: "Panel title", default: "📝 Join the team", max: 100 },
  panelText: { kind: "text", label: "Panel text", default: "Pick a position to apply. Only you and the staff see your answers.", max: 500 },
} as const satisfies Settings;

export type AppsCore = Core<typeof SETTINGS>;
export type AppsSettings = Awaited<ReturnType<AppsCore["settings"]>>;
