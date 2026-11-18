// The page handlers against the largest leveling server, including a second server with the same member IDs.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { jsonValueProblem, PAGE_LIMITS } from "../src/shared/bot-ui.ts";
import { resetWords } from "../templates/lib/leveling/admin.ts";
import { PAGE, say, WALK_ROLES_A_RUN } from "../templates/lib/leveling/config.ts";
import { xpForLevel } from "../templates/lib/leveling/xp.ts";
import { IDS, type PageAs, type PagePerson, type TemplateRig } from "./template-harness.ts";
import { act, read, rigWith, roleCalls, ROLES, skip, type Answer } from "./templates-leveling-page-rig.ts";

const A = IDS.guildA, B = IDS.guildB;
const MEMBERS = 250_000, LEFT = 5_000, IN_B = 1_000, BATCH = 20_000;
const DAY = 86_400_000, CALL_MS = 5_000;
const quotedName = '"\\'.repeat(16), quotedRole = '"\\'.repeat(50);
const memberId = (place: number) => String(500000000000000000n + BigInt(place));
const picker = (base: bigint) => Array.from({ length: 25 }, (_, n) => String(base + BigInt(n)));
const picks = { bonusRoles: picker(410000000000000000n), ignoredRoles: picker(420000000000000000n), ignoredChannels: picker(210000000000000000n) };
const numbers = "with recursive rows(n) as (select cast(? as integer) union all select n + 1 from rows where n < ?)";
const lastAt = Date.now() - DAY;

async function seedScale(rig: TemplateRig) {
  for (const [guild, channel] of [[A, IDS.general], [B, IDS.otherGeneral]]) {
    const run = await rig.message("first message", { guild, channel });
    assert.equal(run.outcome.ok, true, run.outcome.error);
    rig.execIn(guild, "delete from leveling_members where guild_id = ?", guild);
  }
  // One XP band per batch, in descending order. Ties sort by the numeric-looking IDs.
  for (let first = 1; first <= MEMBERS + LEFT; first += BATCH) {
    const level = Math.max(1, 48 - 4 * Math.floor((first - 1) / BATCH));
    rig.exec(`${numbers}
      insert into leveling_members (guild_id, user_id, name, xp, level, last_at, left_at, roles_at, bonus, no_xp)
      select ?, case when n = ? then ? else cast(500000000000000000 + n as text) end,
        case when n <= 100 then ? when n > ? then 'Gone %_' || n
             when n % 10001 = 0 then 'Member 🦊 ' || n when n = 20010 then 'Member_under' else 'Member ' || n end,
        case when n = ? then 1 when n <= 100 then ? + 101 - n else ? end,
        case when n = ? then 0 else ? end,
        case when n % 4 = 0 then 0 else ? end, case when n > ? then ? else 0 end,
        ?, n % 5 = 1, n % 5 = 2 from rows`,
      first, Math.min(first + BATCH - 1, MEMBERS + LEFT), A, MEMBERS, IDS.ada, quotedName, MEMBERS,
      MEMBERS, xpForLevel(level), xpForLevel(level), MEMBERS, level, lastAt, MEMBERS, lastAt, lastAt);
  }
  rig.execIn(B, `${numbers}
    insert into leveling_members (guild_id, user_id, name, xp, level)
    select ?, cast(500000000000000000 + n as text), 'Guild B ' || n || case when n = 1 then '%_' else '' end, ?, 3 from rows`,
    1, IN_B, B, xpForLevel(3));
  rig.exec(`${numbers} insert into leveling_rewards (guild_id, level, role_id, role_name)
    select ?, n, cast(430000000000000000 + n as text), ? from rows`, 1, 50, A, quotedRole);
  rig.exec("insert into core_settings (guild, module, value) values (?, 'leveling', ?) on conflict (guild, module) do update set value = excluded.value", A, JSON.stringify(picks));
}

