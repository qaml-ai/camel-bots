// The web mock's copy of moderation's dashboard (`?mockPages=template`, web/src/api/mock/pages-template*.ts), held to
// the module, so the pictures critics judge show this page with these handlers' answers:
// - the page's tree, compiled with the bot's real manifest, is tests/fixtures/pages/template/moderation.json, which
//   the mock copies (web/src/api/mock/pages-template.test.ts holds the copy to it, byte for byte);
// - the handlers' shapes, as src/templates/released-ui.ts currentUi() reads them, are moderation-ui.json, which the
//   web test holds every mock answer to;
// - the mock's words (pages-template-words.ts) are copy.ts's.
// When the page or a handler changes, these fail until the fixture is written again and the copy redone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { currentUi } from "../src/templates/released-ui.ts";
import { checkBotClean } from "./template-harness.ts";
import { pool, skip } from "./templates-moderation-rig.ts";
import * as copy from "../templates/lib/moderation/copy.ts";
import { plural } from "../templates/lib/core/index.ts";
import * as mock from "../web/src/api/mock/pages-template-words.ts";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const fixture = (name: string) => readFileSync(new URL(`./fixtures/pages/template/${name}`, import.meta.url), "utf8");
/** As the fixtures hold a value: two spaces, one newline at the end. Comparing text compares the bytes. */
const bytesOf = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const AGAIN = "write tests/fixtures/pages/template/ again, then copy moderation.json into web/src/api/mock/pages-template-trees.ts";

test("the mock's moderation page is the page the module ships, compiled with the bot's real manifest", { skip, timeout: 300_000 }, async () => {
  const { files } = await assembleTemplate(["moderation"]);
  assert.equal(files["ui/moderation.tsx"], readFileSync(new URL("../templates/lib/moderation/page.tsx", import.meta.url), "utf8"));
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
  const page = checked.pages?.find(found => found.id === "moderation");
  assert.ok(page, "the bot has the moderation page");
  assert.equal(bytesOf(page), fixture("moderation.json"), `templates/lib/moderation/page.tsx changed: ${AGAIN}`);
});

test("the shapes the mock's answers are held to are moderation's handlers' own", async () => {
  const ui = (await currentUi()).moderation;
  assert.ok(ui, "moderation has page handlers");
  assert.equal(bytesOf(ui), fixture("moderation-ui.json"), `a handler of templates/lib/moderation/dashboard.ts changed: ${AGAIN}, and bring pages-template.ts to it`);
});

