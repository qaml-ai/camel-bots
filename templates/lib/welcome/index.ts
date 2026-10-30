// Welcome: a welcome card made for each newcomer (shared when busy, nameless in a wave or raid, names checked first),
// Say hi, roles on joining, goodbyes, a join log, a Start here card with the channels to begin in and the rules (with
// I agree when nothing else lets people in), and role menus staff build in Discord. No message handler: it costs
// nothing per message. README.md says what to change where.
import type { Command, Modal } from "camel-bots";
import { defineModule, plural, privately, timestamp } from "../core/index.ts";
import { COPY, REJOIN_MS, ROLE_PINGS, WELCOME_DM } from "./config.ts";
import { SETTINGS } from "./settings.ts";
import { MIGRATIONS, getJoin, getState, listMenus, overdueStates, setState, sweepOld } from "./store.ts";
import { flush, syncCard, welcome } from "./batch.ts";
import { byeTimer, delayedRoles, dmJob, memberJoined, memberLeft, raidEnded, welcomeWhen } from "./join.ts";
import { postLog, welcomeByName } from "./log.ts";
import { hiTimer, sayHi } from "./hi.ts";
import { agree, rulesClick, rulesPanel, showRules } from "./rules.ts";
import { press, redrawPosted, tour } from "./picker.ts";
import { menuClick, menuList, newMenu } from "./menus.ts";
import { checkPicks, roleJob } from "./roles.ts";
import { NO_JOINS, pingProblem, saveGuide, setupClick, setupPanel } from "./setup.ts";
import { redrawStart, refreshStart } from "./start.ts";
import { answer, answerPanel, say } from "./cards.ts";
import { deleteMessage } from "./later.ts";

const COMMANDS: Command[] = [
  { name: "setup", group: "welcome", description: "Set up welcomes, rules and the Start here card", requires: ["manageServer"], ephemeral: true },
  { name: "menu", group: "welcome", description: "Make or change role menus", requires: ["manageRoles"], ephemeral: true },
  { name: "roles", group: "welcome", description: "Pick your roles", ephemeral: true },
];

const KEEP = "Leave empty to keep it";
/** Discord can't fill a form in, so each field says what empty means, and the panel above shows the current values. */
const MODALS: Record<string, Modal> = {
  "welcome-message": {
    title: "Welcome words", fields: [
      { id: "message", label: "Welcome message", style: "paragraph", required: false, max: 1000, placeholder: KEEP, description: "{user} pings them. {name}, {server}, {count} and {nth} fill in." },
      { id: "start", label: "Start here card text", style: "paragraph", required: false, max: 500, placeholder: KEEP },
      { id: "picture", label: "Picture or GIF link", style: "short", required: false, max: 300, placeholder: KEEP, description: "A link ending in .png, .jpg, .gif or .webp. Type - to remove it." },
    ],
  },
  "welcome-notes": {
    title: "Channel notes",
    fields: [1, 2, 3, 4, 5].map(n => ({ id: `note${n}`, label: `Note for channel ${n}`, style: "short" as const, required: false, max: 80, description: "Leave empty to keep it. Type - to clear it." })),
  },
  "welcome-rule": { title: "A rule", fields: [{ id: "rule", label: "Rule", style: "paragraph", required: true, max: 200, description: "It replaces the rule you picked, or is added at the end." }] },
  "welcome-menu": {
    title: "Menu words", fields: [
      { id: "title", label: "Title", style: "short", required: false, max: 80, placeholder: KEEP },
      { id: "text", label: "What it's for", style: "paragraph", required: false, max: 400, placeholder: KEEP },
    ],
  },
  "welcome-menu-role": {
    title: "A role in this menu", fields: [
      { id: "emoji", label: "Emoji", style: "short", required: false, max: 40, description: "One emoji, like 🎮. Leave empty to keep it. Type - to remove it." },
      { id: "note", label: "Note", style: "short", required: false, max: 100, description: "A few words members see next to it. Leave empty to keep it. Type - to remove it." },
    ],
  },
};

