// Announce: posts staff write (now, later or on a rhythm, in the server's time), checked before they're saved, with an
// alert and a pause when Discord refuses them; and members' reminders. No message handler, so chat costs it nothing.
// Events with sign-ups are the `events` module. README.md says what to change where.
import type { Command, Ctx, InteractionEvent, Modal } from "camel-bots";
import { defineModule, isBusy, privately } from "../core/index.ts";
import { DMS, EVERYONE, HOSTS, ROLE_PINGS, TEXT } from "./config.ts";
import { SETTINGS, type AnnounceCore } from "./settings.ts";
import { MIGRATIONS, getRow, type PostRow } from "./store.ts";
import { checkChannel, checkLine } from "./channels.ts";
import { announceJob, postTimer, resumePost } from "./deliver.ts";
import { draftClick, openDraft } from "./composer.ts";
import { bellClick, listClick, postClick, postJob, postsList } from "./posts.ts";
import { reminderClick, reminderTimer, remindCommand, remindersCard, remindersClick } from "./reminders.ts";
import { sweep } from "./sweep.ts";
import { named } from "./views.ts";

const staffOnly = HOSTS.length ? { requires: [...HOSTS] } : {};
const COMMANDS: Command[] = [
  { name: "post", group: "announce", description: "Write a post, now or later", modal: "announce-post", ...staffOnly },
  { name: "posts", group: "announce", description: "Scheduled and sent posts", ephemeral: true, ...staffOnly },
  {
    name: "remind", group: "announce", description: "A reminder for yourself", ephemeral: true, options: [
      { name: "when", description: "in 2 hours, tomorrow 9am, every day 8pm", type: "string", required: true },
      { name: "what", description: "What to remind you of", type: "string", required: true },
      ...(DMS ? [{ name: "privately", description: "By DM", type: "boolean" as const }] : []),
    ],
  },
  { name: "reminders", group: "announce", description: "Your reminders", ephemeral: true },
];

const KEEP = "Leave empty to keep it. Type none to remove it.";
const MODALS: Record<string, Modal> = {
  "announce-post": {
    title: "New post", fields: [
      { id: "text", label: "Message", description: "What to post. Bold, links and emoji work.", style: "paragraph", max: 3_000 },
      { id: "title", label: "Title", description: "A heading above it. Leave empty for none.", required: false, max: 100 },
      { id: "when", label: "When", placeholder: "in 2 hours · fri 6pm · every day 9am", description: "Leave empty to post now. Start with “every” to repeat it.", required: false, max: 100 },
      { id: "channel", type: "channelSelect", label: "Channel", description: "Leave empty for the posts channel, or this one if none is set.", required: false, channelTypes: ["text", "announcement"] },
      { id: "picture", label: "Picture link", description: "A link to a picture on the web. It starts with https.", required: false, max: 500 },
    ],
  },
  "announce-edit": {
    title: "Change the post", fields: [
      { id: "text", label: "Message", description: "Leave empty to keep it. Press Copy the text first to get it.", style: "paragraph", required: false, max: 3_000 },
      { id: "title", label: "Title", description: KEEP, required: false, max: 100 },
      { id: "picture", label: "Picture link", description: KEEP, required: false, max: 500 },
      { id: "when", label: "When", description: "Leave empty to keep it.", required: false, max: 100 },
    ],
  },
};

type Click = (event: InteractionEvent, ctx: Ctx, core: AnnounceCore) => Promise<void>;
/** Buttons and selects by the part of their customId after `announce:`. */
const CLICKS: Record<string, Click> = { d: draftClick, p: postClick, a: postClick, posts: listClick, pick: listClick, bell: bellClick, r: reminderClick, rl: remindersClick };

export default defineModule({
  id: "announce",
  title: "Announcements",
  description: "Scheduled posts and members' reminders.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  // An alert's public buttons check core.isStaff; every time follows the server's zone.
  staff: true,
  timezone: true,
  // `history`: the channel check reads one message back. DMs and wider pings are switches in config.ts.
  manifest: {
    history: true, commands: COMMANDS, modals: MODALS,
    ...(DMS ? { messages: true } : {}), ...(ROLE_PINGS ? { mentionRoles: true } : {}), ...(EVERYONE ? { mentionEveryone: true } : {}),
  },

  async command(event, ctx, core) {
    const guild = event.guild;
    if (!guild) return ctx.reply(privately("Use this in a server."));
    if (event.name === "remind") {
      try { return await remindCommand(event, ctx, core); }
      catch (error) { if (!isBusy(error)) throw error; return ctx.reply(privately(TEXT.wait)); }
    }
    if (event.name === "reminders") return ctx.reply(await remindersCard(ctx, core, guild, event.user.id, event.channel, 0));
    if (event.name === "posts") return ctx.reply(await postsList(ctx, core, guild, 0));
  },

  async interaction(event, ctx, core) {
    if (!event.guild) return;
    // `post` opens its form; the submit comes with the command's name.
    if (event.customId === "post") return openDraft(event, ctx, core);
    await CLICKS[event.customId.split(":")[1] ?? ""]?.(event, ctx, core);
  },

  async timer(timer, ctx, core) {
    if (timer.kind === "resume") {
      const post = await getRow<PostRow>(ctx, "announce_posts", timer.guild, Number(timer.key));
      if (post?.state === "paused") await resumePost(ctx, core, post);
    }
    if (timer.kind === "check") await checkChannel(ctx, core, timer.guild, timer.key, true);
    if (timer.kind === "sweep") await sweep(timer.data as unknown as Parameters<typeof sweep>[0], ctx, core);
    if (timer.kind === "post") await postTimer(ctx, core, timer);
    if (timer.kind === "remind") await reminderTimer(ctx, core, timer);
  },

  // /settings' Recheck: a paused post resumes once its channel works; a reminders channel is checked again.
  async recheck(guild, purpose, ctx, core) {
    const post = /^post-(\d+)$/.exec(purpose);
    if (post) {
      const found = await getRow<PostRow>(ctx, "announce_posts", guild, Number(post[1]));
      return found?.state === "paused" ? (await resumePost(ctx, core, found)).text : found && ["failed", "missed"].includes(found.state) ? named(core, TEXT.gaveUp) : undefined;
    }
    const reminders = /^reminders-(\d+)$/.exec(purpose);
    if (reminders) return checkLine(await checkChannel(ctx, core, guild, reminders[1]!, true), reminders[1]!, TEXT.checkLater);
  },

  async job(job, ctx, core) {
    if (job.kind === "edit-post" || job.kind === "delete-post") await postJob(job, ctx, core);
    else await announceJob(job, ctx, core);
  },

  sweep,

  async settingsChanged(guild, changed, ctx, core) {
    if (changed.includes("reminders") && !(await core.settings(guild)).reminders) {
      await ctx.sql.exec("update announce_reminders set state = 'done', rule = null, done_at = ? where guild_id = ? and rule is not null and state = 'pending'", Date.now(), guild);
    }
  },

  hidden() { return ROLE_PINGS ? [] : ["pingRole"]; },

  // A ping role the server doesn't let everyone mention pings nobody: the settings page says so (when the bot may read roles).
  async panelText(guild, ctx, core) {
    const role = (await core.settings(guild)).pingRole;
    if (!ROLE_PINGS || !role || EVERYONE) return "";
    try {
      const found = (await ctx.discord.listRoles(guild)).find(entry => entry.id === role);
      return found && !found.mentionable ? TEXT.roleNotMentionable : "";
    } catch (error) {
      if (isBusy(error)) throw error;
      return TEXT.roleMaybe;
    }
  },
});
