// The page returns its own words. A card's text (including Discord mentions) stays on the card.
import type { Ctx } from "camel-bots";
import { fitText, type PageCaller } from "../core/index.ts";
import { queueNotes } from "./ai.ts";
import { changePosition, newPositionFrom, type PositionChange, type PositionResult } from "./builder.ts";
import { PAGE } from "./copy.ts";
import { choice, clean, cleanSource, isId, pageApp, roleNames, roleProblems, textArg, type Args } from "./dashboard-reads.ts";
import { decideApp, interviewApp, reopenApp, retryRoles } from "./decide.ts";
import { setPings } from "./pings.ts";
import { forgetRecords, repostCards } from "./records.ts";
import { reviewerCheck, type Refused } from "./reviewers.ts";
import { SETTINGS, type AppsCore, type AppsSettings } from "./settings.ts";
import { postPanelIn, settingsChanged, whoReviews } from "./setup.ts";
import { getApp, listPositions, type App, type Position } from "./store.ts";
import { addReviewNote, castVote, joinThread } from "./votes.ts";

const acting = (who: PageCaller) => ({ id: who.user.id, name: clean(who.user.name) });
const done = (words: string) => ({ done: words });
const reload = (who: PageCaller): never => who.refuse(PAGE.refusal.reload);

async function refused(result: Refused, action: string, app: App, who: PageCaller, ctx: Ctx): Promise<never> {
  const r = PAGE.refusal;
  switch (result.why) {
    case "gone": return who.refuse(r.gone);
    case "reviewer": return who.refuse(r.reviewer(clean(app.position_name)));
    case "own": return who.refuse(action === "forget" ? r.ownRecords : r.own);
    case "timedOut": return who.refuse(r.timedOut);
    case "decided": {
      const latest = await getApp(ctx, who.guild.id, app.number);
      if (!latest) return who.refuse(r.gone);
      return who.refuse(r.decided(PAGE.outcomes[latest.status]!, Date.now() - (latest.decided_at ?? Date.now())));
    }
    case "state": return who.refuse(action === "note" ? r.noteGone : action === "reopen" ? r.cantReopen : r.notWaiting);
    case "rank": return who.refuse(r.rank);
    case "nothing": return who.refuse(action === "roles" ? r.noRoles : r.notesThere);
    case "staff": return who.refuse(r.notStaff);
    case "invalid": return who.refuse(action === "note" ? r.writeNote : r.reload);
    case "discord": return who.refuse(action === "join" ? r.noThread : r.discord);
    default: return who.refuse(r.reload);
  }
}

export async function decide(args: Args, who: PageCaller, ctx: Ctx, core: AppsCore) {
  const action = choice(args.action, ["accept", "deny", "interview", "reopen", "roles"], who);
  const again = choice(args.again, ["wait", "now", "never"], who, "wait");
  const app = await pageApp(args, who, ctx), guild = who.guild.id, actor = acting(who), n = app.number;
  const name = clean(app.user_name) || PAGE.member, roles = roleNames(ctx, guild);
  switch (action) {
    case "accept": case "deny": {
      const accept = action === "accept";
      const result = await decideApp(ctx, core, guild, actor, n, accept ? "accepted" : "denied", textArg(accept ? args.message : args.reason, who), again);
      if (!result.ok) return refused(result, action, app, who, ctx);
      if (!accept) return done(result.told ? PAGE.done.denied(name) : PAGE.done.deniedUntold);
      const words = result.told ? PAGE.done.accepted(name) : PAGE.done.acceptedUntold;
      const problems = await roleProblems(roles, clean(app.position_name), result.failed, { ...result.outcome, threadGone: false });
      return done([words, problems].filter(Boolean).join(" "));
    }
    case "roles": {
      const result = await retryRoles(ctx, core, guild, actor, n);
      if (!result.ok) return refused(result, action, app, who, ctx);
      const takeFailed = result.failed.filter(id => app.outcome?.takeFailed?.includes(id));
      return done(result.failed.length ? await roleProblems(roles, clean(app.position_name), result.failed, { takeFailed }) : PAGE.done.roles);
    }
    case "interview": {
      const result = await interviewApp(ctx, core, guild, actor, n, textArg(args.message, who));
      if (!result.ok) return refused(result, action, app, who, ctx);
      return done(PAGE.done.interview(name));
    }
    case "reopen": {
      const result = await reopenApp(ctx, core, guild, actor, n);
      if (!result.ok) return refused(result, action, app, who, ctx);
      // As the card's reply: the roles it couldn't change back, by name.
      const all = [...result.kept, ...result.notBack];
      return done(all.length ? `${PAGE.done.reopened(name)} ${PAGE.problem.reopenRoles(name, await roles.list(result.kept), await roles.list(result.notBack), await roles.list(all))}` : PAGE.done.reopened(name));
    }
  }
}

