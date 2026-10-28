// Tickets: staff post a panel (`ticket panel`); members open a private ticket from it (a thread or a channel, with an
// optional form per type); staff claim it, add people, and close it (with a transcript to the log channel). README.md
// says what to change where.
import type { Command, Modal } from "camel-bots";
import { channelMention, defineModule, fitText, idParts, privately } from "../core/index.ts";
import { TICKET_TYPES, formName } from "./config.ts";
import { SETTINGS } from "./settings.ts";
import { MIGRATIONS } from "./store.ts";
import { openClick } from "./open.ts";
import { claim, join, memberCommand } from "./staff.ts";
import { closeClick, closeConfirmed, deleteClosed } from "./close.ts";
import { panelMessage } from "./views.ts";

const COMMANDS: Command[] = [
  { name: "panel", group: "ticket", description: "Post the ticket panel in this channel", requires: ["manageServer"], ephemeral: true },
  { name: "add-member", group: "ticket", description: "Let someone into this ticket", options: [{ name: "member", description: "Who", type: "user", required: true }] },
  { name: "remove-member", group: "ticket", description: "Take someone out of this ticket", options: [{ name: "member", description: "Who", type: "user", required: true }] },
];

/** A form for each type with questions (config.ts), opened by its panel button: `tickets-<type>`. */
const MODALS: Record<string, Modal> = Object.fromEntries(TICKET_TYPES.filter(type => type.questions?.length).map(type => [formName(type), {
  title: fitText(`${type.name} ticket`, 45),
  fields: type.questions!.slice(0, 5).map(question => ({
    id: question.id, label: fitText(question.label, 45), style: question.style ?? "short", required: question.required ?? true,
    max: question.max ?? 1000, ...(question.placeholder ? { placeholder: question.placeholder } : {}),
  })),
}]));

export default defineModule({
  id: "tickets",
  title: "Tickets",
  description: "Private tickets from a panel: forms, claims, transcripts.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  // Claim, Join and Close are buttons, which have no `requires`: they check staff themselves (staff.ts).
  staff: true,
  // channels: tickets' threads and channels. history: transcripts. roles: staff checks, and who may use a ticket channel.
  manifest: { channels: true, history: true, roles: true, commands: COMMANDS, modals: MODALS },

  async command(event, ctx, core) {
    if (event.name === "add-member" || event.name === "remove-member") return memberCommand(event, ctx, core);
    if (event.name === "panel") {
      if (!event.guild) return ctx.reply(privately("Tickets are per server: use this in one."));
      const posted = await core.post({ guild: event.guild, channel: event.channel, purpose: "panel" }, panelMessage());
      if (!posted.ok) return ctx.reply(privately(`I couldn't post the panel here: ${posted.text}`));
      const settings = await core.settings(event.guild);
      const missing = [
        settings.staffRoles.length ? "" : "ticket staff roles (who is named on tickets and may claim them)",
        settings.logChannel ? "" : "a log channel (where staff hear of new tickets and get transcripts)",
      ].filter(Boolean);
      return ctx.reply(privately(`Posted the ticket panel in ${channelMention(event.channel)}.${missing.length ? ` Set ${missing.join(" and ")} in /settings.` : ""}`));
    }
  },

  async interaction(event, ctx, core) {
    if (!event.guild) return;
    const [action = "", value = ""] = idParts(event.customId);
    if (action === "open") return openClick(event, ctx, core, value || event.values?.[0] || "");
    const number = Number(value);
    if (!Number.isInteger(number)) return;
    if (action === "claim") return claim(event, ctx, core, number);
    if (action === "join") return join(event, ctx, core, number);
    if (action === "close") return closeClick(event, ctx, core, number);
    if (action === "close-yes") return closeConfirmed(event, ctx, core, number);
  },

  async timer(timer, ctx, core) {
    if (timer.kind === "delete") await deleteClosed(timer, ctx, core);
  },
});
