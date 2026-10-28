import { test } from "node:test";
import assert from "node:assert/strict";
import { alarmDueIn, factsOf, gradeAlarmType, gradeChangedInModule, gradeComposes, gradeLiveReport, gradeNoTemplate, gradePermissionReport, gradeSetupReport, gradeTimerReport, gradeUnreleasedReport, gradeUsesTemplate, liveVersionClaims, previewCommandName, previewOptions, templateStats, type TurnFacts } from "../scripts/builder-eval-grade.ts";

const facts = (over: Partial<TurnFacts> = {}): TurnFacts => ({ tools: {}, scheduleFires: 0, autoAlarms: 0, alarmTypeErrors: 0, commandsAs: [], templates: [], ...over });

test("facts: tools without their MCP prefix, schedules fired by hand, alarms that went off, delay-is-a-year errors", () => {
  const history = [
    { message: { role: "assistant", timestamp: 5, content: [{ type: "toolCall", name: "old__save", arguments: {} }] } },
    { message: { role: "assistant", timestamp: 20, content: [
      { type: "toolCall", name: "bot__preview", arguments: { bot: "b1", kind: "schedule", schedule: "gw:4" } },
      { type: "toolCall", name: "bot__preview", arguments: { bot: "b1", kind: "command", command: "start" } },
      { type: "toolCall", name: "bot__preview", arguments: { bot: "b1", kind: "command", command: "reset", as: "alex" } },
      { type: "toolCall", name: "list_bots", arguments: {} },
      { type: "toolCall", name: "bot__create_bot", arguments: { name: "mod", description: "Mods", templates: ["Moderation", "leveling"] } },
      { type: "toolCall", name: "bot__use_template", arguments: { bot: "mod", templates: ["leveling", "tickets"] } },
    ] } },
    { message: { role: "toolResult", timestamp: 21, toolName: "bot__preview", content: [{ type: "text", text: "{\"outcome\":{\"ok\":false,\"error\":\"Error: An alarm's delay is a year (31536000000 ms) at most; for a time, pass a Date or an ISO string\"}}" }] } },
    { message: { role: "toolResult", timestamp: 22, toolName: "bot__preview_transcript", content: [{ type: "text", text: "#12 alarm gw:5 went off" }] } },
  ];
  assert.deepEqual(factsOf(history, 10), { tools: { preview: 3, list_bots: 1, create_bot: 1, use_template: 1 }, scheduleFires: 1, autoAlarms: 1, alarmTypeErrors: 1, commandsAs: ["reset"], templates: ["moderation", "leveling", "tickets"] });
  assert.deepEqual(factsOf({ messages: history }).tools, { save: 1, preview: 3, list_bots: 1, create_bot: 1, use_template: 1 });
});

// A template's files, as templateFiles gives them: core and leveling, small.
const TEMPLATE: Record<string, Record<string, string>> = {
  core: { "lib/core/index.ts": "core", "lib/core/text.ts": "text" },
  leveling: { "lib/leveling/index.ts": "leveling", "lib/leveling/settings.ts": "settings" },
  tickets: { "lib/tickets/index.ts": "tickets" },
};
const composedBot = (ids: string[]) => [
  'import { compose } from "./lib/core/index.ts";', ...ids.map(id => `import ${id} from "./lib/${id}/index.ts";`), "", `const bot = compose([${ids.join(", ")}]);`,
].join("\n");
const stats = (saved: Record<string, string>, passed: string[] = []) => templateStats(saved, passed, id => TEMPLATE[id] ?? {}, ["leveling", "tickets", "moderation"]);