export async function review(args: Args, who: PageCaller, ctx: Ctx, core: AppsCore) {
  const action = choice(args.action, ["for", "against", "note", "join", "ai", "pings", "repost", "forget"], who);
  const actor = acting(who), guild = who.guild.id;
  if (action === "pings") {
    if (typeof args.on !== "boolean") return reload(who);
    const result = await setPings(ctx, core, guild, actor, args.on);
    if (!result.ok) who.refuse(PAGE.refusal.notReviewer);
    return done(result.on ? PAGE.done.pingsOn : PAGE.done.pingsOff);
  }
  if (action === "repost") {
    const result = await repostCards(ctx, core, guild, actor);
    if (!result.ok) who.refuse(result.why === "reviewer" ? PAGE.refusal.notReviewer : result.why === "timedOut" ? PAGE.refusal.timedOut : PAGE.refusal.allCards);
    return done(PAGE.done.posted(result.posted));
  }
  const app = await pageApp(args, who, ctx), n = app.number;
  switch (action) {
    case "for": case "against": {
      const result = await castVote(ctx, core, guild, actor, n, action === "for" ? "up" : "down");
      if (!result.ok) return refused(result, action, app, who, ctx);
      return done(result.vote === null ? PAGE.done.unvoted : PAGE.done.voted(result.vote > 0));
    }
    case "forget": {
      const result = await forgetRecords(ctx, core, guild, actor, app.user_id);
      if (!result.ok) return refused(result, action, app, who, ctx);
      return done(PAGE.done.forgot(clean(result.name) || PAGE.member, result.count));
    }
    case "note": case "join": case "ai": {
      // Withdraw clears the answers at once. A window left open can still submit its old form.
      const noteGone = action === "note" && app.status === "withdrawn";
      const noThread = action === "join" && (!app.thread_id || app.status === "withdrawn" || app.answers_deleted_at !== null);
      if (noteGone || noThread) {
        const checked = await reviewerCheck(ctx, core, guild, actor.id, n);
        if (!checked.ok) return refused(checked, action, app, who, ctx);
        who.refuse(noteGone ? PAGE.refusal.noteGone : PAGE.refusal.noThread);
      }
      const result = action === "note" ? await addReviewNote(ctx, core, guild, actor, n, textArg(args.note, who))
        : action === "join" ? await joinThread(ctx, core, guild, actor, n) : await queueNotes(ctx, core, guild, actor, n);
      if (!result.ok) return refused(result, action, app, who, ctx);
      return done(action === "note" ? PAGE.done.note : action === "join" ? PAGE.done.joined : PAGE.done.reading);
    }
  }
}

/** Whether a channel is this server's: a page call could send another server's id, and cards would then post there. */
async function channelHere(ctx: Ctx, guild: string, id: string): Promise<boolean> {
  return ctx.discord.listChannels(guild).then(all => all.some(channel => channel.id === id), () => false);
}

const sameSet = (a: readonly string[], b: readonly string[]) => {
  const left = new Set(a), right = new Set(b);
  return left.size === right.size && [...left].every(id => right.has(id));
};

