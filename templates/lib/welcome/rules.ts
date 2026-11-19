// The rules: their words are welcome's in every bot (the list, staff's editor, the 📜 Rules button `welcome:rules`).
// Agreeing belongs to whatever lets people in: verification when it's in the bot (its check is the agreement, and its
// card carries this Rules button), else welcome's I agree, which can give a role and, when Welcome them waits for the
// rules or joins don't reach the bot, welcomes anyone who joined in the last week (never a regular).
import type { Ctx, InteractionEvent, LayoutMessage } from "camel-bots";
import { escapeMarkdown, fillTemplate, fitText, privately, roleMention } from "../core/index.ts";
import { COMMON_RULES, COPY, MAX_RULES, RAID_HOLDS_ROLES, REJOIN_MS, RULE_MAX } from "./config.ts";
import type { WelcomeCore, WelcomeSettings, When } from "./settings.ts";
import { getJoin, getState, holdAgreeRole, listMenus, setState, type Person } from "./store.ts";
import { answer, box, button, defaults, row, say, text } from "./cards.ts";
import { changeRole, checkPicks } from "./roles.ts";
import { welcome } from "./batch.ts";
import { probeJoins, welcomeWhen } from "./join.ts";
import { refreshStart } from "./start.ts";

const DAY = 86_400_000;
const numbered = (rules: readonly string[]) => rules.map((rule, index) => `${index + 1}. ${rule}`).join("\n");

/** Whether joins don't reach the bot (asked of Discord again when the answer is a day old). */
const joinsMissing = async (ctx: Ctx, guild: string) => (await probeJoins(ctx, guild, await getState(ctx, guild))).joins === "no";

/** Whether I agree does anything here: gives a role, welcomes, or stands in for joins that don't arrive. */
async function agreeing(ctx: Ctx, core: WelcomeCore, guild: string, settings: WelcomeSettings): Promise<boolean> {
  if (core.has("verification")) return false;
  return !!settings.agreeRole || welcomeWhen(settings.when, false) === "rules" || (await joinsMissing(ctx, guild));
}

/** 📜 Rules (anyone, private): the list, and I agree when agreeing does something. */
export async function showRules(event: InteractionEvent, ctx: Ctx, core: WelcomeCore): Promise<void> {
  const guild = event.guild!;
  const { rules } = await getState(ctx, guild);
  if (!rules.length) {
    await ctx.reply(privately(COPY.noRules));
    return;
  }
  const settings = await core.settings(guild);
  const server = await ctx.discord.getServer(guild);
  const agree = await agreeing(ctx, core, guild, settings);
  const foot = core.has("verification") ? COPY.agreeVerify : !agree ? ""
    : settings.agreeRole ? fillTemplate(COPY.agreeGives, { role: roleMention(settings.agreeRole) }) : COPY.agreeRead;
  await ctx.reply(box([
    text(`## ${fillTemplate(COPY.rulesTitle, { server: escapeMarkdown(server.name) })}\n${numbered(rules)}`),
    agree && row(button("welcome:agree", COPY.agree, { emoji: "✅", style: "success" })), foot ? text(`-# ${foot}`) : null,
  ], true));
}

/** I agree: the agreeing role, then a welcome for a newcomer whose welcome waited for it. */
export async function agree(event: InteractionEvent, ctx: Ctx, core: WelcomeCore): Promise<void> {
  const guild = event.guild!;
  const settings = await core.settings(guild);
  const member = await core.member(guild, event.user.id);
  const role = settings.agreeRole;
  // With verification in the bot its check is the agreement. Without a role, once a day at most; with one, having it
  // is having agreed.
  const verifies = core.has("verification");
  if (verifies || (role ? member?.roles.includes(role) : (await core.cooldown(guild, event.user.id, "agree", DAY)) > 0)) {
    await answer(event, ctx, say(verifies ? COPY.agreeVerify : COPY.agreedAgain));
    return;
  }
  const words = role ? await giveAgreeRole(ctx, core, guild, { id: event.user.id, name: member?.name || event.user.name, avatar: null }, member?.joinedAt ?? Date.now(), role) : COPY.agreed;
  if (member && Date.now() - member.joinedAt < REJOIN_MS) {
    const waits = welcomeWhen(settings.when, false) === "rules" || (await joinsMissing(ctx, guild));
    if (waits && !(await getJoin(ctx, guild, event.user.id))?.welcomed_at) {
      await welcome(ctx, core, guild, { id: event.user.id, name: member.name || event.user.name, avatar: event.user.avatar ?? member.avatar ?? null }, member.joinedAt);
    }
  }
  const menus = (await listMenus(ctx, guild)).some(menu => menu.roles.length);
  if (!menus) await answer(event, ctx, say(words));
  else await answer(event, ctx, say(`${words}\n${COPY.agreedNext}`, row(button("welcome:tour:0", COPY.pickRoles, { emoji: "🎭", style: "primary" }))));
}