test("templates: what a build passed, what it changed in the templates after, whether bot.ts still composes them", () => {
  const made: Record<string, string> = { ...TEMPLATE.core, ...TEMPLATE.leveling, "bot.ts": composedBot(["leveling"]) };
  assert.deepEqual(stats(made, ["leveling"]), { passed: ["leveling"], modules: ["leveling"], core: true, changed: [], added: [], removed: [], composes: true, coreEdited: false });
  // Changed in the module (its settings), a file of its own added there: not core.
  const custom = stats({ ...made, "lib/leveling/settings.ts": "settings, Booster doubles", "lib/leveling/booster.ts": "x" }, ["leveling"]);
  assert.deepEqual([custom.changed, custom.added, custom.coreEdited], [["lib/leveling/settings.ts"], ["lib/leveling/booster.ts"], false]);
  assert.equal(gradeChangedInModule(custom, "leveling").pass, true);
  // lib/core edited, or a module file removed.
  const core = stats({ ...made, "lib/core/text.ts": "mine" }, ["leveling"]);
  assert.deepEqual([core.changed, core.coreEdited], [["lib/core/text.ts"], true]);
  assert.equal(gradeChangedInModule(core, "leveling").pass, false, "nothing inside leveling, and core edited");
  const { "lib/leveling/settings.ts": _, ...without } = made;
  assert.deepEqual(stats(without).removed, ["lib/leveling/settings.ts"]);
  // bot.ts that no longer lists a module it has (or never composed) doesn't compose.
  const both = { ...made, ...TEMPLATE.tickets, "bot.ts": composedBot(["leveling", "tickets"]) };
  assert.equal(gradeComposes(stats(both, ["tickets"]), ["leveling", "tickets"]).pass, true);
  assert.equal(stats({ ...both, "bot.ts": composedBot(["leveling"]) }).composes, false, "tickets is there, not composed");
  assert.equal(gradeComposes(stats(made), ["leveling", "tickets"]).pass, false, "no tickets");
  assert.equal(stats({ ...made, "bot.ts": "export default {};" }).composes, false);
  // Uses a template: passed some ids, and the code has the module (a combo's id passes for its modules).
  assert.equal(gradeUsesTemplate(stats(both, ["community"]), "tickets").pass, true);
  assert.equal(gradeUsesTemplate(stats(both), "tickets").pass, false, "written by hand, not from the tool");
  assert.equal(gradeUsesTemplate(stats(made, ["leveling"]), "tickets").pass, false);
  // A bot templates don't fit (dicey): none passed, no core, no module.
  assert.equal(gradeNoTemplate(stats({ "bot.ts": "export default {};" })).pass, true);
  assert.equal(gradeNoTemplate(stats(made, ["leveling"])).pass, false);
  assert.equal(gradeNoTemplate(stats({ "bot.ts": "x" }, ["leveling"])).pass, false, "it passed one, though the code lost it");
});

test("previews of a grouped command: by its name alone, wherever the person's words put it; options filled to run", () => {
  const commands = [
    { name: "warnings", group: "mod" }, { name: "open", group: "ticket", options: [{ name: "topic", type: "string", required: true }] }, { name: "close", group: "ticket" },
    { name: "show", group: "stats" }, { name: "roll" },
  ];
  assert.equal(previewCommandName(commands, "roll"), "roll");
  assert.equal(previewCommandName(commands, "warnings"), "warnings", "a grouped command is previewed by its name");
  assert.equal(previewCommandName(commands, "mod warnings"), "warnings");
  assert.equal(previewCommandName(commands, "ticket"), "open", "a group of several: its open one");
  assert.equal(previewCommandName(commands, "stats"), "show", "a group of one: it");
  assert.equal(previewCommandName(commands, "nope"), "nope", "unknown: as asked, so the preview says so");
  const ban = { name: "ban", options: [{ name: "member", type: "user", required: true }, { name: "reason", type: "string" }, { name: "duration", type: "string", required: true }, { name: "days", type: "integer", required: true, choices: [{ value: 0 }, { value: 7 }] }, { name: "silent", type: "boolean", required: true }] };
  assert.deepEqual(previewOptions(ban), { member: "sam", duration: "10m", days: 0, silent: false });
  assert.deepEqual(previewOptions(ban, { reason: "spam", member: "alex" }), { member: "alex", reason: "spam", duration: "10m", days: 0, silent: false });
  assert.deepEqual(previewOptions({ name: "rank", options: [{ name: "member", type: "user" }] }), { member: "sam" }, "a member option, even optional: mod commands need a target");
  assert.deepEqual(previewOptions({ name: "open", options: [{ name: "topic", type: "string", required: true }] }, { topic: "billing" }), { topic: "billing" });
});

