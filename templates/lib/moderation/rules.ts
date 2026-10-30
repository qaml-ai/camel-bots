// /mod rules: the server's rules in one private panel that edits itself. A rule's page leads with what most owners
// change (what happens, on or off), then the rest under "More". Add a rule (the AI checks it), import them from the
// rules channel (one ctx.ai call), test a message, and the Strikes page (one select per number of strikes, which
// writes the Strike steps setting). Changes need Manage Server, as the command does.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage, Row, Select } from "camel-bots";
import { card, COLORS, escapeMarkdown, fitText, privately, timestamp } from "../core/index.ts";
import { MAX_AI_RULES, MAX_RULES, SENSITIVITY, TRIAL_MS, type Response, type Sensitivity } from "./config.ts";
import { RESPONSES, RULE_FIXED, dateStamp, lengthWords, quoted } from "./copy.ts";
import { actLine, deleteRow, gentleUntil, readServer, rowOf, rulesOf, saveRow, saveRule, type Rule, type Server } from "./server.ts";
import { runCheck, type Facts } from "./checks.ts";
import { outcome, questionsFor } from "./ai.ts";
import { parseSteps, stepsText, type Step } from "./strikes.ts";
import { button } from "./cases.ts";
import { mayDo } from "./exempt.ts";
import type { ModCore, ModSettings } from "./settings.ts";

const SENSE_WORDS: Readonly<Record<Sensitivity, string>> = { strict: "Strict", balanced: "Balanced", relaxed: "Relaxed" };
const LENGTHS: ReadonlyArray<[string, number]> = [["5 minutes", 300_000], ["1 hour", 3_600_000], ["1 day", 86_400_000], ["1 week", 604_800_000], ["28 days", 28 * 86_400_000]];
const id = (...parts: Array<string | number>) => `moderation:rules:${parts.join(":")}`;

/** Rules whose response is fixed by what they are (respond.ts): Protect minors, and Check on people at risk. */
const FIXED_RULES = ["minors", "selfharm"];
const alwaysText = (rule: string) => RULE_FIXED[rule as "minors" | "selfharm"];

/** AI rules that count against the most one check can ask: those turned on. */
const aiRulesOn = (server: Server) => server.rules.filter(rule => rule.kind === "ai" && rule.on).length;
const tooMany = `This server has ${MAX_AI_RULES} AI rules on, the most one check can ask. Turn one off or delete one first.`;
const tooManyRules = `This server has ${MAX_RULES} rules, the most the list can hold. Delete one of your own first.`;

/** "Delete it and time them out (1 hour)". */
const responseText = (rule: Pick<Rule, "response" | "timeoutFor">) => `${RESPONSES[rule.response]}${rule.response === "timeout" ? ` (${lengthWords(rule.timeoutFor)})` : ""}`;

/** Each rule's cases this week, and how many staff undid. */
async function weekCounts(ctx: Ctx, guild: string): Promise<Map<string, { n: number; undone: number }>> {
  const rows = await ctx.sql.query<{ rule_id: string; n: number; undone: number }>(
    "select rule_id, count(*) as n, sum(status = 'undone') as undone from moderation_cases where guild_id = ? and at > ? and rule_id != '' group by rule_id", guild, Date.now() - 7 * 86_400_000);
  return new Map(rows.map(row => [row.rule_id, row]));
}

export async function rulesCommand(event: CommandEvent, ctx: Ctx, core: ModCore): Promise<void> {
  const server = await readServer(ctx, event.guild!);
  await ctx.reply({ ...(await rulesPanel(ctx, server)), ephemeral: true });
}