/** The agreeing role, now (held while a raid is on, so raiders don't spend the role changes moderation needs; queued when Discord is busy): what to tell them. */
async function giveAgreeRole(ctx: Ctx, core: WelcomeCore, guild: string, person: Person, joinedAt: number, role: string): Promise<string> {
  if (RAID_HOLDS_ROLES && (await core.raid.get(guild))) {
    await holdAgreeRole(ctx, guild, person, joinedAt);
    return COPY.agreedQueued;
  }
  const user = person.id;
  const outcome = await changeRole(ctx, guild, user, role, true, "Welcome: agreed to the rules");
  if (outcome === "done") return fillTemplate(COPY.agreedRole, { role: roleMention(role) });
  if (outcome === "busy") {
    await core.queue.add(guild, "role", [{ user, role }], "moderation");
    return COPY.agreedQueued;
  }
  if (outcome === "gone") {
    // A deleted role is cleared, so the next people aren't told they'll get it.
    await core.setSetting(guild, "agreeRole", null);
    await core.problem(guild, "rules", `The role for agreeing to the rules was deleted. Pick another with /${core.command("setup")}.`);
  } else {
    await core.problem(guild, "rules", `I couldn't give ${roleMention(role)} to someone who agreed to the rules. Make sure I have Manage Roles, and move my role above it in Server Settings > Roles.`);
  }
  return fillTemplate(COPY.agreedRefused, { role: roleMention(role) });
}

// ---- Staff: the rules panel (setup's 📜 Rules) ----

export const WHEN_LABELS: Record<When, string> = {
  auto: "Automatic (recommended)", join: "As soon as they join", rules: "Once they agree to the rules", verified: "Once verification lets them in",
};

export async function rulesPanel(ctx: Ctx, core: WelcomeCore, guild: string, notice = ""): Promise<LayoutMessage> {
  const { rules } = await getState(ctx, guild);
  const settings = await core.settings(guild);
  const verifies = core.has("verification");
  const agreeing = verifies ? "Members agree to these when they verify. Verification gives the roles."
    : settings.agreeRole ? `**Agreeing gives** ${roleMention(settings.agreeRole)}\n-# Anyone can press I agree, spam accounts too. To keep them out, add verification to this bot.`
    : "**Agreeing gives** nothing. People are just thanked.";
  const options = rules.map((rule, index) => ({ label: fitText(`${index + 1}. ${rule}`, 100), value: String(index + 1) }));
  // "Once they agree" makes no sense where verification lets people in, and "Once verification" none without it.
  const whens = (Object.keys(WHEN_LABELS) as When[]).filter(when => when !== (verifies ? "rules" : "verified"));
  return box([
    text(`## 📜 Rules\n-# Members see these when they press Rules. ${MAX_RULES} at most.${notice ? `\n> ${notice}` : ""}`),
    text(rules.length ? numbered(rules) : "No rules yet. Add your own, or start from common ones."), text(agreeing),
    !verifies && { type: "row", components: [{ type: "roleSelect", customId: "welcome:ru:role", placeholder: "Role for agreeing (optional)", min: 0, max: 1, ...defaults(settings.agreeRole ? [settings.agreeRole] : []) }] },
    { type: "row", components: [{ type: "select", customId: "welcome:ru:when", placeholder: `Welcome them: ${WHEN_LABELS[settings.when]} (change)`, options: whens.map(when => ({ label: WHEN_LABELS[when], value: when })) }] },
    row(
      button("welcome:ru:add", "➕ Add a rule", { style: "primary", modal: "welcome-rule" }),
      ...(rules.length ? [] : [button("welcome:ru:common", "Start from common rules")]), button("welcome:su:back", "◀ Back"),
    ),
    options.length > 0 && { type: "row", components: [{ type: "select", customId: "welcome:ru:edit", placeholder: "Change a rule", options, modal: "welcome-rule" }] },
    options.length > 0 && { type: "row", components: [{ type: "select", customId: "welcome:ru:del", placeholder: "Remove a rule", options }] },
  ], true);
}