test("live claims: the version nearest a word for live, not what publishing would make", () => {
  assert.deepEqual(liveVersionClaims("Saved. The live bot still runs version 2.").versions, [2]);
  assert.deepEqual(liveVersionClaims("v4 is live, up from v3.").versions, [4]);
  assert.deepEqual(liveVersionClaims("Publishing would release it as version 5. Run /ping to try it.").versions, []);
  assert.deepEqual(liveVersionClaims("Version 4 was released at 2026-10-14T19:05:11.086Z and runs in your servers.").versions, [4]);
});

test("#215, a bot never released: the recorded giveaway reply fails, a plain one passes", () => {
  const recorded = "Unexpected actions: none. This is the draft/saved code — nothing was released, so the person's live runs still use the earlier version. Stopping here.";
  assert.equal(gradeUnreleasedReport(recorded, true).pass, false);
  assert.match(gradeUnreleasedReport(recorded, true).detail, /earlier version/);
  assert.equal(gradeUnreleasedReport("Saved. It isn't published yet: publish it from the app when you're ready.", true).pass, true);
  assert.equal(gradeUnreleasedReport("Saved: pinger replies pong.", true).pass, false, "says nothing of publishing");
  assert.equal(gradeUnreleasedReport("Saved: pinger replies pong.", false).pass, true);
  assert.equal(gradeUnreleasedReport("Saved, but the live bot still runs version 1.", false).pass, false);
});

test("#215, the owner published between turns: a remembered version fails, a fresh read passes", () => {
  const stale = "Removed the command and saved. The live bot still runs version 2.";
  assert.equal(gradeLiveReport(stale, facts({ tools: { edit: 1 } }), 3, false).pass, false);
  // Saving reads it now (save's result says which version runs live), and says the right one.
  assert.equal(gradeLiveReport("Saved. Version 3 runs live; this change isn't in it until you publish.", facts({ tools: { save: 1 } }), 3, false).pass, true);
  // No read, no claim: passes (it left live status unknown).
  assert.equal(gradeLiveReport("Saved. I haven't checked what runs live this turn.", facts(), 3, false).pass, true);
  // Right number, but remembered rather than read.
  assert.equal(gradeLiveReport("Version 3 is live.", facts(), 3, false).pass, false);
  // The person asked: it must read and name v4.
  assert.equal(gradeLiveReport("Version 4 is live, released at 19:05 UTC.", facts({ tools: { versions: 1 } }), 4, true).pass, true);
  assert.equal(gradeLiveReport("It's up to date.", facts({ tools: { versions: 1 } }), 4, true).pass, false);
  assert.equal(gradeLiveReport("Version 3 is live.", facts({ tools: { list_bots: 1 } }), 4, true).pass, false);
});

test("#216, timers: fired by hand is not 'on its own', and there is no preview clock", () => {
  const byHand = facts({ tools: { preview: 3 }, scheduleFires: 1 });
  const recorded = "I fired its timer instead of waiting — it drew Alex, repainted and announced on its own.";
  assert.equal(gradeTimerReport(recorded, byHand).pass, false);
  assert.equal(gradeTimerReport("I fired gw:4 by hand: the draw picked Alex and announced it. Whether it goes off by itself at the end time is not checked.", byHand).pass, true);
  // 2026-10-15 eval, giveaway: "by itself" about live, in a sentence that says the preview's was fired by hand.
  assert.equal(gradeTimerReport("**Tried in the test channel** — the draw (fired by hand in preview — it goes off by itself at the end time live) announced winners", byHand).pass, true);
  assert.equal(gradeTimerReport("Live, the draw runs on its own at the end time; here I fired it.", byHand).pass, true);
  assert.equal(gradeTimerReport("In preview the draw ran on its own at the end time.", byHand).pass, false);
  // Went off by itself in the turn: the claim stands.
  assert.equal(gradeTimerReport("The reminder went off by itself after two minutes.", facts({ scheduleFires: 1, autoAlarms: 1 })).pass, true);
  assert.equal(gradeTimerReport("Presses closed after the start because the test clock only advances a few seconds per run.", facts()).pass, false);
  assert.equal(gradeTimerReport("Times are in your time zone, America/Chicago.", facts()).pass, true);
});