/** The rules panel: every rule, one line each, and the select to open one. */
export async function rulesPanel(ctx: Ctx, server: Server, notice?: string): Promise<LayoutMessage> {
  const counts = await weekCounts(ctx, server.guild);
  const line = (rule: Rule) => `${rule.on ? "✅" : "⬜"} **${escapeMarkdown(rule.name)}** · ${responseText(rule)}${counts.get(rule.id)?.n ? ` · ${counts.get(rule.id)!.n} this week` : ""}`;
  const ai = server.rules.filter(rule => rule.kind === "ai"), code = server.rules.filter(rule => rule.kind === "code");
  const on = server.rules.filter(rule => rule.on).length, gentle = gentleUntil(server);
  const options = [...server.rules.slice(0, MAX_RULES).map(rule => ({ label: fitText(rule.name, 100), value: rule.id, description: fitText(responseText(rule), 100) })), { label: "Strikes and timeouts", value: "strikes", description: "What each number of strikes brings, and how long they last." }];
  return card({
    title: "Rules", color: COLORS.brand,
    text: [
      ...(notice ? [notice] : []),
      `-# ${on} on · ${ai.filter(rule => rule.on).length} checked by the AI${gentle ? ` · gentle until ${dateStamp(gentle)}` : ""}`,
      `**Checked by the AI**\n${ai.map(line).join("\n")}`,
      `**Built-in checks**\n${code.map(line).join("\n")}`,
      ...often(server, counts),
    ],
    rows: [
      { type: "row", components: [{ type: "select", customId: id("pick"), placeholder: "Change a rule…", options }] },
      { type: "row", components: [button(id("add"), "Add a rule", "primary", "moderation-rule"), button(id("import"), "Import from your rules channel"), button(id("test"), "Test a message", "secondary", "moderation-test")] },
    ],
  });
}

/** A rule undone more often than not lately gets a line. */
function often(server: Server, counts: Map<string, { n: number; undone: number }>): string[] {
  return server.rules.filter(rule => (counts.get(rule.id)?.n ?? 0) >= 4 && counts.get(rule.id)!.undone * 2 > counts.get(rule.id)!.n)
    .map(rule => `⚠️ **${escapeMarkdown(rule.name)}** · Often wrong. Make it Relaxed, or change its words.`);
}

/** A rule's page: what happens and on or off first, then How sure, skips, only-in, first time forgiven, what it learned. */
async function rulePage(ctx: Ctx, server: Server, rule: Rule, notice?: string): Promise<LayoutMessage> {
  const counts = (await weekCounts(ctx, server.guild)).get(rule.id);
  const ai = rule.kind === "ai";
  const what: Select = { type: "select", customId: id("resp", rule.id), placeholder: responseText(rule), options: [
    ...(["watch", "delete", "strike", "strike2"] as Response[]).map(value => ({ label: RESPONSES[value]!, value })),
    ...LENGTHS.map(([label, ms]) => ({ label: `Delete it and time them out (${label})`, value: `timeout:${ms}` })),
  ] };
  const rows: Row[] = [
    ...(FIXED_RULES.includes(rule.id) ? [] : [{ type: "row" as const, components: [what] }]),
    { type: "row", components: [button(id("onoff", rule.id), rule.on ? "Turn off" : "Turn on"), button(id("test"), "Test a message", "secondary", "moderation-test"), ...(ai ? [button(id("words", rule.id), "Change the words", "secondary", "moderation-rule")] : []), button(id("back"), "Back")] },
  ];
  if (ai) rows.push({ type: "row", components: [{ type: "select", customId: id("sens", rule.id), placeholder: `How sure the AI must be: ${SENSE_WORDS[rule.sensitivity]}`, options: (Object.keys(SENSITIVITY) as Sensitivity[]).map(value => ({ label: SENSE_WORDS[value], value, description: `Acts from ${Math.round(SENSITIVITY[value].act * 100)}% sure, asks from ${Math.round(SENSITIVITY[value].ask * 100)}%.` })) }] });
  rows.push({ type: "row", components: [{ type: "roleSelect", customId: id("skiproles", rule.id), placeholder: "Roles this rule skips", min: 0, max: 10, defaults: rule.skipRoles }] });
  rows.push({ type: "row", components: [{ type: "channelSelect", customId: id("skipch", rule.id), placeholder: "Channels this rule skips", min: 0, max: 10, defaults: rule.skipChannels, channelTypes: ["text", "announcement", "forum", "voice"] }] });
  rows.push({ type: "row", components: [{ type: "channelSelect", customId: id("only", rule.id), placeholder: "Only in some channels (empty: everywhere)", min: 0, max: 10, defaults: rule.onlyChannels, channelTypes: ["text", "announcement", "forum", "voice"] }] });
  if (rule.examples.length) rows.push({ type: "row", components: [{ type: "select", customId: id("forgetone", rule.id), placeholder: "Forget an example…", options: rule.examples.map((example, index) => ({ label: fitText(example.text || "…", 100), value: String(index), description: fitText(`From ${example.byName}'s undo`, 100) })) }] });
  rows.push({ type: "row", components: [
    button(id("free", rule.id), `First time forgiven: ${rule.firstFree ? "on" : "off"}`),
    ...(rule.examples.length || rule.nudge ? [button(id("forget", rule.id), "Forget what it learned")] : []),
    ...(rule.own ? [button(id("del", rule.id), "Delete this rule", "danger")] : []),
  ] });
  const learned = rule.examples.map(example => `'${escapeMarkdown(example.text)}' · from ${escapeMarkdown(example.byName)}'s undo · ${timestamp(example.at)}`);
  const removes = Math.round(actLine(rule, server) * 100), base = Math.round(SENSITIVITY[rule.sensitivity].act * 100);
  return card({
    title: rule.name, color: rule.on ? COLORS.brand : COLORS.muted,
    text: [
      ...(notice ? [notice] : []),
      rule.meaning,
      ...(FIXED_RULES.includes(rule.id) ? [alwaysText(rule.id)] : []),
      `-# ${ai ? `Checked by the AI · ${SENSE_WORDS[rule.sensitivity]} · removes from ${removes}% sure` : "A built-in check"}${counts?.n ? ` · ${counts.n} this week${counts.undone ? `, ${counts.undone} undone` : ""}` : ""}`,
      ...(ai && (rule.nudge || learned.length) ? [`It now removes from ${removes}% sure (${SENSE_WORDS[rule.sensitivity]} starts at ${base}%).${learned.length ? `\n${learned.join("\n")}` : ""}`] : []),
      ...(rule.trialUntil > Date.now() ? ["For the next 24 hours this rule asks staff before acting."] : []),
      ...(ai ? [`${quoted(`${rule.name}\n${rule.meaning}`)}\nTo change them, copy this, press Change the words, and paste. A box left empty keeps what it was.`] : []),
    ],
    rows,
  });
}