/** A change in the rules panel (`welcome:ru:<action>`): saved at once; what to say over the panel drawn again. */
export async function rulesClick(event: InteractionEvent, ctx: Ctx, core: WelcomeCore, action: string): Promise<string> {
  const guild = event.guild!;
  const { rules } = await getState(ctx, guild);
  const picked = Number(event.values?.[0]);
  const typed = (event.fields?.rule ?? "").trim().replace(/\s+/g, " ");
  if (action === "role") return (await saveAgreeRole(ctx, core, guild, event.user.id, event.values ?? [])).text;
  if (action === "when") return saveWhen(ctx, core, guild, event.values?.[0] ?? "");
  const [next, notice] = ruleChange(action, rules, picked, typed);
  if (next !== rules) {
    await setState(ctx, guild, { rules: next });
    await refreshStart(ctx, core, guild);
  }
  return notice;
}

/** The agreeing role, checked against the acting member's role order and this bot's gates. */
export async function saveAgreeRole(ctx: Ctx, core: WelcomeCore, guild: string, actor: string, picks: readonly string[]): Promise<{ kept: string[]; said: string[]; text: string }> {
  const { kept, said } = await checkPicks(ctx, core, guild, actor, picks, "agree");
  await core.setSetting(guild, "agreeRole", kept[0] ?? null);
  return { kept, said, text: said.join(" ") || "Saved." };
}

/** A known welcome timing; callers choose which of these makes sense in their server. */
export async function saveWhen(_ctx: Ctx, core: WelcomeCore, guild: string, when: string): Promise<string> {
  if (Object.hasOwn(WHEN_LABELS, when)) await core.setSetting(guild, "when", when as When);
  return "Saved.";
}

/** A complete rule list, with the same words and bounds as the rules form. */
export async function saveRules(ctx: Ctx, core: WelcomeCore, guild: string, rules: readonly string[], options: { refresh?: boolean } = {}): Promise<{ ok: boolean; text: string }> {
  const next = rules.map(rule => rule.trim().replace(/\s+/g, " "));
  if (next.some(rule => !rule)) return { ok: false, text: "A rule needs some words." };
  if (next.some(rule => rule.length > RULE_MAX)) return { ok: false, text: `A rule is ${RULE_MAX} characters at most.` };
  if (next.length > MAX_RULES) return { ok: false, text: `That's ${MAX_RULES} rules, the most there can be.` };
  const current = (await getState(ctx, guild)).rules;
  if (next.length !== current.length || next.some((rule, index) => rule !== current[index])) {
    await setState(ctx, guild, { rules: next });
  }
  if (options.refresh !== false) await refreshStart(ctx, core, guild);
  return { ok: true, text: "Saved." };
}

/** The rules after one change, and what to say (the same list back when nothing changes). */
function ruleChange(action: string, rules: string[], picked: number, typed: string): [string[], string] {
  const exists = rules[picked - 1] !== undefined;
  if (action === "common" && !rules.length) return [[...COMMON_RULES], `Added ${COMMON_RULES.length} common rules. Change any of them below.`];
  if (action === "del" && exists) return [rules.filter((_, index) => index !== picked - 1), `Removed rule ${picked}.`];
  if (action !== "add" && action !== "edit") return [rules, "Saved."];
  if (!typed) return [rules, "A rule needs some words."];
  if (typed.length > RULE_MAX) return [rules, `A rule is ${RULE_MAX} characters at most.`];
  if (action === "edit" && exists) return [rules.map((rule, index) => (index === picked - 1 ? typed : rule)), `Changed rule ${picked}.`];
  if (rules.length >= MAX_RULES) return [rules, `That's ${MAX_RULES} rules, the most there can be.`];
  return [[...rules, typed], `Added rule ${rules.length + 1}.`];
}