export default defineModule({
  id: "welcome",
  title: "Welcome",
  description: "Welcome cards, roles on joining, the rules, a Start here card and role menus.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  // core.isStaff: the join log's Welcome them by name.
  staff: true,
  // members: joins and leaves (Discord's Server Members intent, README.md). roles: join roles, menus, I agree.
  // mentionRoles: the Ping a role setting, only with ROLE_PINGS. messages: the welcome DM, only with WELCOME_DM (config.ts).
  manifest: { members: true, roles: true, ...(ROLE_PINGS ? { mentionRoles: true } : {}), ...(WELCOME_DM ? { messages: true } : {}), commands: COMMANDS, modals: MODALS },
  // Unused here: the DM's settings without WELCOME_DM, the ping's without ROLE_PINGS, and the agreeing role while
  // verification is in the bot (its check is the agreement).
  hidden: (_guild, _ctx, core) => [
    ...(WELCOME_DM ? [] : (["dm", "dmMessage"] as const)), ...(ROLE_PINGS ? [] : (["pingRole"] as const)), ...(core.has("verification") ? (["agreeRole"] as const) : []),
  ],

  async member(event, ctx, core) {
    if (event.action === "join") await memberJoined(event, ctx, core);
    else await memberLeft(event, ctx, core);
  },

  async command(event, ctx, core) {
    const guild = event.guild;
    if (!guild) return ctx.reply(privately(COPY.inServer));
    // `welcome-setup`: its name should commands ever have to be unique bot-wide (seams.md, section 6).
    if (event.name === "setup" || event.name === "welcome-setup") return ctx.reply(await setupPanel(ctx, core, guild, event.user));
    if (event.name === "menu") return ctx.reply(await menuList(ctx, guild));
    if (event.name === "roles") return tour(event, ctx, core, 0, false);
  },

  // customIds: welcome:<area>:… Members': hi, rules, agree, tour, done, r and open (a posted menu), p (the picker),
  // log (the join log's button). Staff panels: su (setup), ru (rules), mn and mb (role menus).
  async interaction(event, ctx, core) {
    const guild = event.guild;
    if (!guild) return ctx.reply(privately(COPY.inServer));
    const [, area = "", a = "", b = "", c = ""] = event.customId.split(":");
    switch (area) {
      case "hi": return sayHi(event, ctx, core);
      case "rules": return showRules(event, ctx, core);
      case "agree": return agree(event, ctx, core);
      case "tour": return tour(event, ctx, core, Number(a) || 0, b === "e");
      case "done": return answer(event, ctx, say(COPY.allSet));
      case "r": return press(event, ctx, core, Number(a), b, false, null);
      case "open": return press(event, ctx, core, Number(a), null, false, null);
      case "p": return press(event, ctx, core, Number(a), b, true, c === "s" ? null : Number(c));
      case "log": return welcomeByName(event, ctx, core, b);
      case "ru": return answer(event, ctx, await rulesPanel(ctx, core, guild, await rulesClick(event, ctx, core, a)));
      case "mn": return answer(event, ctx, a === "list" ? await menuList(ctx, guild) : await newMenu(event, ctx, core));
      case "mb": return answer(event, ctx, await menuClick(event, ctx, core, Number(a), b));
      case "su": {
        if (a === "rules") return answer(event, ctx, await rulesPanel(ctx, core, guild));
        // Role menus open as a panel of their own, so setup stays as it was.
        if (a === "menus") return ctx.reply(await menuList(ctx, guild));
        const said = await setupClick(event, ctx, core, a);
        return answerPanel(event, ctx, said, () => setupPanel(ctx, core, guild, event.user, said));
      }
    }
  },

  // Timers by kind. One that throws a wait (Discord or camel said it) is run again by core in a moment, with what it wrote
  // undone, so each does its Discord work last. See later.ts.
  async timer(timer, ctx, core) {
    const { guild, key } = timer;
    if (timer.kind === "flush") await flush(ctx, core, guild);
    else if (timer.kind === "log") await postLog(ctx, core, guild);
    else if (timer.kind === "hi") await hiTimer(ctx, core, guild, key);
    else if (timer.kind === "role") await delayedRoles(ctx, core, guild, key);
    else if (timer.kind === "card") await syncCard(ctx, core, guild, key);
    else if (timer.kind === "bye") await byeTimer(ctx, core, timer);
    else if (timer.kind === "start") await redrawStart(ctx, core, guild);
    else if (timer.kind === "menu") await redrawPosted(ctx, core, guild, Number(key));
    // A message goes away: setup's Send a test after a minute, or an old card or menu that couldn't be deleted at once.
    else if (timer.kind === "delete") await deleteMessage(ctx, core, key, (timer.data as { channel?: string } | null)?.channel);
  },

  async job(job, ctx, core) {
    if (job.kind === "role") await roleJob(job, ctx, core);
    else if (job.kind === "dm") await dmJob(job, ctx, core);
  },

  on: {
    // Verification let someone in: their card, when Welcome them waits for it. Regulars (newHere false) never.
    "verification:verified": async (data, ctx, core) => {
      if (!data.newHere || welcomeWhen((await core.settings(data.guild)).when, true) !== "verified") return;
      const join = await getJoin(ctx, data.guild, data.user.id);
      await welcome(ctx, core, data.guild, { id: data.user.id, name: data.user.name, avatar: data.user.avatar ?? null }, join?.joined_at ?? Date.now());
    },
    // The join roles held during the raid go out now, through the queue.
    "raid:ended": (data, ctx, core) => raidEnded(ctx, core, data.guild),
  },

  // What other modules read (core.module("welcome")): the rules, for verification's agree step and moderation's import.
  api: ctx => ({ rules: async guild => (await getState(ctx, guild)).rules }),

  async panelText(guild, ctx, core) {
    const settings = await core.settings(guild);
    const state = await getState(ctx, guild);
    const menus = (await listMenus(ctx, guild)).length;
    const summary = [plural(menus, "role menu"), plural(state.rules.length, "rule"), ...(state.start?.ok ? [`Start here card in <#${state.start.channel}>`] : [])];
    return [
      summary.join(" · "), state.lastWave ? `Last join wave: ${plural(state.lastWave.n, "person", "people")}, ${timestamp(state.lastWave.at)}.` : "",
      state.joins === "no" ? NO_JOINS : "", ROLE_PINGS && settings.pingRole ? pingProblem(settings, await ctx.discord.listRoles(guild)) : "",
    ].filter(Boolean).join("\n");
  },

  async settingsChanged(guild, changed, ctx, core) {
    const settings = await core.settings(guild);
    if (changed.includes("guide")) await saveGuide(ctx, guild, settings.guide);
    if (changed.includes("channel")) await setState(ctx, guild, { postProblem: null });
    // /settings' role pickers aren't checked as setup's are: a role there that would skip a gate comes out again.
    if (changed.includes("autoRoles") || changed.includes("agreeRole")) {
      const owner = (await ctx.discord.getServer(guild)).owner;
      const joining = await checkPicks(ctx, core, guild, owner, settings.autoRoles, "join");
      const agreeing = await checkPicks(ctx, core, guild, owner, settings.agreeRole ? [settings.agreeRole] : [], "agree");
      if (joining.kept.length < settings.autoRoles.length) await core.setSetting(guild, "autoRoles", joining.kept);
      if (settings.agreeRole && !agreeing.kept.length) await core.setSetting(guild, "agreeRole", null);
      const said = [...joining.said, ...agreeing.said];
      if (said.length) await core.problem(guild, "join-roles", said.join(" "));
    }
    if (changed.some(key => key === "guide" || key === "startText" || key === "discordPage")) await refreshStart(ctx, core, guild);
  },

  async recheck(guild, purpose, ctx) {
    if (purpose === "welcome") await setState(ctx, guild, { postProblem: null });
    if (purpose === "join-roles") await setState(ctx, guild, { roleProblem: null });
  },

  // Hourly: a batch or log whose timer was lost is set again, so nobody waits forever. Daily: old rows go.
  async sweep(sweep, ctx, core) {
    const late = Date.now() - 60_000;
    for (const { guild, batch, log } of await overdueStates(ctx, late)) {
      // Each timer costs a few platform calls and a run may make 1,000: the servers left are overdue still at the next sweep.
      if (core.callsLeft() < 20) break;
      if (batch) await core.timers.set({ guild, kind: "flush", key: guild, when: 1_000 });
      if (log) await core.timers.set({ guild, kind: "log", key: guild, when: 1_000 });
    }
    if (sweep.daily) await sweepOld(ctx, Date.now(), REJOIN_MS);
  },
});