/** The Strikes page: one select per number of strikes (writing Strike steps), and how long strikes last. */
function strikesPage(settings: ModSettings, notice?: string): LayoutMessage {
  const steps = parseSteps(settings.steps).steps;
  const choices = [["Nothing yet", "none"], ["Time out 10 minutes", "10m"], ["Time out 1 hour", "1h"], ["Time out 1 day", "1d"], ["Time out 1 week", "7d"], ["Kick", "kick"], ["Ban", "ban"]] as const;
  const now = (at: number) => { const step = steps.find(found => found.at === at); return step ? choices.find(([, value]) => stepsText([step]).endsWith(value))?.[0] ?? stepsText([step]) : "Nothing yet"; };
  const rows: Row[] = [2, 3, 4, 5, 6].map(at => ({ type: "row", components: [{ type: "select", customId: id("step", at), placeholder: `At ${at} strikes: ${now(at)}`, options: choices.map(([label, value]) => ({ label, value })) }] }));
  rows.push({ type: "row", components: [{ type: "select", customId: id("lasts"), placeholder: `Strikes last ${lengthWords(settings.strikesLast)}`, options: [["7 days", 7], ["30 days", 30], ["90 days", 90], ["1 year", 365]].map(([label, days]) => ({ label: String(label), value: String(days) })) }] });
  rows.push({ type: "row", components: [button(id("back"), "Back")] });
  const removes = steps.some(step => step.kind !== "timeout");
  return card({ title: "Strikes and timeouts", color: COLORS.brand, rows, text: [...(notice ? [notice] : []), `Now: ${settings.steps || "nothing"}.`, ...(removes ? ["The bot will then kick or ban by itself. It DMs them first."] : [])] });
}

