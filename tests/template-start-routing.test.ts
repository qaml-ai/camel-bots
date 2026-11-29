import { test } from "node:test";
import assert from "node:assert/strict";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { TemplateStarts, templateStartArm, type TemplateStartArm, type TemplateStartsMode } from "../src/api/template-starts.ts";

const ids = Array.from({ length: 100 }, (_, i) => String(300000000000000000n + BigInt(i)));
const template = ids.find(id => templateStartArm(id) === "template")!;
const control = ids.find(id => templateStartArm(id) === "control")!;

function rig(mode: TemplateStartsMode) {
  const rows: Array<{ id: string; owner: string; slug: string; picks: string[]; arm: TemplateStartArm; landed: boolean }> = [];
  const unpublished = new Set<string>();
  const starts = new TemplateStarts(null as never, mode, [template]);
  starts.add = async (owner, slug, picks, arm, landed = false) => {
    const id = `start${rows.length}`;
    rows.push({ id, owner, slug, picks, arm, landed });
    return id;
  };
  starts.reusable = async (owner, slug) => rows.findLast(row => row.owner === owner && row.slug === slug && unpublished.has(row.id))?.id ?? null;
  starts.land = async (owner, slug, picks) => {
    const recent = rows.filter(row => row.owner === owner && row.slug === slug && row.arm === "control");
    const waiting = recent.findLast(row => !row.landed && row.picks.join(",") === picks.join(",")) ?? recent.findLast(row => !row.landed);
    if (waiting) waiting.landed = true;
    else if (!recent.length) await starts.add(owner, slug, picks, "control", true);
  };
  let user: string | null = null, next: string | undefined, from: { prompt?: string | null } | undefined;
  const config = {
    auth: {
      session: async () => user ? { user: { id: user, name: "Ada" } } : null,
      start: async (to: string | undefined, idea: typeof from) => { next = to; from = idea; return "https://discord.test/authorize"; },
      startCookie: () => null, startCookieCleared: () => null, holdCookieCleared: () => null,
      finish: async () => ({ held: false, user: { id: user, name: "Ada" }, cookie: "session=test", next,
        idea: from?.prompt ? { prompt: from.prompt, ref: null } : null, path: { to: "app" } }),
      signinCompleted: () => {}, signinFailed: () => {},
    },
    bots: {}, directory: {}, ideas: { add: async () => "idea1" }, templateStarts: starts,
    publicUrl: "https://bots.example", discord: { clientId: "test", clientSecret: "test" },
  } as unknown as ApiConfig;
  const handle = createApi(config);
  return { rows, unpublished, user: (id: string | null) => { user = id; }, get: (path: string) => handle(new Request(`https://bots.example${path}`)) };
}

test("a translated page's language stays on the start's address, when it is one", async () => {
  for (const [lang, location] of [["pt-br", "/new?start=start0&lang=pt-BR"], ["es-419", "/new?start=start0&lang=es-419"], ["<es>", "/new?start=start0"]] as const) {
    for (const ref of ["&ref=seo", ""]) {
      const r = rig("on");
      r.user(template);
      const response = await r.get(`/new?for=dnd${ref}&lang=${encodeURIComponent(lang)}`);
      assert.equal(response?.headers.get("location"), location);
    }
  }
});

test("both arms keep the language through sign-in and control page reloads count once", async () => {
  for (const owner of [template, control]) {
    const r = rig("ab");
    const start = await r.get("/new?for=dnd&add=crits&lang=PT-br");
    assert.equal(start?.headers.get("location"), "https://discord.test/authorize");
    r.user(owner);
    const back = await r.get("/auth/discord/callback");
    const page = "/new?for=dnd&add=crits&lang=pt-BR";
    assert.equal(back?.headers.get("location"), owner === template ? "/new?start=start0&lang=pt-BR" : page);
    if (owner === control) {
      for (const path of [page, page, "/new?for=dnd&lang=pt-BR"]) assert.equal(await r.get(path), null);
      assert.ok(r.rows[0].landed);
    }
    assert.equal(r.rows.length, 1);
  }
});

