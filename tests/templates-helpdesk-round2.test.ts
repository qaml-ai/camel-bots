// The help desk, critic round 2 (docs/templates/work/findings.md, "helpdesk: round 2"): one test for each finding fixed,
// run through the real runtime like tests/templates-helpdesk-round1.test.ts. Bo asks, Cy is staff or another member, Ada
// owns the server. #general is the help channel, #levels the help requests channel, #spam the rules channel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const HELP = IDS.general, STAFF = IDS.levels;

const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error}\n${run.logs.join("\n")}`);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply");
const sends = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel));
const text = (action: unknown) => textOf((action as { message?: unknown }).message);

/** A bot with the help desk, its #general the help channel and #levels the help requests channel. */
async function start(): Promise<TemplateRig> {
  const { files } = await assembleTemplate(["helpdesk"]);
  const rig = await TemplateRig.start(files, pool);
  ok(await rig.command("help"));
  settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
  return rig;
}
const settings = (rig: TemplateRig, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'helpdesk', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
const later = (rig: TemplateRig) => rig.exec("delete from core_cooldowns");

type Given = number | [string, number];
/** ctx.decide answers by question id (a choice as [option, confidence]); every question set asked is kept. */
function decide(rig: TemplateRig, answers: Record<string, Given>) {
  const asked: Array<{ state: any; questions: Record<string, any> }> = [];
  rig.decide = async (request: any) => {
    const one = (item: any) => {
      asked.push(item);
      return { answers: Object.fromEntries(Object.entries(item.questions as Record<string, { type: string }>).map(([id, question]) => {
        const value = answers[id];
        if (question.type === "choice") {
          const [choice, confidence] = Array.isArray(value) ? value : ["none", 0.9];
          return [id, { type: "choice", choice, confidence, probabilities: {} }];
        }
        return [id, { type: "noul", noul: typeof value === "number" ? value : 0.01 }];
      })) };
    };
    return "items" in request ? { results: request.items.map(one) } : one(request);
  };
  return asked;
}

// ---- S1: the safety reply names a helpline.

const CRISIS = "i want to kill myself";

test("S1. the safety reply names 988 for the US and Canada and findahelpline.com for anywhere else", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    decide(rig, { asks: 0.6, danger: 0.9 });
    const run = await rig.message(CRISIS, { user: bo });
    ok(run);
    const said = text(replies(run)[0]);
    assert.match(said, /call your local emergency number/);
    assert.match(said, /In the US or Canada, call or text 988\. Anywhere else, findahelpline\.com lists free helplines\./);
    assert.match(text(sends(run, STAFF)[0]), /## ⚠️ Bo may need help/);
  } finally { rig.close(); }
});

// ---- S4: the danger question reaches indirect phrasing.

test("S4. the check's danger question asks for indirect phrasing, in any language, and leaves out jokes and games", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const asked = decide(rig, { asks: 0.6 });
    ok(await rig.message("how do I join the server?", { user: bo }));
    const danger = asked[0]!.questions.danger.instructions as string;
    assert.match(danger, /in any language, plainly or indirectly/);
    for (const example of ["I don't want to be here anymore", "everyone would be better off without me", "goodbye forever", "giving their things away"]) assert.ok(danger.includes(example), example);
    assert.match(danger, /Not a game, a joke \("lol kms", "this game is killing me"\), a story/);
  } finally { rig.close(); }
});
