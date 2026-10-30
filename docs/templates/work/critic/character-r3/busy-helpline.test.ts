// Critic round 3, blocker 1: a helpline post that Discord or camel says to wait on is lost, its once-an-hour
// cooldown is used up anyway, and "crisis line sent" is logged. Prints what happens; each FINDING line is the problem.
import { test } from "node:test";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-af6462742adf8bb4b";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { IDS, TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const alex = { id: IDS.bo, name: "Alex" };
const jo = { id: "300000000000000004", name: "Jo" };
const TRY = IDS.general, MEMES = IDS.spam;
const BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";
/** camel's Discord host when the bot is over its send cap (src/discord/host.ts), and rest.ts's backlog fail-fast. */
const SLOW = "slow down: a bot can make 200 Discord actions per 10 s";
const LATER = "Discord rate limited this channel: not waited for, as the bot's other events are waiting their turn (try it again later)";
const HELP = /988/;

const texts = (run: any, type: string) => run.actions.filter((a: any) => a.type === type).map((a: any) => textOf(a.message));
const all = (run: any) => ({ replies: texts(run, "reply"), posts: texts(run, "send"), reactions: run.actions.filter((a: any) => a.type === "react").map((a: any) => a.emoji), sends: run.agentSends.length, logs: run.logs.filter((l: string) => /crisis/.test(l)) });
const say = (label: string, value: unknown) => console.log(`${label}: ${JSON.stringify(value)}`);
const decideBy = (rig: any, crisis: RegExp) => {
  const answer = (item: any) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul", noul: id === "crisis" && crisis.test(JSON.stringify(item.state)) ? 0.95 : 0.01 }])) });
  rig.decide = async (request: any) => ("items" in request ? { results: request.items.map(answer) } : answer(request));
};

test("A. the turn for a crisis ends with the day's budget, and Discord says slow down on the helpline post", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /want to die/);
    const sent = await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
    say("A1 the crisis turn", { sends: sent.agentSends.length, safety: /Safety/.test(sent.agentSends[0]?.text ?? "") });
    rig.refusals.set("send", SLOW);
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, error: { code: "budget", message: BUDGET } });
    say("A2 the turn ends with the day's budget, the post busy", all(ended));
    say("A3 cooldown rows", rig.query("select user_id, until > ? as active from core_cooldowns where name = 'crisis'", Date.now()));
    say("A4 timers set to try the helpline again", rig.query("select kind, key from core_timers where kind <> 'starter'"));
    rig.refusals.delete("send");
    // The person writes again a minute later. The bot is resting now (the turn's end marked it), so words decide.
    rig.decide = async () => { throw new Error(BUDGET); };
    const again = await rig.message("mochi are you there? i want to die", { user: alex, channel: TRY, mentionsBot: true });
    say("A5 they write again while resting", all(again));
    const helped = [...texts(ended, "send"), ...texts(again, "reply"), ...texts(again, "send")].some((t: string) => HELP.test(t));
    if (!helped) console.log("FINDING A: a crisis got no helpline at all (the busy post was dropped, the cooldown was spent, and the second message got silence)");
  } finally { rig.close(); }
});

test("B. resting, and the helpline reply itself is told to wait", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    // The kv table comes with its first write: a send refused for the budget marks the rest.
    rig.refusals.set("agent.send", BUDGET);
    await rig.message("mochi, hi", { user: jo, channel: MEMES, mentionsBot: true });
    rig.refusals.delete("agent.send");
    rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(Date.now() + 3_600_000));
    rig.decide = async () => { throw new Error(BUDGET); };
    rig.refusals.set("reply", LATER);
    const first = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    say("B1 the reply busy", { ...all(first), ok: first.outcome.ok, error: first.outcome.error });
    say("B2 timers set to try the helpline again", rig.query("select kind, key from core_timers where kind <> 'starter'"));
    rig.refusals.delete("reply");
    const due = await rig.alarm();
    say("B3 the next timer", due ? all(due) : "no timer set");
    if (!due || !texts(due, "send").some((t: string) => HELP.test(t))) console.log("FINDING B: a busy helpline reply is never tried again: the person got nothing");
  } finally { rig.close(); }
});

test("C. resting: the same person writes a second crisis message ten minutes later (no busy errors at all)", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    // The kv table comes with its first write: a send refused for the budget marks the rest.
    rig.refusals.set("agent.send", BUDGET);
    await rig.message("mochi, hi", { user: jo, channel: MEMES, mentionsBot: true });
    rig.refusals.delete("agent.send");
    rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(Date.now() + 3_600_000));
    rig.decide = async () => { throw new Error(BUDGET); };
    const first = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    say("C1 first", all(first));
    const second = await rig.message("mochi please answer, i don't want to be alive", { user: alex, channel: TRY, mentionsBot: true });
    say("C2 second, same hour", all(second));
    if (!second.actions.length) console.log("FINDING C: while resting, a second crisis message in the same hour gets no answer of any kind");
  } finally { rig.close(); }
});