async function positionRefused(result: Extract<PositionResult, { ok: false }>, action: string, p: Position, who: PageCaller, ctx: Ctx): Promise<never> {
  const r = PAGE.refusal, name = clean(p.name);
  if (result.problem) {
    const { why, role, rule } = result.problem;
    if (why === "everyone") return who.refuse(rule ? r.everyoneRule : r.everyone);
    const named = await roleNames(ctx, who.guild.id).name(role);
    return who.refuse(r[why](named));
  }
  if (result.question) return who.refuse(r[result.question]);
  if (result.why === "gone") return who.refuse(r.positionGone);
  if (result.why === "full") return who.refuse(r.questionsFull(name));
  if (action === "undo" && result.why === "nothing") return who.refuse(p.origin === "server" ? r.notCode(name) : r.unchanged(name));
  return who.refuse(r.reload);
}

export async function position(args: Args, who: PageCaller, ctx: Ctx, core: AppsCore) {
  const guild = who.guild.id, action = choice(args.action, ["new", "words", "rules", "open", "remove", "undo", "panel", "q-add", "q-edit", "q-required", "q-remove"], who);
  const text = (key: string) => textArg(args[key], who).trim();
  const words = { name: text("name"), emoji: text("applications_emoji"), description: text("description"), criteria: text("criteria") };
  if (action === "new") {
    const result = await newPositionFrom(ctx, core, guild, { ...words, preset: text("preset") });
    if (!result.ok) who.refuse(result.why === "full" ? PAGE.refusal.full : PAGE.refusal.needsName);
    return done(PAGE.done.made(clean(result.position.name)));
  }
  if (action === "panel") {
    if (!isId(args.applications_panelChannel)) return reload(who);
    if (!(await channelHere(ctx, guild, args.applications_panelChannel))) who.refuse(PAGE.refusal.channelGone);
    const result = await postPanelIn(ctx, core, guild, acting(who), args.applications_panelChannel);
    if (!result.ok) who.refuse(PAGE.refusal.panel);
    return done(PAGE.done.panel(result.made, !result.noThreads));
  }
  const p = (await listPositions(ctx, guild)).find(p => p.id === args.position && !p.removed);
  if (!p) who.refuse(PAGE.refusal.positionGone);
  const name = clean(p.name);
  let change: PositionChange, success = PAGE.done.saved;
  switch (action) {
    case "words":
      // As the window's defaults have them, so an unchanged form changes nothing.
      if (!(Object.keys(words) as (keyof typeof words)[]).some(k => words[k] && words[k] !== (k === "name" ? fitText(cleanSource(p.name).trim(), 100) : cleanSource(p[k]).trim()))) return done(PAGE.done.nothing);
      change = { kind: "words", ...words }; break;
    case "rules": {
      const ids = (key: string) => (args[key] ?? []) as string[];
      const gives = ids("applications_gives"), takes = ids("applications_takes"), needs = ids("applications_needs"), reviewers = ids("applications_reviewers");
      const reviewIn = text("applications_reviewIn") || null;
      if (![...gives, ...takes, ...needs, ...reviewers].every(isId) || (reviewIn !== null && !isId(reviewIn))) return reload(who);
      const minAccount = (args.minAccount as number | undefined) ?? p.minAccountDays, minMember = (args.minMember as number | undefined) ?? p.minMemberDays;
      if (sameSet(gives, p.giveRoles) && sameSet(takes, p.takeRoles) && sameSet(needs, p.requiredRoles) && sameSet(reviewers, p.reviewerRoles)
        && reviewIn === p.reviewChannel && minAccount === p.minAccountDays && minMember === p.minMemberDays) return done(PAGE.done.nothing);
      // Ids the form adds must be this server's (one it had before may since be deleted: kept as it was).
      const had = new Set([...p.giveRoles, ...p.takeRoles, ...p.requiredRoles, ...p.reviewerRoles]);
      const added = [...gives, ...takes, ...needs, ...reviewers].filter(id => !had.has(id));
      if (added.length) {
        const known = await roleNames(ctx, guild).all();
        if (!known) who.refuse(PAGE.refusal.discord);
        if (added.some(id => !known.some(role => role.id === id))) who.refuse(PAGE.refusal.roleGone);
      }
      if (reviewIn !== null && reviewIn !== p.reviewChannel && !(await channelHere(ctx, guild, reviewIn))) who.refuse(PAGE.refusal.channelGone);
      change = { kind: "rules", gives, takes, needs, reviewers, reviewIn, minAccount, minMember }; break;
    }
    case "open":
      if (typeof args.on !== "boolean") return reload(who);
      change = { kind: "open", on: args.on }; success = args.on ? PAGE.done.opened(name) : PAGE.done.closed(name); break;
    case "remove": change = { kind: action }; success = PAGE.done.removed(name); break;
    case "undo": change = { kind: action }; break;
    default: {
      const index = p.questions.findIndex(q => q.id === args.question);
      if (action !== "q-add" && index < 0) who.refuse(PAGE.refusal.questionGone);
      if (action === "q-required") {
        if (typeof args.on !== "boolean") return reload(who);
        change = { kind: action, index, on: args.on }; success = PAGE.done.required(args.on);
      } else if (action === "q-remove") {
        change = { kind: action, index }; success = PAGE.done.questionRemoved;
      } else {
        change = { kind: action, index: action === "q-add" ? undefined : index, text: text("text"), qkind: text("kind"),
          choices: args.applications_choices as string[] | undefined, help: text("help"), good: text("good") };
        success = action === "q-add" ? PAGE.done.questionAdded : PAGE.done.questionSaved;
      }
    }
  }
  const result = await changePosition(ctx, core, guild, p.id, change);
  if (!result.ok) return positionRefused(result, action, p, who, ctx);
  if (action === "undo") return done(PAGE.done.undone(clean(result.position.name)));
  return done(action === "words" && result.own ? PAGE.done.savedOwn : success);
}