test("a translated idea opens in its language directly and after OAuth", async () => {
  const r = rig("on"), path = "/new?prompt=a%20bot&lang=ES";
  assert.equal((await r.get(path))?.headers.get("location"), "https://discord.test/authorize");
  r.user(template);
  for (const visit of ["/auth/discord/callback", path]) {
    assert.equal((await r.get(visit))?.headers.get("location"), "/new?idea=idea1&lang=es");
  }
  assert.equal(r.rows.length, 0);
});

test("returning to a made, unpublished bot reuses its start id even with different picks or language", async () => {
  const r = rig("on");
  r.user(template);
  assert.equal((await r.get("/new?for=dnd"))?.headers.get("location"), "/new?start=start0");
  r.unpublished.add("start0");
  assert.equal((await r.get("/new?for=dnd&add=crits&lang=es&lang=FR"))?.headers.get("location"), "/new?start=start0&lang=fr");
  assert.equal((await r.get("/new?for=dnd&ref=seo"))?.headers.get("location"), "/new?start=start0");
  assert.equal(r.rows.length, 1);
});

for (const mode of ["off", "team", "ab", "on"] as const) for (const owner of [template, control]) {
  test(`/new routes ${mode}, ${templateStartArm(owner)}, directly and through sign-in`, async () => {
    const expected = mode === "off" || mode === "team" && owner !== template ? null : mode === "ab" ? templateStartArm(owner) : "template";
    for (const throughSignIn of [false, true]) {
      const r = rig(mode);
      if (!throughSignIn) r.user(owner);
      // A ref takes today's server sign-in path too, so off and non-team follow the same callback.
      let response = await r.get("/new?for=dnd&add=crits,unknown&ref=seo");
      if (throughSignIn) {
        assert.equal(response?.headers.get("location"), "https://discord.test/authorize");
        assert.equal(r.rows.length, 0, "no assignment before sign-in");
        r.user(owner);
        response = await r.get("/auth/discord/callback?code=test&state=test");
      }
      assert.equal(response?.status, 302);
      assert.equal(response?.headers.get("location"), expected === "template" ? "/new?start=start0" : "/new?for=dnd&add=crits,unknown");
      assert.equal(r.rows.length, expected ? 1 : 0);
      if (expected) assert.deepEqual(r.rows[0], { id: "start0", owner, slug: "dnd", picks: ["crits", "unknown"], arm: expected, landed: false });
      if (expected !== "template") {
        assert.equal(await r.get(response!.headers.get("location")!), null, "control reaches the web page");
        assert.equal(r.rows.length, expected ? 1 : 0, "the redirect is not another assignment");
      }
    }
    const direct = rig(mode);
    direct.user(owner);
    const response = await direct.get("/new?for=dnd&add=crits");
    assert.equal(response?.headers.get("location") ?? null, expected === "template" ? "/new?start=start0" : null);
    assert.equal(direct.rows.length, expected ? 1 : 0);
  });
}

test("prompts, start ids and unknown pages are unchanged; no-ref template links sign in with their picks", async () => {
  const r = rig("on");
  r.user(template);
  assert.equal(await r.get("/new?start=existing"), null);
  assert.equal(await r.get("/new?for=unknown"), null);
  assert.equal((await r.get("/new?for=dnd&prompt=a%20bot"))?.headers.get("location"), "/new?idea=idea1");
  assert.equal(r.rows.length, 0);
  r.user(null);
  assert.equal((await r.get("/new?for=dnd&add=crits"))?.headers.get("location"), "https://discord.test/authorize");
  r.user(template);
  assert.equal((await r.get("/auth/discord/callback"))?.headers.get("location"), "/new?start=start0");
  assert.deepEqual(r.rows[0].picks, ["crits"]);
});


test("empty prompts keep the existing off-mode sign-in destination", async () => {
  const r = rig("off");
  await r.get("/new?for=dnd&prompt=");
  r.user(template);
  assert.equal((await r.get("/auth/discord/callback"))?.headers.get("location"), "/new?for=dnd");
  assert.equal(r.rows.length, 0);
});
