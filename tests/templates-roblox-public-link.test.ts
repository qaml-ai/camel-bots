// Ranking in a server someone added the bot to with its public link (ctx.addedByPublicLink): every way to change a rank
// refuses in the module's plain line and asks Roblox for nothing (the lead's ruling: the owner's ranking key is for the
// servers the owner added the bot to). The rest of the module keeps working there, and the owner's server ranks as
// before. Both storage modes.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { IDS, type TemplateRig } from "./template-harness.ts";
import { PAGE, TEXT } from "../templates/lib/roblox/config.ts";
import { ada, answer, GROUP, ok, pool, RANKS, robloxBot, ROLE, sent, setRoblox, skip, type FakeRoblox } from "./templates-roblox-rig.ts";
import { installPageDiscord, seedRobloxServer, type RobloxSeed } from "./templates-roblox-page-seed.ts";

const options = { skip, timeout: 300_000 };
const restoreDiscord = installPageDiscord();
test.after(async () => { restoreDiscord(); await pool.close(); });
type World = { rig: TemplateRig; roblox: FakeRoblox; seed: RobloxSeed };
const LINE = TEXT.publicLinkRank;

for (const storage of ["bot", "server"] as const) describe(`ranking in a server reached by the public link: ${storage} storage`, () => {
  async function start(): Promise<World> {
    const w = await robloxBot({ storage });
    try {
      const seed = await seedRobloxServer(w.rig, w.roblox);
      w.rig.secrets.add("ROBLOX_API_KEY");
      return { ...w, seed };
    } catch (error) { w.rig.close(); throw error; }
  }
  const ranks = (rig: TemplateRig) => rig.query("select n from roblox_ranks order by n");

  test("/rank, whois's Change rank, the rank card, roblox:set-rank and the page's Change rank refuse in the plain line, and Roblox is asked for nothing", options, async () => {
    const { rig, roblox, seed } = await start();
    try {
      // A rank card opened while the server was the owner's, pressed after: the press checks again.
      const opened = ok(await rig.command("roblox rank", { member: seed.plain.id, reason: "Training" }));
      const [card] = rig.query<{ id: number }>("select id from roblox_cards order by id desc limit 1");
      rig.addedByPublicLink = true;
      const before = ranks(rig);
      assert.equal(answer(await rig.command("roblox rank", { member: seed.plain.id, reason: "Training" })), LINE, "/rank");
      assert.equal(answer(await rig.click(`roblox:who:r:${seed.plain.id}`, { user: ada })), LINE, "whois Change rank");
      assert.equal(answer(await rig.click(`roblox:rk:${card!.id}:s`, { user: ada, values: ["60"], messageId: rig.lastMessageId(opened) })), LINE, "the rank card");
      // The bus answers with each listener's answer: roblox's is the one.
      const [bus] = JSON.parse(answer(await rig.command("probe bus", { what: "rank", who: seed.plain.id, rank: "40" }, { user: ada }))) as Array<{ ok: boolean; text?: string }>;
      assert.deepEqual([bus?.ok, bus?.text], [false, LINE], "roblox:set-rank");
      const window = ok(await rig.pageAs("owner", "data", "roblox_members", { member: seed.plain.id }));
      const person = (window.outcome.result as { person: { can_rank: boolean; missing_line?: string } }).person;
      assert.equal(person.can_rank, false);
      assert.ok(person.missing_line?.includes(PAGE.cantRank.publicLink), person.missing_line);
      const press = await rig.pageAs("owner", "method", "roblox_rank", { member: seed.plain.id, rank: 60 });
      assert.deepEqual([press.outcome.ok, press.outcome.reason, press.outcome.error], [false, "refused", PAGE.refuse.publicLink]);
      assert.deepEqual(roblox.changes, [], "no setRank");
      assert.equal(roblox.rankOf(seed.plain.roblox, GROUP), seed.plain.rank);
      assert.deepEqual(ranks(rig), before);
    } finally { rig.close(); }
  });

  test("Rank from accepted applications is skipped there, said once in the rank log, and keeps nothing pending", options, async () => {
    const { rig, roblox, seed } = await start();
    try {
      setRoblox(rig, { rankFromApplications: true });
      rig.addedByPublicLink = true;
      const first = ok(await rig.command("probe bus", { what: "accepted", who: seed.notIn.id, role: ROLE.sergeant }));
      assert.match(sent(first, RANKS), /Ranking works only in servers the bot's owner added it to/);
      const second = ok(await rig.command("probe bus", { what: "accepted", who: seed.plain.id, role: ROLE.sergeant }));
      assert.equal(sent(second, RANKS), "", "said once");
      assert.deepEqual(rig.query("select * from roblox_pending"), []);
      assert.deepEqual(roblox.changes, []);
    } finally { rig.close(); }
  });

  test("Update roles, Let in anyway and the page's reads still work there", options, async () => {
    const { rig, seed } = await start();
    try {
      rig.addedByPublicLink = true;
      for (const name of ["roblox_overview", "roblox_members", "roblox_binds", "roblox_ranks"]) ok(await rig.pageAs("owner", "data", name));
      ok(await rig.pageAs("owner", "method", "roblox_update", { member: seed.plain.id }));
      const run = ok(await rig.pageAs("owner", "method", "roblox_let_in", { member: seed.young.id }));
      assert.deepEqual(run.outcome.result, { done: PAGE.letInDone(seed.young.name) });
      assert.equal(rig.query<{ allowed_by: string }>("select allowed_by from roblox_people where user_id = ?", seed.young.id)[0]!.allowed_by, IDS.ada);
    } finally { rig.close(); }
  });

  test("in the owner's own server the page's Change rank works as before", options, async () => {
    const { rig, roblox, seed } = await start();
    try {
      assert.equal(rig.addedByPublicLink, false);
      const run = ok(await rig.pageAs("owner", "method", "roblox_rank", { member: seed.plain.id, rank: 60 }));
      assert.deepEqual(run.outcome.result, { done: PAGE.rankDone(seed.plain.name, "Staff Sergeant", true) });
      assert.equal(roblox.rankOf(seed.plain.roblox, GROUP), 60);
    } finally { rig.close(); }
  });
});