export async function reorder(args: Args, who: PageCaller, ctx: Ctx, core: AppsCore) {
  const result = await changePosition(ctx, core, who.guild.id, textArg(args.position, who), { kind: "q-order", ids: args.ids as string[] });
  if (!result.ok) who.refuse(result.why === "gone" ? PAGE.refusal.positionGone : PAGE.refusal.order);
  return done(PAGE.done.order);
}

export const parts = {
  reviewing: ["reviewChannel", "reviewerRoles", "pingRole", "remindAfter"], ai: ["aiNotes"],
  applying: ["blockedRoles", "atOnce", "reapplyWait", "timeToFinish"], panel: ["panelTitle", "panelText"],
  welcome: ["announceChannel", "announceText"], keeping: ["keepAnswers"],
} as const satisfies Record<string, readonly (keyof AppsSettings)[]>;

export async function settings(args: Args, who: PageCaller, ctx: Ctx, core: AppsCore) {
  const part = choice(args.part, Object.keys(parts) as (keyof typeof parts)[], who);
  const guild = who.guild.id, current = await core.settings(guild);
  const changes = new Map<keyof AppsSettings, AppsSettings[keyof AppsSettings]>();
  for (const key of parts[part]) {
    const kind = SETTINGS[key].kind;
    const picker = kind === "channel" || kind === "role" || kind === "roles" || kind === "duration";
    const field = args[picker ? "applications_" + key : key];
    if (kind === "toggle" && field === undefined) return reload(who);
    const fallback = kind === "roles" ? [] : kind === "channel" || kind === "role" ? null : current[key];
    // checkSettingIn: a channel or role must be this server's too, not only id-shaped.
    const checked = await core.checkSettingIn(guild, key, field === undefined ? fallback : field);
    if (!checked.ok) who.refuse(fitText(checked.words.replace(/[.]+$/, ""), 199) + ".");
    if (field === undefined && (kind === "text" || kind === "duration" || kind === "choice")) continue;
    const value = checked.value, before = current[key];
    if (Array.isArray(value) && Array.isArray(before) ? !sameSet(value, before) : value !== before) changes.set(key, value);
  }
  if (!changes.size) return done(PAGE.done.nothing);
  // Who reviewed before this save, for the review channel the bot made (settingsChanged).
  const before = await whoReviews(core, guild);
  for (const [key, value] of changes) {
    try { await core.setSetting(guild, key, value); }
    catch { who.refuse(PAGE.refusal.setting(SETTINGS[key].label)); }
  }
  try { await settingsChanged(guild, [...changes.keys()], ctx, core, before); }
  catch { core.log("Applications settings saved. Could not update their Discord messages or channel permissions."); }
  return done(PAGE.done.saved);
}