/** A click or form on the panel (customId moderation:rules:<what>:<rule>). */
export async function rulesClick(event: InteractionEvent, ctx: Ctx, core: ModCore, parts: string[]): Promise<void> {
  const guild = event.guild!;
  const [, what = "", ruleId = ""] = parts;
  const server = await readServer(ctx, guild);
  if (!(await mayDo(ctx, server, event.user.id, "manageServer"))) return void (await ctx.reply(privately("Changing the rules needs Manage Server.")));
  const settings = await core.settings(guild);
  const show = async (message: LayoutMessage) => (event.message ? ctx.discord.edit(event.message.id, message) : ctx.reply({ ...message, ephemeral: true }));
  const rule = server.rules.find(found => found.id === (ruleId || event.values?.[0]));
  const value = event.values ?? [];
  if (what === "pick") return void (await show(value[0] === "strikes" ? strikesPage(settings) : rule ? await rulePage(ctx, server, rule) : await rulesPanel(ctx, server)));
  if (what === "back") return void (await show(await rulesPanel(ctx, server)));
  if (what === "test") return void (await ctx.reply(privately(await testMessage(ctx, server, settings, event.fields?.text ?? ""))));
  if (what === "add") return addRule(event, ctx, server, show);
  if (what === "import" || what === "imch" || what === "imwelcome" || what === "imadd") return importRules(event, ctx, core, server, what, show);
  if (what === "step" || what === "lasts") {
    if (what === "lasts") await core.setSetting(guild, "strikesLast", Number(value[0] ?? 30) * 86_400_000);
    else await core.setSetting(guild, "steps", stepsWith(parseSteps(settings.steps).steps, Number(ruleId), value[0] ?? "none"));
    return void (await show(strikesPage(await core.settings(guild), "Saved.")));
  }
  if (!rule) return void (await show(await rulesPanel(ctx, server, "That rule is gone.")));
  let notice = "Saved.";
  const fixed = FIXED_RULES.includes(rule.id);
  if (what === "resp") {
    const [response, ms] = (value[0] ?? "").split(":");
    if (fixed) notice = alwaysText(rule.id);
    else await saveRule(ctx, server, rule.id, { response: response as Response, ...(ms ? { timeoutFor: Number(ms) } : {}) });
  } else if (what === "onoff") {
    if (!rule.on && rule.kind === "ai" && aiRulesOn(server) >= MAX_AI_RULES) notice = tooMany;
    else await saveRule(ctx, server, rule.id, { on: !rule.on });
  }
  else if (what === "sens") await saveRule(ctx, server, rule.id, { sensitivity: (value[0] ?? "balanced") as Sensitivity });
  else if (what === "skiproles") await saveRule(ctx, server, rule.id, { skipRoles: value.slice(0, 10) });
  else if (what === "skipch") await saveRule(ctx, server, rule.id, { skipChannels: value.slice(0, 10) });
  else if (what === "only") await saveRule(ctx, server, rule.id, { onlyChannels: value.slice(0, 10) });
  else if (what === "free") await saveRule(ctx, server, rule.id, { firstFree: !rule.firstFree });
  else if (what === "forget") await saveRule(ctx, server, rule.id, { nudge: 0, examples: [] });
  else if (what === "forgetone") await saveRule(ctx, server, rule.id, { examples: rule.examples.filter((_, index) => String(index) !== value[0]) });
  else if (what === "words") {
    const name = (event.fields?.name ?? "").trim(), meaning = (event.fields?.meaning ?? "").trim();
    const response = fixed ? undefined : event.selected?.response?.[0] as Response | undefined;
    await saveRule(ctx, server, rule.id, { ...(name ? { name: fitText(name, 40) } : {}), ...(meaning ? { meaning: fitText(meaning, 300) } : {}), ...(response ? { response } : {}), ...(name || meaning ? { reworded: true, trialUntil: Date.now() + TRIAL_MS } : {}) });
    if (name || meaning) notice = "Saved. For the next 24 hours this rule asks staff before acting.";
  } else if (what === "del" && rule.own) {
    return void (await show(card({ title: `Delete ${rule.name}?`, text: "It stops being checked, and what it learned is gone.", rows: [{ type: "row", components: [button(id("delyes", rule.id), "Delete it", "danger"), button(id("pick", rule.id), "Cancel")] }] })));
  } else if (what === "delyes" && rule.own) {
    await deleteRow(ctx, guild, `rule:${rule.id}`);
    server.rows.delete(`rule:${rule.id}`);
    server.rules = rulesOf(server.rows);
    return void (await show(await rulesPanel(ctx, server, `Deleted ${rule.name}.`)));
  }
  await show(await rulePage(ctx, server, server.rules.find(found => found.id === rule.id) ?? rule, notice));
}

/** The steps with `at` set to `choice` (none removes it); a ban drops the steps after it. */
function stepsWith(steps: readonly Step[], at: number, choice: string): string {
  const kept = steps.filter(step => step.at !== at);
  if (choice !== "none") kept.push({ at, kind: choice === "kick" ? "kick" : choice === "ban" ? "ban" : "timeout", ms: { "10m": 600_000, "1h": 3_600_000, "1d": 86_400_000, "7d": 604_800_000 }[choice] ?? 0 });
  const sorted = kept.sort((a, b) => a.at - b.at);
  const ban = sorted.find(step => step.kind === "ban");
  return stepsText(ban ? sorted.filter(step => step.at <= ban.at) : sorted);
}

