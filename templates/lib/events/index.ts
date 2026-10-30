// Events: a game night, a raid or a meeting, planned in Discord with a preview and checked before it posts; a card
// with Going, Maybe and Can't go, spots and a waiting list; a ping to those going before it starts; weekly if staff
// like. No message handler, so chat costs it nothing. Scheduled posts and reminders are the `announce` module.
// README.md says what to change where.
import type { Command, Ctx, InteractionEvent, Modal } from "camel-bots";
import { defineModule, isBusy, privately } from "../core/index.ts";
import { EVERYONE, HOSTS, ROLE_PINGS, TEXT } from "./config.ts";
import { SETTINGS, type EventsCore } from "./settings.ts";
import { MIGRATIONS } from "./store.ts";
import { draftClick, planForm } from "./plan.ts";
import { eventJob, eventTimer, resumeEvent } from "./timeline.ts";
import { hostClick, manageCard, moveClick, pickClick, promote, rsvpClick, upcomingCard, whoPage } from "./rsvp.ts";
import { checkChannel } from "./views.ts";
import { sweep } from "./sweep.ts";

const staffOnly = HOSTS.length ? { requires: [...HOSTS] } : {};
const COMMANDS: Command[] = [
  { name: "plan", group: "events", description: "Plan an event with sign-ups", modal: "events-event", ...staffOnly },
  { name: "manage", group: "events", description: "Events here: change, move or cancel one", ephemeral: true, ...staffOnly },
  { name: "upcoming", group: "events", description: "The next events here", ephemeral: true },
];

const MODALS: Record<string, Modal> = {
  "events-event": {
    title: "Plan an event", fields: [
      { id: "title", label: "Name", placeholder: "Game night", description: "Needed for a new event. When changing one, leave empty to keep it.", required: false, max: 100 },
      { id: "when", label: "When", placeholder: "fri 8pm · nov 15 7pm for 3h · every sat 2-5pm", description: "Add “for 3h” for how long. Start with “every” to hold it weekly.", required: false, max: 100 },
      { id: "where", label: "Where", description: "A voice channel, a place, or a link to a Discord event.", required: false, max: 100 },
      { id: "details", label: "Details", description: "What to bring or know. When changing, type none to remove it.", style: "paragraph", required: false, max: 1_000 },
      { id: "spots", label: "Spots", description: "How many can go. Empty for no limit, or none to remove one.", required: false, max: 5 },
    ],
  },
  "events-ping": { title: "Ping everyone going", fields: [{ id: "message", label: "Message", style: "paragraph", max: 1_500 }] },
};

type Click = (event: InteractionEvent, ctx: Ctx, core: EventsCore) => Promise<void>;
/** Buttons and selects by the part of their customId after `events:`. */
const CLICKS: Record<string, Click> = { e: draftClick, g: rsvpClick, w: whoPage, h: hostClick, m: moveClick, pick: pickClick };

export default defineModule({
  id: "events",
  title: "Events",
  description: "Events with sign-ups, a waiting list and a reminder ping.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  // A host's buttons check core.isStaff; every time follows the server's zone.
  staff: true,
  timezone: true,
  // `history`: the channel check reads one message back.
  manifest: { history: true, commands: COMMANDS, modals: MODALS, ...(ROLE_PINGS ? { mentionRoles: true } : {}), ...(EVERYONE ? { mentionEveryone: true } : {}) },

  async command(event, ctx, core) {
    if (!event.guild) return ctx.reply(privately("Use this in a server."));
    if (event.name === "manage") return ctx.reply(await manageCard(ctx, event.guild));
    if (event.name === "upcoming") return ctx.reply(await upcomingCard(ctx, event.guild));
  },

  async interaction(event, ctx, core) {
    if (!event.guild) return;
    // `plan` opens its form; the submit comes with the command's name.
    if (event.customId === "plan") return planForm(event, ctx, core);
    await CLICKS[event.customId.split(":")[1] ?? ""]?.(event, ctx, core);
  },

  async timer(timer, ctx, core) {
    if (timer.kind === "resume") await resumeEvent(ctx, core, timer.guild, Number(timer.key));
    if (timer.kind === "check") await checkChannel(ctx, core, timer.guild, timer.key, true);
    if (timer.kind === "sweep") await sweep(timer.data as unknown as Parameters<typeof sweep>[0], ctx, core);
    if (timer.kind === "promote") await promote(ctx, core, timer.guild, Number(timer.key));
    if (timer.kind === "event") await eventTimer(ctx, core, timer);
  },

  // /settings' Recheck on `event-<id>`: a paused weekly series posts its next card once the channel works.
  async recheck(guild, purpose, ctx, core) {
    const event = /^event-(\d+)$/.exec(purpose);
    if (event) return (await resumeEvent(ctx, core, guild, Number(event[1]))) || undefined;
  },

  job: eventJob,

  sweep,

  hidden() { return ROLE_PINGS ? [] : ["pingRole"]; },

  // A ping role the server doesn't let everyone mention pings nobody: the settings page says so (when the bot may read roles).
  async panelText(guild, ctx, core) {
    const role = (await core.settings(guild)).pingRole;
    if (!ROLE_PINGS || !role || EVERYONE) return "";
    try {
      const found = (await ctx.discord.listRoles(guild)).find(entry => entry.id === role);
      return found && !found.mentionable ? TEXT.roleNotMentionable.replace("{role}", "the selected role") : "";
    } catch (error) {
      if (isBusy(error)) throw error;
      return TEXT.roleMaybe.replace("{role}", "the selected role");
    }
  },
});