/** What to call each of the mock's word functions with, by its name in copy.ts. Both must say the same. */
const SAMPLES: Record<string, unknown[][]> = {
  plural: [[1, "case"], [1240, "case"], [2, "box", "boxes"]],
  lengthWords: [[10 * MINUTE], [HOUR], [DAY], [7 * DAY], [28 * DAY], [90 * MINUTE], [30_000]],
  leftWords: [[58 * MINUTE], [3 * HOUR + 1], [2 * DAY], [10_000]],
  stepWords: [[{ kind: "timeout", ms: 10 * MINUTE }], [{ kind: "timeout", ms: 7 * DAY }], [{ kind: "kick", ms: 0 }]],
  agoWords: [[4 * MINUTE], [30_000], [3 * DAY], [400 * DAY]],
  reasonFor: [[{ id: "scam", kind: "code", name: "No scam links" }], [{ id: "respect", kind: "ai", name: "Be respectful" }], [{ id: "mine", kind: "code", name: "No memes" }]],
  actsFrom: [[90], [85]],
  "CARD.flagged": [[1, 0], [3, 0], [3, 1]],
  "CARD.whyAi": [[93, 2], [97, 1], [90, 0]],
  "CARD.whyUnsure": [[81, 90]],
  "CARD.whyScam": [["steamcommunlty.com", "Steam"], ["free-nitro.gift"]],
  "DONE.strike": [[2]],
  "DONE.strikes": [[2, 3]],
  "DONE.timedOut": [["1 day"]],
  "DONE.told": [[true, true], [true, false], [false, true], [false, false]],
  "DONE.step": [[3, "timed out for 1 hour"], [1, "kicked"]],
  "REPLY.botRefused": [["time out", "mika", "Timeout Members"]],
  "REPLY.notIn": [["kato"]],
  "REPLY.timeoutStays": [["The bot's role must be above theirs (Server Settings > Roles), and it needs Timeout Members."], [""]],
  "REPLY.cantLift": [["mika"]],
  "RAID_TEXT.signs.joins": [[37, 2]],
  "RAID_TEXT.ended": [["you"]],
  "RAID_TEXT.notRaid": [["You"]],
  "RAID_TEXT.done": [[12, 9, 4, 0, 0], [1, 1, 1, 37, 37]],
  "PAGE.ai": [[58]],
  "PAGE.times": [[3], [1]],
  "PAGE.sameText": [[2]],
  "PAGE.deleteLine": [["tov"], ["tov", true], ["tov", false]],
  "PAGE.undeleted": [[true], [false]],
  "PAGE.files": [[1], [3]],
  "PAGE.report": [["gone", "300000000000000002"], ["held", "300000000000000002"], ["up", "300000000000000002"]],
  "PAGE.help": [["/mochi mod rules", "/mochi settings"]],
  "PAGE.raidStarted": [["4 minutes ago", "37 new accounts joined in a minute (usually 2)."], ["just now", ""]],
  "PAGE.raidDone": [["12 messages deleted"]],
  "PAGE.banTitle": [[1], [37]],
  "PAGE.raidWho": [[["J0", "J1", "J2", "J3", "J4"], 32], [["ash"], 0], [["ash", "bea"], 1], [[], 37], [[], 1]],
  "PAGE.warn": [[2, "10 minute timeout"], [1, ""]],
  "PAGE.warnCant": [[3, "timeout", "mika"], [2, "kick", "ash"], [4, "ban", "bea"]],
  "PAGE.youNeed": [["Ban Members", "ban"], ["Timeout Members and Ban Members", "warn, time out or ban"]],
  "PAGE.botBelow": [["mika"]],
  "PAGE.cantLift": [["mika"]],
  "PAGE.unstrike": [["1 hour timeout"], [""]],
  "PAGE.toldOff": [["/mochi settings"]],
  "PAGE.timedOutFor": [["58 more minutes"]],
  "PAGE.bannedFor": [["3 more days"]],
  "PAGE.caseLine": [[1240]],
  "PAGE.fromCase": [["1236"]],
  "PAGE.upper": [["ban"], ["10 minute timeout"]],
  "PAGE.sentence": [["the strike comes off"]],
  "PAGE.staffName": [["kai"], ["Rowan"]],
  "PAGE.by": [["kai"]],
  "PAGE.withName": [["Banned by", "kai"]],
  "PAGE.withLength": [["Banned", "7 days"]],
  "PAGE.heldWhat": [["1 day"]],
  "PAGE.appealed": [["20 minutes ago"]],
  "PAGE.banReplaced": [["/mochi mod unban"]],
  "PAGE.banKept": [["/mochi mod unban"]],
  "PAGE.stands.right": [["Kai"]],
  "PAGE.stands.joke": [["You"]],
  "PAGE.stands.fine": [["Kai"]],
  "PAGE.stands.onit": [["Kai"]],
  "PAGE.stands.undone": [["you"]],
  "PAGE.stands.accepted": [["Kai"]],
  "PAGE.stands.kept": [["Kai"]],
  "PAGE.answered": [[true, "kai", ""], [false, "you", "Please read the rules first."]],
  "PAGE.undo.strikes": [[1], [2]],
  "PAGE.sorry": [["mika"]],
  "PAGE.leftSince": [[1], [2]],
  "PAGE.removeTimeout": [["sneaky", "1 day"]],
  "PAGE.withStrikes": [[1, "noor", 2, " and gets a 10 minute timeout"], [2, "kato", 3, ""]],
  "PAGE.thenTimeout": [["1 hour timeout"]],
  "PAGE.keepLine": [["dax", false], ["dax", true]],
  "PAGE.merged": [[1, ""], [2, "No scam links and No flooding"]],
  "PAGE.raidBanning": [[37, 0], [30, 7], [1, 1]],
  "PAGE.alsoBack": [[1, 1], [2, 2], [1, 3]],
  "PAGE.alsoUndone": [[1], [2]],
  "PAGE.sweptBack": [[1], [2]],
  "PAGE.refusal.permission": [["Ban Members"]],
};

type Words = (...args: unknown[]) => unknown;
function same(mine: unknown, theirs: unknown, path: string, called: Set<string>): void {
  if (typeof mine === "function") {
    assert.equal(typeof theirs, "function", `${path} is a function in copy.ts`);
    const samples = SAMPLES[path];
    assert.ok(samples?.length, `${path}: give it samples in SAMPLES`);
    called.add(path);
    for (const args of samples) assert.equal((mine as Words)(...args), (theirs as Words)(...args), `${path}(${JSON.stringify(args)})`);
  } else if (mine && typeof mine === "object") {
    assert.ok(theirs && typeof theirs === "object", `${path} is an object in copy.ts`);
    for (const [key, value] of Object.entries(mine)) same(value, (theirs as Record<string, unknown>)[key], `${path}.${key}`, called);
  } else assert.equal(mine, theirs, path);
}

test("the mock's words are copy.ts's: every text the same, every function saying the same for its samples, and the whole of PAGE", () => {
  const called = new Set<string>();
  const module = copy as unknown as Record<string, unknown>;
  for (const [name, value] of Object.entries(mock)) same(value, name === "plural" ? plural : module[name], name, called);
  assert.deepEqual(Object.keys(SAMPLES).filter(path => !called.has(path)), [], "samples for words the mock doesn't have");
  assert.deepEqual(Object.keys(mock.PAGE).sort(), Object.keys(copy.PAGE).sort(), "the mock has all of PAGE");
});