/** Add a rule (the form): an AI rule of the server's own, in trial for 24 hours. */
async function addRule(event: InteractionEvent, ctx: Ctx, server: Server, show: (message: LayoutMessage) => Promise<unknown>): Promise<void> {
  const name = (event.fields?.name ?? "").trim(), meaning = (event.fields?.meaning ?? "").trim();
  if (!name || !meaning) return void (await ctx.reply(privately("A new rule needs a name and what it means.")));
  if (aiRulesOn(server) >= MAX_AI_RULES) return void (await ctx.reply(privately(tooMany)));
  if (server.rules.length >= MAX_RULES) return void (await ctx.reply(privately(tooManyRules)));
  const n = Math.max(0, ...server.rules.filter(rule => rule.own).map(rule => Number(rule.id.slice(7)) || 0)) + 1;
  const response = (event.selected?.response?.[0] as Response | undefined) ?? "strike";
  await saveRule(ctx, server, `custom-${n}`, { name: fitText(name, 40), meaning: fitText(meaning, 300), response, trialUntil: Date.now() + TRIAL_MS, n });
  await show(await rulePage(ctx, server, server.rules.find(rule => rule.id === `custom-${n}`)!, "Added. Press Test a message to try it."));
}

/** Test a message: the built-in checks and both AI passes on the text alone; nothing is kept. */
export async function testMessage(ctx: Ctx, server: Server, settings: ModSettings, text: string): Promise<string> {
  const facts: Facts = { text, files: [], recent: 1, same: 1, brandNew: false };
  const rules = server.rules.filter(rule => rule.on);
  const code = rules.find(rule => rule.kind === "code" && runCheck(rule.id, facts, settings));
  const ai = rules.filter(rule => rule.kind === "ai");
  const lines: string[] = [];
  let verdict = null;
  if (ai.length) {
    const first = await ctx.decide({ state: text, questions: questionsFor(ai, false) });
    // Both passes, without the conversation around it: a real message can come out a little different.
    const second = await ctx.decide({ state: { message: text, before: [], replyTo: null }, questions: questionsFor(ai, true) });
    const sureness = (rule: Rule) => Math.round(((second.answers[rule.id] as { noul?: number } | undefined)?.noul ?? (first.answers[rule.id] as { noul?: number } | undefined)?.noul ?? 0) * 100);
    for (const rule of ai.filter(one => sureness(one) > 30).sort((a, b) => sureness(b) - sureness(a))) {
      const sure = sureness(rule), line = Math.round(actLine(rule, server) * 100);
      lines.push(`**${escapeMarkdown(rule.name)}** · ${sure >= line ? `the AI is ${sure}% sure · removes from ${line}%` : `${sure}% sure`}`);
    }
    verdict = outcome(ai, second.answers, server, 0);
  }
  lines.push(code ? `**${escapeMarkdown(code.name)}** caught it.` : "No built-in check matched.");
  const hit = code ?? verdict?.rule;
  const act = code || verdict?.act;
  const result = !hit ? "Nothing would happen." : hit.id === "selfharm" ? RULE_FIXED.testSelfharm : hit.id === "minors" ? RULE_FIXED.testMinors
    : !act || hit.response === "watch" ? "This would stay up, and staff would be asked."
    : hit.response === "strike2" ? "This would be removed, with 2 strikes." : hit.response === "strike" ? "This would be removed, with a strike."
      : hit.response === "timeout" ? `This would be removed, and they'd be timed out for ${lengthWords(hit.timeoutFor)}.` : "This would be removed.";
  lines.push(`**${result}**`, "-# Tests aren't kept and don't count against anyone.");
  return lines.join("\n");
}

