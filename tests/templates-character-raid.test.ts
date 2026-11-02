// The character under a raid: hundreds of messages waited behind a turn, and the waiting rows' size against the call's
// 1 MiB result (store.ts, listPending: a row's `heard` is JSON, and the result carries it as a JSON string again, so a
// quote or a backslash costs 4 bytes, a control character 7, an emoji 4 and a CJK character 3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import type { Ctx } from "camel-bots";
import { BOT, IDS, TemplateRig } from "./template-harness.ts";
import { listPending } from "../templates/lib/character/store.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const alex = { id: IDS.bo, name: "Alex" };
const sam = { id: IDS.cy, name: "Sam" };
const jo = { id: "300000000000000004", name: "Jo" };
const TRY = IDS.general, MEMES = IDS.spam;

const pendingRows = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from character_pending")[0]!.n;
const waitingRow = (rig: TemplateRig, key: string, n: number, text: string, extra: Record<string, unknown> = {}) =>
  rig.exec("insert into character_pending (guild_id, key, id, heard, at) values (?, ?, ?, ?, ?)", IDS.guildA, key, n,
    JSON.stringify({ id: String(780000000000000000n + BigInt(n)), user: { id: `3000000000${String(10000 + n)}`, name: `P${n}` }, text, images: [], audio: [], flags: null, at: Date.now(), ...extra }), Date.now());

const TWO_THOUSAND = 2000;
/** The worst a message can be at the 2,000 characters a waiting row keeps: what each is made of. */
const WORST: Record<string, string> = {
  quotes: '"'.repeat(TWO_THOUSAND),
  backslashes: "\\".repeat(TWO_THOUSAND),
  "control characters": "\u0001".repeat(TWO_THOUSAND),
  newlines: "a" + "\n".repeat(TWO_THOUSAND - 2) + "a",
  CJK: "漢".repeat(TWO_THOUSAND),
  emoji: "😀".repeat(TWO_THOUSAND / 2),
  "lone surrogates": "\ud83d".repeat(TWO_THOUSAND),
  mixed: '\\"漢😀\u0001\n'.repeat(TWO_THOUSAND / 8),
};
/** The most the platform lets a call's result be (src/runtime/codemode.ts, resultBytes), as the bridge counts it. */
const ONE_MIB = 1024 * 1024;
/** What listPending would hand a turn from the rig's table, counted as the platform counts a result: its JSON. */
async function readSize(rig: TemplateRig, key: string): Promise<{ rows: number; bytes: number }> {
  const ctx = { sql: { query: async (statement: string, ...params: never[]) => rig.query(statement, ...params) } } as unknown as Ctx;
  const rows = await listPending(ctx, IDS.guildA, key);
  return { rows: rows.length, bytes: Buffer.byteLength(JSON.stringify(rows)) };
}

for (const [kind, text] of Object.entries(WORST)) {
  test(`B3, worst case: 150 waiting rows of 2,000 ${kind} behind a turn: the turn's end goes and clears them, and the next message gets its turn`, { skip, timeout: 120_000 }, async () => {
    const rig = await TemplateRig.start(["character"], pool);
    try {
      await rig.message("warm up", { user: jo, channel: MEMES });
      await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
      for (let n = 1; n <= 150; n++) waitingRow(rig, `c:${TRY}`, n, text);
      // What a turn would read: under the limit with room to spare, and the newest rows (the cap cuts the oldest).
      const all = rig.query<{ id: number; heard: string; at: number }>("select id, heard, at from character_pending order by id");
      const read = await readSize(rig, `c:${TRY}`);
      console.log(`B3 ${kind}: all 150 rows would be ${Buffer.byteLength(JSON.stringify(all))} bytes of ${ONE_MIB}; a turn reads ${read.rows} of them, ${read.bytes} bytes`);
      assert.ok(read.bytes < ONE_MIB * 0.75, `${read.bytes} bytes is too close to ${ONE_MIB}`);
      assert.ok(read.rows >= 40, `only ${read.rows} rows read`);
      const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
      assert.ok(ended.outcome.ok, String(ended.outcome.error ?? ""));
      assert.equal(ended.agentSends.length, 1, "what waited went in one turn");
      assert.match(ended.agentSends[0]!.text, /P150: /, "the newest is in it");
      assert.equal(pendingRows(rig), 0);
      // The conversation is not jammed: the next message waits for the batch's turn, and goes at its end.
      const queued = await rig.message("mochi, and now?", { user: alex, channel: TRY, mentionsBot: true });
      assert.equal(queued.agentSends.length, 0);
      const next = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "ok" });
      assert.ok(next.outcome.ok, String(next.outcome.error ?? ""));
      assert.match(next.agentSends[0]?.text ?? "", /mochi, and now\?/);
    } finally { rig.close(); }
  });
}

test("B3, worst case: rows with nine long attachments each are cut by their size, not their count", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
    const file = (n: number, kind: string) => ({ id: String(n), name: `a"b\\c ${n}.png`, url: `https://cdn.discordapp.com/attachments/1/2/${"x".repeat(900)}?ex="${n}"&kind=${kind}`, contentType: kind === "image" ? "image/png" : "audio/ogg", size: 1000 });
    const attachments = { images: Array.from({ length: 4 }, (_, i) => file(i, "image")), audio: Array.from({ length: 5 }, (_, i) => file(i, "audio")) };
    for (let n = 1; n <= 150; n++) waitingRow(rig, `c:${TRY}`, n, `lol ${n}`, attachments);
    const all = rig.query<{ id: number; heard: string; at: number }>("select id, heard, at from character_pending order by id");
    assert.ok(Buffer.byteLength(JSON.stringify(all)) > ONE_MIB, "all 150 would not fit");
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
    assert.ok(ended.outcome.ok, String(ended.outcome.error ?? ""));
    assert.equal(ended.agentSends.length, 1);
    assert.match(ended.agentSends[0]!.text, /P150: lol 150/, "a message among the rows that fit is in the turn");
    assert.equal(pendingRows(rig), 0);
  } finally { rig.close(); }
});