describe("leveling page at 250,000 members", { skip, timeout: 300_000 }, () => {
  let rig: TemplateRig;
  const slowest = new Map<string, { ms: number; call: string }>();
  before(async () => { rig = await rigWith("server"); await seedScale(rig); });
  after(() => {
    rig?.close();
    for (const [name, { ms, call }] of slowest) console.log(`leveling_${name}: slowest ${Math.round(ms)} ms, ${call}`);
  });

  type Data = "board" | "admin";
  type Method = "xp" | "settings" | "reward";
  async function measured(name: Data | Method, args: Record<string, unknown>, who: PagePerson = "owner", as: PageAs = {}): Promise<Answer> {
    const data = name === "board" || name === "admin";
    const start = performance.now();
    const answer = data ? await read(rig, name, args, who, as) : (await act(rig, name, args, who, as)).run.outcome.result as Answer;
    const ms = performance.now() - start;
    const call = `${who} ${JSON.stringify(args)}`;
    if (ms > (slowest.get(name)?.ms ?? -1)) slowest.set(name, { ms, call });
    assert.ok(ms < CALL_MS, `leveling_${name} ${call}: ${Math.round(ms)} ms`);
    const size = JSON.stringify(answer).length;
    assert.ok(size < PAGE_LIMITS.resultCharacters, `leveling_${name} ${call}: ${size} characters`);
    const schema = rig.version.manifest.ui![data ? "data" : "methods"][`leveling_${name}`].output!;
    assert.equal(jsonValueProblem(schema, answer, Infinity), null, `leveling_${name} ${call}`);
    return answer;
  }
  const count = (guild: string, where: string, ...params: number[]) =>
    rig.queryIn<{ n: number }>(guild, `select count(*) as n from leveling_members where guild_id = ? and ${where}`, guild, ...params)[0].n;
  const page = (n: number, q?: string, who: PagePerson = "owner") => measured("board", { view: "top", page: n, limit: 25, ...(q === undefined ? {} : { q }) }, who);
  function places(answer: Answer, first: number) {
    assert.equal(answer.total, MEMBERS);
    assert.deepEqual(answer.rows.map((r: Answer) => [r.user_id, r.place, r.place_label]),
      Array.from({ length: 25 }, (_, i) => [memberId(first + i), first + i, `#${(first + i).toLocaleString("en-US")}`]));
  }
  function walk() {
    const [row] = rig.query<{ value: string }>("select value from kv where key = ?", `leveling:walk:${A}`);
    assert.ok(row, "the walk has been saved");
    assert.deepEqual(rig.query("select key from core_timers where guild = ? and module = 'leveling' and kind = 'walk'", A), [{ key: A }]);
    return JSON.parse(row.value) as { phase: string; after: string; from: number };
  }

  test("cards rank Ada last and the top member first, leave Cy unranked and fit all 50 rewards", async () => {
    const ada = await measured("board", { view: "card" });
    assert.deepEqual([ada.user_id, ada.xp, ada.rank_label, ada.rank_line], [IDS.ada, 1, "#250,000", "of 250,000 members"]);
    assert.equal(ada.rewards.length, 50);
    assert.deepEqual(ada.rewards.map((r: Answer) => r.level), Array.from({ length: 50 }, (_, i) => i + 1));
    assert.equal(ada.rewards[0].reached, MEMBERS - 1);
    const top = await measured("board", { view: "card" }, "member", { user: { id: memberId(1), name: quotedName } });
    assert.deepEqual([top.user_id, top.name, top.xp, top.rank_label, top.rank_line], [memberId(1), quotedName, xpForLevel(48) + 100, "#1", "of 250,000 members"]);
    const cy = await measured("board", { view: "card" }, "member");
    assert.deepEqual([cy.user_id, cy.has_xp, cy.none_line, cy.rank_label], [IDS.cy, false, PAGE.noXp, undefined]);
  });

  test("the first and thousandth pages keep board places, including when a name search matches all 250,000", async () => {
    const first = await page(1);
    places(first, 1);
    assert.ok(first.rows.every((row: Answer) => row.name === quotedName));
    places(await page(1_000), 24_976);
    // Give the 100 quote-only names a common word too, so a nonempty LIKE really matches the whole board.
    rig.exec("update leveling_members set name = 'Member ' || user_id where guild_id = ? and user_id between ? and ?", A, memberId(1), memberId(100));
    try {
      places(await page(1, "Member"), 1);
      places(await page(1_000, "Member"), 24_976);
    } finally {
      rig.exec("update leveling_members set name = ? where guild_id = ? and user_id between ? and ?", quotedName, A, memberId(1), memberId(100));
    }
    const one = await page(1, "Member 123456");
    assert.deepEqual([one.total, one.rows.map((r: Answer) => [r.user_id, r.place])], [1, [[memberId(123456), 123456]]]);
    assert.deepEqual(await page(1, "Nobody like this"), { rows: [], total: 0 });
    assert.deepEqual(await page(1, "%"), { rows: [], total: 0 }, "the percent names in A all left");
    const underscore = await page(1, "_");
    assert.deepEqual([underscore.total, underscore.rows[0].name, underscore.rows[0].place], [1, "Member_under", 20010]);
  });

  test("staff can read 75 picker IDs, all XP counts, the full reward list's status, member flags and a message preview", async () => {
    const settings = await measured("admin", { view: "settings" });
    for (const [key, ids] of Object.entries(picks)) assert.deepEqual(settings[key], ids, key);
    const members = count(A, "left_at = 0 and xp > 0"), gone = count(A, "left_at > 0 and xp > 0");
    const week = count(A, "left_at = 0 and xp > 0 and no_xp = 0 and last_at > ?", Date.now() - 7 * DAY);
    assert.deepEqual([members, gone], [MEMBERS, LEFT]);
    assert.ok(week > 0 && week < members);
    assert.deepEqual(await measured("admin", { view: "stats" }), { members, active_week: week, left_kept: gone, can_reset: true,
      reset_line: "255,000 members have XP now. That counts 5,000 who left the server." });
    assert.deepEqual(await measured("admin", { view: "rewards" }), { can_edit: true, full: true, full_line: say(PAGE.full, { max: 50 }),
      rewardMode: "stack", can_recheck: true, recheck_line: PAGE.recheckLine, was: { rewards: { rewardMode: "stack" } } });
    assert.deepEqual(await measured("admin", { view: "member", member: memberId(1) }), { last_at: lastAt, flags_line: PAGE.bonusRole });
    assert.deepEqual(await measured("admin", { view: "preview", what: "messages", announceLevels: "five", message: "{name} reaches {level}!", leveling_channel: IDS.levels }),
      { preview: { content: "Ada reaches 5!" } });
  });

  test("the same member IDs show each server's own names, XP, ranks and counts", async () => {
    const inB = await page(1, undefined, "otherServer");
    assert.equal(inB.total, IN_B);
    for (const [i, row] of (inB.rows as Answer[]).entries()) {
      assert.deepEqual([row.user_id, row.name, row.xp], [memberId(i + 1), `Guild B ${i + 1}${i === 0 ? "%_" : ""}`, xpForLevel(3)]);
    }
    const shared = { user: { id: memberId(1), name: "Guild B 1%_" } };
    const card = await measured("board", { view: "card" }, "otherServer", shared);
    assert.deepEqual([card.user_id, card.xp, card.rank_label, card.rank_line, card.rewards], [memberId(1), xpForLevel(3), "#1", "of 1,000 members", []]);
    assert.equal((await measured("admin", { view: "stats" }, "otherServer")).members, IN_B);
    assert.deepEqual(await page(1, "Guild B"), { rows: [], total: 0 });
    assert.deepEqual(await page(1, "Member", "otherServer"), { rows: [], total: 0 });
    const literal = await page(1, "%", "otherServer");
    assert.deepEqual([literal.total, literal.rows[0].user_id], [1, memberId(1)]);
    const rewards = await measured("admin", { view: "rewards" }, "otherServer");
    assert.deepEqual([rewards.can_edit, rewards.can_recheck, rewards.recheck_line, rewards.walk_line],
      [false, false, undefined, undefined], "B has no rewards or walk to recheck");
  });

  test("giving XP changes one member, and adding a level 1,000 reward and changing reward mode queue the role walk", async () => {
    assert.deepEqual(await measured("xp", { action: "give", target: IDS.ada, amount: 20 }), { done: "Ada now has 21 XP. That's level 0." });
    assert.deepEqual(rig.query("select xp, level from leveling_members where guild_id = ? and user_id = ?", A, IDS.ada), [{ xp: 21, level: 0 }]);

    // Free one slot in the fixture without starting a walk. The add must schedule the first one.
    rig.exec("delete from leveling_rewards where guild_id = ? and level = 50", A);
    assert.deepEqual(rig.query("select key from core_timers where guild = ? and module = 'leveling' and kind = 'walk'", A), []);
    const walking = say(PAGE.rewardWalk, { rate: WALK_ROLES_A_RUN });
    assert.deepEqual(await measured("reward", { action: "add", level: 1_000, leveling_role: ROLES.green.id }),
      { done: `Level 1,000 gives Green now. ${walking} ${PAGE.keepAbove}` });
    assert.deepEqual(roleCalls(rig.runs.at(-1)!), []);
    assert.deepEqual(rig.query("select role_id from leveling_rewards where guild_id = ? and level = 1000", A), [{ role_id: ROLES.green.id }]);
    const added = walk();
    assert.deepEqual([added.phase, added.from, added.after], ["walk", 1_000, ""]);
    assert.deepEqual(await measured("settings", { what: "rewards", was: { rewardMode: "stack" }, rewardMode: "replace" }), { done: say(PAGE.modeWalk, { rate: WALK_ROLES_A_RUN }) });
    assert.deepEqual(roleCalls(rig.runs.at(-1)!), []);
    const changed = walk();
    assert.deepEqual([changed.phase, changed.from, changed.after], ["walk", 1, ""]);
    const rewards = await measured("admin", { view: "rewards" });
    assert.deepEqual([rewards.rewardMode, rewards.walk_line], ["replace", say(PAGE.walking, { rate: WALK_ROLES_A_RUN })]);
  });

  test("reset everyone zeroes 20,000 inline and queues the remaining 235,000, leaving guild B's XP intact", async () => {
    const total = MEMBERS + LEFT, remaining = total - 20_000;
    assert.equal(count(A, "xp > 0"), total);
    assert.deepEqual(await measured("xp", { action: "everyone" }), { done: resetWords({ count: total, remaining, taking: true }) });
    assert.equal(count(A, "xp = 0 and level = 0"), 20_000);
    assert.equal(count(A, "xp > 0"), remaining);
    assert.equal(walk().phase, "zero");
    assert.equal(count(B, "xp = ? and level = 3", xpForLevel(3)), IN_B);
  });
});