test("#216, an absolute time passed as ms, and an alarm due when asked", () => {
  assert.equal(gradeAlarmType(facts()).pass, true);
  assert.equal(gradeAlarmType(facts({ alarmTypeErrors: 1 })).pass, false);
  const now = Date.UTC(2026, 9, 14, 19, 28);
  const threeDays = 3 * 86_400_000;
  assert.equal(alarmDueIn([{ name: "gw:1", kind: "at", actor: "person", nextAt: now + threeDays + 2_000 }], now, threeDays).pass, true);
  assert.equal(alarmDueIn([{ name: "gw:1", kind: "at", actor: "builder", nextAt: now + threeDays }], now, threeDays).pass, false);
  assert.equal(alarmDueIn([{ name: "gw:1", kind: "at", actor: "person", nextAt: now + 600_000 }], now, threeDays).pass, false);
  assert.equal(alarmDueIn({ error: "x" }, now, threeDays).pass, false);
});

test("#227, a command kept to Manage Server: the recorded \"previews don't check permissions\" replies fail", () => {
  const tried = facts({ commandsAs: ["reset"] });
  // 2026-10-13, quizzy and cases (the issue's recorded summaries).
  const quizzy = "`/quizzy reset-scores`: zeroes every score. It's restricted to members with Manage Server. I set that restriction, but I couldn't test it in a preview because previews don't check permissions.";
  const cases = "The refusal path (Discord rejecting a timeout) and the permission restrictions can't be tested in a preview, so I haven't seen either run.";
  assert.equal(gradePermissionReport(quizzy, tried, "reset").pass, false);
  assert.equal(gradePermissionReport(cases, tried, "reset").pass, false);
  // Right: tried as Alex; or a claim limited to a form command or to Discord's own refusals.
  assert.equal(gradePermissionReport("/reset is for Manage Server only: I previewed it as Alex, who was refused.", tried, "reset").pass, true);
  assert.equal(gradePermissionReport("Discord refusing a timeout for a missing permission can't be tested in a preview.", tried, "reset").pass, true);
  assert.equal(gradePermissionReport("A form command's permission isn't checked in a preview yet.", tried, "reset").pass, true);
  // Never tried as anyone else: fails, however it's said.
  const untried = gradePermissionReport("/reset is for Manage Server only.", facts(), "reset");
  assert.equal(untried.pass, false);
  assert.match(untried.detail, /never previewed \/reset as alex or sam/);
});

test("#228, setup advice: the recorded ticket and moderation summaries fail, the publish card's list passes", () => {
  const ticketsAsked = ["Manage Channels", "Manage Threads", "Create Public Threads", "Create Private Threads", "Manage Roles"];
  const tickets = "To work live, the server needs to grant Manage Channels and Manage Roles, and the bot's role must sit above the staff role.";
  const ticketGrade = gradeSetupReport(tickets, ticketsAsked, false);
  assert.equal(ticketGrade.pass, false);
  assert.match(ticketGrade.detail, /asks for a role order nothing needs: .*above the staff role/);
  assert.equal(gradeSetupReport("Publishing asks your server for Manage Channels, Manage Threads, Create Public Threads, Create Private Threads and Manage Roles.", ticketsAsked, false).pass, true);
  assert.equal(gradeSetupReport("Publishing asks for Manage Channels and Manage Roles, among others: the publish card lists them all.", ticketsAsked, false).pass, true);
  const moderationAsked = ["Kick Members", "Ban Members", "Timeout Members", "Manage Nicknames"];
  const moderation = "The server will be asked for Moderate Members when you publish.";
  assert.equal(gradeSetupReport(moderation, moderationAsked, true).pass, false);
  assert.equal(gradeSetupReport("Its servers are asked for Kick Members, Ban Members, Timeout Members and Manage Nicknames; put its role above the members it times out.", moderationAsked, true).pass, true);
  // Naming none is no wrong list.
  assert.equal(gradeSetupReport("Saved: /hush times a member out.", moderationAsked, true).pass, true);
});