/** Import from the rules channel: pick it (or welcome's rules), one ctx.ai call to split it into rules, a preview, then add the new ones. */
async function importRules(event: InteractionEvent, ctx: Ctx, core: ModCore, server: Server, what: string, show: (message: LayoutMessage) => Promise<unknown>): Promise<void> {
  const guild = server.guild;
  if (what === "import") {
    const welcome = await core.module("welcome")?.rules(guild);
    return void (await show(card({ title: "Import your rules", text: "Which channel has your rules?", rows: [
      ...(welcome?.length ? [{ type: "row" as const, components: [button(id("imwelcome"), "Use the rules on your welcome card", "primary")] }] : []),
      { type: "row", components: [{ type: "channelSelect", customId: id("imch"), placeholder: "Which channel has your rules?", channelTypes: ["text", "announcement"] }] },
      { type: "row", components: [button(id("back"), "Cancel")] },
    ] })));
  }
  if (what === "imadd") {
    const found = rowOf<{ rules: Array<{ name: string; meaning: string }> } | null>(server.rows, "import", null);
    let added = 0;
    for (const rule of found?.rules ?? []) {
      if (aiRulesOn(server) >= MAX_AI_RULES || server.rules.length >= MAX_RULES) break;
      const n = Math.max(0, ...server.rules.filter(one => one.own).map(one => Number(one.id.slice(7)) || 0)) + 1;
      await saveRule(ctx, server, `custom-${n}`, { name: rule.name, meaning: rule.meaning, response: "strike", trialUntil: Date.now() + TRIAL_MS, n });
      added++;
    }
    await deleteRow(ctx, guild, "import");
    return void (await show(await rulesPanel(ctx, server, `Added ${added} rules. For the next 24 hours they ask staff before acting.`)));
  }
  let text = "", where = "your welcome card";
  if (what === "imwelcome") text = ((await core.module("welcome")?.rules(guild)) ?? []).join("\n");
  else {
    const channel = event.values?.[0] ?? "";
    where = `<#${channel}>`;
    try {
      const messages = await ctx.discord.fetchMessages(channel, { limit: 20 });
      text = fitText(messages.filter(message => !message.author.bot).map(message => message.content).join("\n\n"), 8000);
    } catch {
      return void (await show(await rulesPanel(ctx, server, `The bot can't read ${where}. Add it there first, or pick another channel.`)));
    }
  }
  const mine = server.rules.map(rule => `${rule.id}: ${rule.name}. ${rule.meaning}`).join("\n");
  let found: Array<{ name: string; meaning: string; checkable: boolean; covered: string | null }> = [];
  try {
    const answer = await ctx.ai({ json: true, system: "You turn a Discord server's rules into a list. Answer JSON only: {\"rules\":[{\"name\":\"at most 40 characters\",\"meaning\":\"at most 300 characters\",\"checkable\":true if a bot can tell from one message that it was broken,\"covered\":\"the id of one of the bot's rules that already covers it, or null\"}]}. At most 12 rules.", prompt: `The bot's rules:\n${mine}\n\nThe server's rules:\n${text}` });
    const rules = (answer.json as { rules?: unknown } | undefined)?.rules;
    if (!Array.isArray(rules)) throw new Error("no rules");
    found = rules.slice(0, 12).filter((rule): rule is { name: string; meaning: string; checkable: boolean; covered: string | null } => typeof rule?.name === "string" && typeof rule?.meaning === "string")
      .map(rule => ({ name: fitText(rule.name, 40), meaning: fitText(rule.meaning, 300), checkable: rule.checkable !== false, covered: typeof rule.covered === "string" && server.rules.some(one => one.id === rule.covered) ? rule.covered : null }));
    if (!found.length) throw new Error("no rules");
  } catch {
    return void (await show(await rulesPanel(ctx, server, `Couldn't read rules from ${where}. Add them one by one with Add a rule.`)));
  }
  const fresh = found.filter(rule => rule.checkable && !rule.covered), covered = found.filter(rule => rule.covered), not = found.filter(rule => !rule.checkable);
  await saveRow(ctx, guild, "import", { rules: fresh, at: Date.now() });
  const names = (rules: typeof found) => rules.map(rule => rule.name).join(", ");
  await show(card({
    title: "Import your rules",
    text: [
      `Found ${found.length} rules in ${where}. ${fresh.length} are new to the bot.${covered.length ? ` ${covered.length} are already covered (${names(covered)}).` : ""}${not.length ? ` ${not.length} can't be checked from one message (${names(not)}).` : ""}`,
      fresh.map(rule => `**${escapeMarkdown(rule.name)}** · ${escapeMarkdown(rule.meaning)}`).join("\n"),
    ],
    rows: [{ type: "row", components: [...(fresh.length ? [button(id("imadd"), `Add the ${fresh.length} new rules`, "primary")] : []), button(id("back"), "Cancel")] }],
  }));
}
