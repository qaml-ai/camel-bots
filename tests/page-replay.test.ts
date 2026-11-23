// The web mock's recorded pages (web/src/api/mock/replay/<module>.json, `?mockPages=replay-<module>`) still fit their
// modules: each page's compiled tree is the module's now, every recorded answer fits its handler's output and its args
// the handler's input (each press likewise), access and empty answers are the bot's, and there is an answer for every
// fetch the page makes as it opens and for every Window fetch of each recorded row that opens one. A recording that
// doesn't fit says the one command that records it again (tests/page-replay.ts; templates/README.md, "Pictures of a
// module's page").
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { currentUi } from "../src/templates/released-ui.ts";
import { SEEDS } from "./page-replay-seeds/index.ts";
import { compiledPage, readReplay, recordCommand, REPLAY_DIR, replayFile, replayJson, replayProblems, serverProblems } from "./page-replay.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const pool = new LocalWorkerdExec();
test.after(() => pool.close());

const recorded = (existsSync(REPLAY_DIR) ? readdirSync(REPLAY_DIR) : []).filter(file => file.endsWith(".json")).map(file => file.slice(0, -".json".length)).sort();
/** A few hundred KB at most: a page and a half of each list is enough for pictures. */
const MOST_BYTES = 512 * 1024;
/** Each module's bot compiled once for the file. */
const compiling = new Map<string, ReturnType<typeof compiledPage>>();
const compiled = (id: string, modules: string[]) => compiling.get(id) ?? compiling.set(id, compiledPage(id, modules, pool)).get(id)!;

test("every recorded page has a seed, and every seed a recording", () => {
  assert.ok(recorded.length > 0, "web/src/api/mock/replay has a recording");
  assert.deepEqual(recorded.filter(id => !Object.hasOwn(SEEDS, id)), [], "a recording without a seed in tests/page-replay-seeds/index.ts");
  assert.deepEqual(Object.keys(SEEDS).filter(id => !recorded.includes(id)).map(recordCommand), [], "a seed without a recording: record it");
});

for (const id of recorded) {
  test(`${id}'s recorded page still fits the module`, { skip, timeout: 300_000 }, async () => {
    const text = readFileSync(replayFile(id), "utf8");
    const replay = readReplay(id);
    const again = `Record it again: ${recordCommand(id)}`;
    assert.ok(id === replay.module || id.startsWith(`${replay.module}-`), `${replayFile(id)} is ${replay.module}'s recording, so it is named ${replay.module} or ${replay.module}-<variant>`);
    assert.equal(text, replayJson(replay), `${id}.json is as the recorder writes it. ${again}`);
    assert.ok(Buffer.byteLength(text) <= MOST_BYTES, `${id}.json is ${Math.round(Buffer.byteLength(text) / 1024)} KB: make its seed smaller (about a page and a half of each list), then ${again}`);
    const problems = await replayProblems(replay, await compiled(replay.module, replay.modules ?? []), await currentUi());
    assert.deepEqual(problems, [], `${id}'s recording no longer fits the module. ${again}`);
  });
}

test("a stale recording says what no longer fits: a changed tree, an answer out of its handler's shape, args it doesn't take, a fetch the page makes with none", { skip, timeout: 300_000 }, async () => {
  // A module's own recording with three answers or more, so each kind of staleness has an answer to spoil.
  const id = recorded.find(name => name === readReplay(name).module && readReplay(name).answers.length >= 3)!, replay = readReplay(id);
  const stale = structuredClone(replay);
  const [opening, ...rest] = stale.answers;
  stale.tree = { ...stale.tree, sourceHash: "changed" };
  stale.answers = [{ ...rest[0]!, value: "not its shape" }, { ...rest[1]!, args: { ...rest[1]!.args, nonsense: true } }, ...rest.slice(2)];
  const problems = await replayProblems(stale, await compiled(id, replay.modules ?? []), await currentUi());
  assert.ok(problems.some(problem => problem.startsWith("the page's compiled tree changed")), problems.join("\n"));
  assert.ok(!problems.some(problem => problem.includes("server")), problems.join("\n"));
  assert.ok(problems.some(problem => problem.startsWith(`${rest[0]!.name} `) && problem.includes("its answer doesn't fit the handler's output now")), problems.join("\n"));
  assert.ok(problems.some(problem => problem.includes('"nonsense":true') && problem.includes("its args don't fit the handler's input now")), problems.join("\n"));
  assert.ok(problems.includes(`no answer recorded for ${opening!.name} ${JSON.stringify(opening!.args)}, a fetch of the page as it opens`), problems.join("\n"));
});

test("a recording's server lists (channels with their kinds, roles with their colours, people) hold every channel and role its answers name, and a stale one says so", () => {
  for (const id of recorded) {
    const replay = readReplay(id);
    assert.deepEqual(serverProblems(replay), [], `${id}.json's server lists. Record it again: ${recordCommand(id)}`);
    assert.ok(replay.server.channels.length > 0 && replay.server.roles.every(role => typeof role.color === "number") && replay.server.members.length > 0, `${id}'s server has channels, roles with colours and people`);
  }
  const base = readReplay(recorded.find(name => name === readReplay(name).module)!);
  const stale = structuredClone(base);
  stale.server.channels = stale.server.channels.slice(1);
  stale.server.roles = stale.server.roles.map(role => ({ ...role, color: role.color + 1 }));
  stale.answers[0] = { ...stale.answers[0]!, mentions: { channels: { [base.server.channels[0]!.id]: base.server.channels[0]!.name }, roles: { [base.server.roles[0]!.id]: { name: base.server.roles[0]!.name, color: base.server.roles[0]!.color } } } };
  const problems = serverProblems(stale);
  assert.ok(problems.some(problem => problem.includes("which the server's channels don't hold")), problems.join("\n"));
  assert.ok(problems.some(problem => problem.includes("which the server's roles don't hold")), problems.join("\n"));
  assert.ok(serverProblems({ ...base, server: undefined as never }).length > 0);
});
