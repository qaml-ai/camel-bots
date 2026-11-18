// Records a template module's dashboard page with its real handlers' answers on a seeded server, for the web mock's
// pictures (`?mockPages=replay-<module>`): web/src/api/mock/replay/<module>.json. tests/page-replay.ts does the work;
// the seeds are tests/page-replay-seeds. It needs v8-exec, so it runs on the pool, and the file comes back with it:
//   scripts/sprite-test --dirty --artifacts=web/src/api/mock/replay --output=/tmp/replay HEAD npm run replay:record -- <module> \
//     && cp /tmp/replay/shard-1/<module>.json web/src/api/mock/replay/
// A module's recordings are its seed (moderation) and its variants (moderation-empty): a module id records all of them,
// `<module>-<variant>` one. With no module (or `all`), every seed.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { SEEDS } from "../tests/page-replay-seeds/index.ts";
import { recordCommand, recordPage, REPLAY_DIR, replayFile, replayJson } from "../tests/page-replay.ts";

const asked = process.argv.slice(2).filter(word => word !== "--" && word !== "all");
const ids = asked.length ? [...new Set(asked.flatMap(word => (Object.hasOwn(SEEDS, word) ? Object.keys(SEEDS).filter(id => id === word || id.startsWith(`${word}-`)) : [word])))] : Object.keys(SEEDS);
const unknown = ids.filter(id => !Object.hasOwn(SEEDS, id));
if (unknown.length) {
  console.error(`No seed for ${unknown.join(", ")}: add tests/page-replay-seeds/<module>.ts and its line (<module>, or <module>-<variant>) in tests/page-replay-seeds/index.ts`);
  process.exit(2);
}
if (!existsSync(v8ExecBinary())) {
  console.error(`v8-exec isn't built here (npm run build:v8-exec). Record on the pool:\n  ${recordCommand(asked.length === 1 ? asked[0] : "")}`);
  process.exit(2);
}

mkdirSync(REPLAY_DIR, { recursive: true });
const pool = new V8Exec({ prespawn: 1 });
let code = 0;
try {
  for (const id of ids) {
    const started = Date.now();
    const replay = await recordPage(await SEEDS[id]!(), { pool });
    const json = replayJson(replay);
    writeFileSync(replayFile(id), json);
    console.log(`${id}: ${replay.answers.length} answers and ${replay.done.length} presses, ${Math.round(Buffer.byteLength(json) / 1024)} KB, in ${Math.round((Date.now() - started) / 1000)} s: web/src/api/mock/replay/${id}.json`);
  }
} catch (error) {
  console.error(error);
  code = 1;
} finally {
  pool.close();
}
// The moderation seed's rig (tests/templates-moderation-rig.ts) keeps a v8-exec of its own, closed by a test hook that
// a script never reaches: leave without waiting for it.
process.exit(code);
