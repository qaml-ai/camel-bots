import assert from "node:assert/strict";
import { test } from "node:test";
import { testRuntime } from "@camelai/run/testing";
import { Builder, camelBuilderSkills, definitionKey, userAgentKey, withMadeWithSwitch } from "../src/api/builder.ts";
import { managerDefinitionKey, managerKey, managerV2Instructions } from "../src/api/bot-managers.ts";
import { BotWorkers, healKey, workerDefinitionKey, workerV2Instructions } from "../src/api/bot-workers.ts";
import { TOPICS } from "../src/api/guides.ts";
import {
  BUILDER_SKILL_SLUGS,
  CAMEL_BOT_SKILLS,
  CAMEL_BOTS_SKILL_PREFIX,
  CODE_SKILL_SLUGS,
  buildCamelBotSkills,
  camelRunSkillsEnabled,
  coveredGuideTopics,
  encodeSkillSlug,
  parseSdkDeclarations,
  skillCatalogHash,
  skillContentHash,
  syncCamelRunSkills,
  type CamelRunSkillSummary,
  type SkillSyncCacheEntry,
} from "../src/api/skills.ts";
import { BUILDER_V2_MANAGER_TOOLS_PATH, BUILDER_V2_RUNTIME, BUILDER_V2_TOOLS_PATH, MANAGER_V2_COMPACT_ON_IDLE, MANAGER_V2_COMPACT_THRESHOLD_TOKENS, V2_COMPACT_ON_IDLE, V2_COMPACT_THRESHOLD_TOKENS } from "../src/app/builder-v2.ts";
import { CamelRun } from "../src/app/camelrun.ts";
import { BOT_SDK } from "../src/runtime/typecheck.ts";
import { testDatabase } from "./storage-helpers.ts";

const OWNER = "300000000000000099";
const PUBLIC_URL = "https://bots.example";
const V2_TENANT = { tenantId: "tnt_skills_test", apiKey: "cr_live_skills_test_key" };

test("camel-bots skills catalog: valid slugs, YAML frontmatter, lean sizes, and clean builder vs code split", () => {
  assert.ok(CAMEL_BOT_SKILLS.length >= 10 && CAMEL_BOT_SKILLS.length <= 15, `expected 10-15 skills, got ${CAMEL_BOT_SKILLS.length}`);
  const slugs = new Set<string>();
  for (const skill of CAMEL_BOT_SKILLS) {
    assert.match(skill.slug, /^camel-bots\/[a-z0-9-]+$/, `invalid slug: ${skill.slug}`);
    assert.equal(slugs.has(skill.slug), false, `duplicate slug: ${skill.slug}`);
    slugs.add(skill.slug);

    assert.ok(skill.name.length > 0 && skill.name.length <= 80, `${skill.slug} name`);
    assert.ok(skill.description.length >= 20 && skill.description.length <= 220, `${skill.slug} description`);
    assert.ok(!skill.description.includes("\n"), `${skill.slug} description must be 1 line`);
    assert.ok(skill.tags.length > 0, `${skill.slug} tags`);

    // Valid YAML frontmatter at top of SKILL.md.
    assert.ok(skill.markdown.startsWith("---\n"), `${skill.slug} missing YAML frontmatter`);
    const endFm = skill.markdown.indexOf("\n---\n", 4);
    assert.ok(endFm > 4, `${skill.slug} unclosed YAML frontmatter`);
    const fm = skill.markdown.slice(4, endFm);
    assert.match(fm, /^name: /m, `${skill.slug} frontmatter name`);
    assert.match(fm, /^description: /m, `${skill.slug} frontmatter description`);
    assert.match(fm, /^tags:\n/m, `${skill.slug} frontmatter tags`);
    const body = skill.markdown.slice(endFm + 5).trim();
    assert.ok(body.length > 200, `${skill.slug} body too short: ${body.length}`);

    // No single skill is a 150KB+ monolith; every file stays lean.
    assert.ok(skill.markdown.length <= 8_000, `${skill.slug} SKILL.md too large: ${skill.markdown.length}`);
    const sdkFile = skill.files?.["references/sdk.d.ts"];
    if (sdkFile) {
      assert.ok(sdkFile.length <= 40_000, `${skill.slug} references/sdk.d.ts too large: ${sdkFile.length}`);
    }
  }

  // Condensed total SKILL.md budget across all 13 skills (~40-54 KB, down from 88.8 KB).
  const totalSkillBytes = CAMEL_BOT_SKILLS.reduce((sum, s) => sum + Buffer.byteLength(s.markdown), 0);
  assert.ok(totalSkillBytes <= 54_000, `total SKILL.md bytes too large: ${totalSkillBytes}`);

  // builder-chat is tagged "builder" and strictly excluded from CODE_SKILL_SLUGS (bot-manager).
  const builderChat = CAMEL_BOT_SKILLS.find(s => s.slug === "camel-bots/builder-chat")!;
  assert.ok(builderChat);
  assert.ok(builderChat.tags.includes("builder"));
  assert.equal(CODE_SKILL_SLUGS.includes("camel-bots/builder-chat"), false);
  assert.equal(BUILDER_SKILL_SLUGS.includes("camel-bots/builder-chat"), true);
  for (const slug of [...CODE_SKILL_SLUGS, ...BUILDER_SKILL_SLUGS]) {
    assert.ok(slugs.has(slug), `referenced slug missing from catalog: ${slug}`);
  }

  // images-and-svg explicitly covers renderSvg/encodePng and discourages pure-JS PNG encoders.
  const imagesSkill = CAMEL_BOT_SKILLS.find(s => s.slug === "camel-bots/images-and-svg")!;
  assert.ok(imagesSkill);
  assert.match(imagesSkill.markdown, /renderSvg/);
  assert.match(imagesSkill.markdown, /encodePng/);
  assert.match(imagesSkill.markdown, /PNG/);
  assert.match(imagesSkill.files?.["references/sdk.d.ts"] ?? "", /RenderSvgOptions/);
  assert.match(imagesSkill.files?.["references/sdk.d.ts"] ?? "", /EncodePngInput/);
});

test("100% of src/runtime/bot-sdk.d.ts top-level declarations are covered across skills, with bot-core catch-all fallback", () => {
  const allDeclarations = parseSdkDeclarations(BOT_SDK);
  assert.ok(allDeclarations.length >= 200, `expected >= 200 declarations, got ${allDeclarations.length}`);

  const combinedSdk = CAMEL_BOT_SKILLS
    .map(skill => skill.files?.["references/sdk.d.ts"] ?? "")
    .join("\n");

  for (const decl of allDeclarations) {
    assert.ok(
      combinedSdk.includes(decl.text),
      `Missing SDK declaration (${decl.scope}: ${decl.names.join(", ")}) from skill references/sdk.d.ts`,
    );
  }

  // Verify every @camel/ui declaration lands in camel-bots/pages-ui.
  const pagesSdk = CAMEL_BOT_SKILLS.find(s => s.slug === "camel-bots/pages-ui")?.files?.["references/sdk.d.ts"] ?? "";
  for (const decl of allDeclarations.filter(d => d.scope === "@camel/ui")) {
    assert.ok(pagesSdk.includes(decl.text), `Missing @camel/ui declaration ${decl.names.join(", ")} in pages-ui`);
  }

  // Verify future unmapped declarations fall back cleanly to camel-bots/bot-core instead of being dropped.
  const futureSdk = BOT_SDK.replace(
    'declare module "camel-bots" {',
    'declare module "camel-bots" {\n  /** Future brand new API type. */\n  export interface BrandNewFutureCapability { ok: boolean; }\n',
  );
  const futureSkills = buildCamelBotSkills({ sdk: futureSdk });
  const botCoreSdk = futureSkills.find(s => s.slug === "camel-bots/bot-core")?.files?.["references/sdk.d.ts"] ?? "";
  assert.match(botCoreSdk, /export interface BrandNewFutureCapability \{ ok: boolean; \}/);
});

test("100% of TOPICS in src/api/guides.ts are covered across the skill catalog", () => {
  const covered = coveredGuideTopics(CAMEL_BOT_SKILLS);
  const allTopics = Object.keys(TOPICS);
  for (const topic of allTopics) {
    assert.equal(covered.has(topic as keyof typeof TOPICS), true, `Guide topic "${topic}" is not covered by any skill`);
  }
  assert.equal(covered.size, allTopics.length);
});

test("camelRunSkillsEnabled parses CAMELRUN_SKILLS cleanly", () => {
  assert.equal(camelRunSkillsEnabled(undefined), true);
  assert.equal(camelRunSkillsEnabled(""), true);
  assert.equal(camelRunSkillsEnabled("on"), true);
  assert.equal(camelRunSkillsEnabled("off"), false);
  assert.throws(() => camelRunSkillsEnabled("maybe"), /CAMELRUN_SKILLS is on or off/);
  assert.equal(encodeSkillSlug("camel-bots/sql-storage"), "camel-bots/sql-storage");
});

test("skillCatalogHash is stable for the same catalog and changes with a skill's markdown", () => {
  const catalog = buildCamelBotSkills();
  const hash = skillCatalogHash(catalog);
  assert.equal(hash, skillCatalogHash(CAMEL_BOT_SKILLS));
  const changed = catalog.map((skill, index) => index === 0 ? { ...skill, markdown: `${skill.markdown}\nUpdated.\n` } : skill);
  assert.notEqual(hash, skillCatalogHash(changed));
});

test("camelBuilderSkills memoizes the paid catalog with the builder's made-with switch", () => {
  const catalog = camelBuilderSkills({ templates: true, paid: true });
  assert.strictEqual(catalog, camelBuilderSkills({ templates: true, paid: true }));
  const expected = buildCamelBotSkills({ templates: true, transformBuilderChat: text => withMadeWithSwitch(text, true, "builder") });
  const builderChat = catalog.find(skill => skill.slug === "camel-bots/builder-chat");
  assert.ok(builderChat);
  assert.equal(builderChat.markdown, expected.find(skill => skill.slug === builderChat.slug)?.markdown);
  // Paid credits change builder-chat's words (the made-with switch), so the two settings sync different catalogs.
  const unpaid = camelBuilderSkills({ templates: true, paid: false }).find(skill => skill.slug === builderChat.slug);
  assert.notEqual(builderChat.markdown, unpaid?.markdown);
  assert.notEqual(skillCatalogHash(catalog), skillCatalogHash(camelBuilderSkills({ templates: true, paid: false })));
});

test("syncCamelRunSkills is idempotent, updates only changed skills, prunes stale skills, and supports non-fatal mode", async (t) => {
  const remote = new Map<string, { slug: string; name?: string; description?: string; tags?: string[]; markdown: string; files?: Record<string, string>; version: number; contentHash: string }>();
  // Pre-seed a stale camel-bots skill and an unrelated skill outside the prefix.
  remote.set("camel-bots/legacy-obsolete", {
    slug: "camel-bots/legacy-obsolete",
    markdown: "# Old",
    version: 1,
    contentHash: "oldhash",
  });
  remote.set("other-team/keep-me", {
    slug: "other-team/keep-me",
    markdown: "# Keep",
    version: 1,
    contentHash: "keephash",
  });

  const requests: Array<{ method: string; path: string }> = [];
  let opaqueServerHash = false;
  let failAll = false;

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = init?.method ?? "GET";
    requests.push({ method, path: `${url.pathname}${url.search}` });
    if (failAll) return new Response("service unavailable", { status: 503 });

    if (method === "GET" && url.pathname === "/v2/skills") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const skills: CamelRunSkillSummary[] = [...remote.values()]
        .filter(item => !prefix || item.slug.startsWith(prefix))
        .map(item => ({
          slug: item.slug,
          name: item.name,
          description: item.description,
          tags: item.tags,
          version: item.version,
          contentHash: item.contentHash,
          files: Object.keys(item.files ?? {}),
          updatedAt: Date.now(),
        }));
      return Response.json({ skills });
    }
    if (method === "PUT" && url.pathname.startsWith("/v2/skills/")) {
      // Verify slash-namespaced paths are NOT percent-encoded as %2F.
      assert.equal(url.pathname.includes("%2F"), false, `unexpected %2F in ${url.pathname}`);
      const slug = url.pathname.slice("/v2/skills/".length);
      const body = JSON.parse(String(init?.body ?? "{}"));
      const prev = remote.get(slug);
      const hash = opaqueServerHash
        ? `srv_${skillContentHash({ name: body.name ?? "", description: body.description ?? "", tags: body.tags ?? [], markdown: body.markdown, files: body.files }).slice(0, 16)}`
        : skillContentHash({ name: body.name ?? "", description: body.description ?? "", tags: body.tags ?? [], markdown: body.markdown, files: body.files });
      const record = {
        slug,
        name: body.name,
        description: body.description,
        tags: body.tags,
        markdown: body.markdown,
        files: body.files,
        version: (prev?.version ?? 0) + 1,
        contentHash: hash,
      };
      remote.set(slug, record);
      return Response.json({
        slug,
        name: record.name,
        description: record.description,
        tags: record.tags,
        version: record.version,
        contentHash: record.contentHash,
        files: Object.keys(record.files ?? {}),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
    if (method === "DELETE" && url.pathname.startsWith("/v2/skills/")) {
      const slug = url.pathname.slice("/v2/skills/".length);
      const existed = remote.delete(slug);
      return Response.json({ ok: true, deleted: existed });
    }
    assert.fail(`Unexpected request: ${method} ${url.pathname}${url.search}`);
  };

  const newClient = () => new CamelRun({
    url: "https://run.example",
    apiKey: "unused",
    v2: { url: "https://run.example/v2", apiKey: "cr_test_key" },
    fetch: fakeFetch,
  });
  const client = newClient();

  // 1st sync: uploads all skills and prunes camel-bots/legacy-obsolete (keeps other-team/keep-me).
  const first = await syncCamelRunSkills(client, { prefix: CAMEL_BOTS_SKILL_PREFIX, log: false });
  assert.equal(first.ok, true);
  assert.equal(first.upserted.length, CAMEL_BOT_SKILLS.length);
  assert.equal(first.unchanged.length, 0);
  assert.deepEqual(first.deleted, ["camel-bots/legacy-obsolete"]);
  assert.equal(remote.has("camel-bots/legacy-obsolete"), false);
  assert.equal(remote.has("other-team/keep-me"), true);

  // 2nd sync (even with a brand new CamelRun client instance): 0 PUTs and 0 DELETEs!
  requests.length = 0;
  const freshClient = newClient();
  const second = await syncCamelRunSkills(freshClient, { prefix: CAMEL_BOTS_SKILL_PREFIX, log: false });
  assert.equal(second.ok, true);
  assert.equal(second.upserted.length, 0);
  assert.equal(second.unchanged.length, CAMEL_BOT_SKILLS.length);
  assert.equal(second.deleted.length, 0);
  assert.deepEqual(requests, [{ method: "GET", path: "/v2/skills?prefix=camel-bots%2F" }]);

  // 3rd sync with one modified skill: only that single skill is PUT.
  requests.length = 0;
  const modifiedCatalog = CAMEL_BOT_SKILLS.map(skill =>
    skill.slug === "camel-bots/sql-storage"
      ? { ...skill, markdown: `${skill.markdown}\n<!-- updated -->\n` }
      : skill,
  );
  const third = await syncCamelRunSkills(freshClient, { skills: modifiedCatalog, log: false });
  assert.deepEqual(third.upserted, ["camel-bots/sql-storage"]);
  assert.equal(third.unchanged.length, CAMEL_BOT_SKILLS.length - 1);
  assert.equal(requests.filter(r => r.method === "PUT").length, 1);

  // Opaque server hash: repeated sync on same client still makes 0 PUTs!
  remote.clear();
  opaqueServerHash = true;
  await syncCamelRunSkills(client, { log: false });
  requests.length = 0;
  const opaqueRepeat = await syncCamelRunSkills(client, { log: false });
  assert.equal(opaqueRepeat.upserted.length, 0);
  assert.equal(opaqueRepeat.unchanged.length, CAMEL_BOT_SKILLS.length);
  assert.equal(requests.filter(r => r.method === "PUT").length, 0);

  await t.test("an explicit cache remembers opaque hashes across different clients", async () => {
    const cache = new Map<string, SkillSyncCacheEntry>();
    const slugs = CAMEL_BOT_SKILLS.map(skill => skill.slug);
    const first = await syncCamelRunSkills(newClient(), { cache, log: false });
    assert.deepEqual(first.upserted, slugs);

    requests.length = 0;
    const second = await syncCamelRunSkills(newClient(), { cache, log: false });
    assert.deepEqual(second.upserted, []);
    assert.deepEqual(second.unchanged, slugs);
    assert.deepEqual(requests, [{ method: "GET", path: "/v2/skills?prefix=camel-bots%2F" }]);

    const withEmptyCache = await syncCamelRunSkills(newClient(), { cache: new Map(), log: false });
    assert.deepEqual(withEmptyCache.upserted, slugs);
  });

  // Non-fatal mode when CamelRun is unreachable: never throws!
  failAll = true;
  const failed = await syncCamelRunSkills(client, { log: false, nonFatal: true });
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /503/);
});

test("bot-manager and camel-builder v2 attach skills on PUT /v2/agents/:key and drop redundant guide/SDK MCP tools", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const runtime = await testRuntime({ url: BUILDER_V2_RUNTIME });
  const botId = "b_skills_mgr_1";
  const repoId = "repo_skills_1";
  const managerAgentId = "agt_skills_mgr_1";
  const builderAgentId = "agt_skills_bldr_1";
  const builderToolsUrl = PUBLIC_URL + BUILDER_V2_TOOLS_PATH;
  const managerToolsUrl = PUBLIC_URL + BUILDER_V2_MANAGER_TOOLS_PATH;

  await db.query("insert into users (id, name) values ($1, 'Skills Owner')", [OWNER]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'skillbot')", [botId]);
  await db.query("insert into app_bots (bot, owner, repo_id) values ($1, $2, $3)", [botId, OWNER, repoId]);

  const defs = new Map<string, any>();
  const agents = new Map<string, any>();
  const fetchV2: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.pathname.endsWith("/.well-known/jwks.json")) return runtime.fetch(input, init);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method === "PUT" && url.pathname.startsWith("/v2/definitions/")) {
      const slug = decodeURIComponent(url.pathname.slice("/v2/definitions/".length));
      defs.set(slug, body);
      return Response.json({ slug });
    }
    if (method === "PUT" && url.pathname.startsWith("/v2/agents/") && !url.pathname.endsWith("/repo")) {
      const key = decodeURIComponent(url.pathname.slice("/v2/agents/".length));
      agents.set(key, body);
      return Response.json({ id: key.includes("bot-manager") ? managerAgentId : builderAgentId });
    }
    if (method === "PUT" && url.pathname.endsWith("/repo")) {
      return Response.json({ repoId: "repo_bldr_ws_1" });
    }
    assert.fail(`Unexpected fetch: ${method} ${url.pathname}`);
  };

  // Default (v2Skills enabled): attaches skills & drops read_guide + read_sdk_reference from v2 MCP servers.
  const builder = new Builder({
    db,
    bots: {} as never,
    auth: {} as never,
    credits: {} as never,
    publicUrl: PUBLIC_URL,
    camelRun: { url: "https://run.example", apiKey: "unused", fetch: fetchV2 },
    v2Tenant: V2_TENANT,
  });

  await builder.ensureAgent(OWNER);
  await builder.managers.ensure(OWNER, botId);

  const builderDef = defs.get(definitionKey(PUBLIC_URL));
  const managerDef = defs.get(managerDefinitionKey(PUBLIC_URL));
  assert.deepEqual(builderDef.skills, [...BUILDER_SKILL_SLUGS]);
  assert.equal(builderDef.compactThresholdTokens, V2_COMPACT_THRESHOLD_TOKENS);
  assert.deepEqual(builderDef.compactOnIdle, V2_COMPACT_ON_IDLE);
  assert.deepEqual(managerDef.skills, [...CODE_SKILL_SLUGS]);
  assert.equal(managerDef.skills.includes("camel-bots/builder-chat"), false);
  assert.equal(managerDef.compactThresholdTokens, MANAGER_V2_COMPACT_THRESHOLD_TOKENS);
  assert.deepEqual(managerDef.compactOnIdle, MANAGER_V2_COMPACT_ON_IDLE);
  const builderPayload = agents.get(userAgentKey(PUBLIC_URL, OWNER));
  assert.equal(builderPayload.definition, definitionKey(PUBLIC_URL));
  assert.equal(builderPayload.skills, undefined);
  assert.equal(builderPayload.compactThresholdTokens, undefined);
  assert.equal(builderPayload.compactOnIdle, undefined);
  const managerPayload = agents.get(managerKey(PUBLIC_URL, botId));
  assert.equal(managerPayload.definition, managerDefinitionKey(PUBLIC_URL));
  assert.equal(managerPayload.skills, undefined);
  assert.equal(managerPayload.compactThresholdTokens, undefined);
  assert.equal(managerPayload.compactOnIdle, undefined);

  // Shadow heal worker v2 definition & agent upsert also carry CODE_SKILL_SLUGS, compactThresholdTokens, compactOnIdle, and lean instructions.
  const workers = new BotWorkers({
    db,
    publicUrl: PUBLIC_URL,
    v2Tenant: V2_TENANT,
    v2Fetch: fetchV2,
  });
  await workers.ensureHeal(botId, { id: repoId });
  const workerDef = defs.get(workerDefinitionKey(PUBLIC_URL));
  assert.deepEqual(workerDef.compactOnIdle, V2_COMPACT_ON_IDLE);
  const workerPayload = agents.get(healKey(PUBLIC_URL, botId));
  assert.deepEqual(workerPayload.skills, [...CODE_SKILL_SLUGS]);
  assert.equal(workerPayload.compactThresholdTokens, V2_COMPACT_THRESHOLD_TOKENS);
  assert.deepEqual(workerPayload.compactOnIdle, V2_COMPACT_ON_IDLE);
  assert.ok(Buffer.byteLength(workerV2Instructions(true, true)) <= 5_000);
  assert.match(workerV2Instructions(true, true), /offset.*limit/);

  // Instructions are lean (~4-5 KB), mention <skills> (`read_skill` / `search_skills`) and `read_file` offset/limit, and strip legacy read_guide/read_sdk_reference boilerplate.
  assert.ok(Buffer.byteLength(builderDef.instructions) <= 5_000, `builder v2 instructions too large: ${Buffer.byteLength(builderDef.instructions)}`);
  assert.ok(Buffer.byteLength(managerDef.instructions) <= 5_000, `manager v2 instructions too large: ${Buffer.byteLength(managerDef.instructions)}`);
  for (const prompt of [builderDef.instructions, managerDef.instructions]) {
    assert.match(prompt, /read_skill.*name.*read.*path/);
  }
  assert.match(builderDef.instructions, /read_skill/);
  assert.match(builderDef.instructions, /search_skills/);
  assert.match(builderDef.instructions, /offset.*limit/);
  assert.doesNotMatch(builderDef.instructions, /read_guide|read_sdk_reference/);
  assert.match(managerDef.instructions, /read_skill/);
  assert.match(managerDef.instructions, /search_skills/);
  assert.match(managerDef.instructions, /offset.*limit/);
  assert.match(managerDef.instructions, /Reread `NOTES\.md` each brief\. A new bot may lack it/);
  assert.match(managerDef.instructions, /Catch only "not found" on that read inside\s+`Promise\.all`, then create it and continue/);
  assert.doesNotMatch(managerDef.instructions, /read_guide|read_sdk_reference/);
  assert.doesNotMatch(managerV2Instructions(true, false), /read_skill/);

  // Builder v2 MCP tool list drops read_guide & read_sdk_reference when skills are enabled.
  const bldrListReq = await runtime.request(builderToolsUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" }, {
    subject: OWNER, agent: builderAgentId, tenant: V2_TENANT.tenantId, context: { builder: "user" },
  });
  const bldrListRes = await builder.toolServerV2(bldrListReq);
  assert.equal(bldrListRes.status, 200);
  const bldrTools = new Set<string>((await bldrListRes.json()).result.tools.map((t: { name: string }) => t.name));
  assert.equal(bldrTools.has("read_guide"), false);
  assert.equal(bldrTools.has("read_sdk_reference"), false);
  assert.equal(bldrTools.has("work_on_bot"), true);

  // Manager v2 MCP tool list drops read_guide & read_sdk_reference when skills are enabled.
  const mgrListReq = await runtime.request(managerToolsUrl, { jsonrpc: "2.0", id: 2, method: "tools/list" }, {
    subject: OWNER, agent: managerAgentId, tenant: V2_TENANT.tenantId, context: { builder: "manager", bot: botId },
  });
  const mgrListRes = await builder.managerToolServerV2(mgrListReq);
  assert.equal(mgrListRes.status, 200);
  const mgrTools = new Set<string>((await mgrListRes.json()).result.tools.map((t: { name: string }) => t.name));
  assert.equal(mgrTools.has("read_guide"), false);
  assert.equal(mgrTools.has("read_sdk_reference"), false);
  assert.equal(mgrTools.has("check"), true);
  assert.equal(mgrTools.has("save"), true);

  // With v2Skills: false (CAMELRUN_SKILLS=off), skills are omitted and read_guide/read_sdk_reference stay available.
  agents.clear();
  const builderOff = new Builder({
    db,
    bots: {} as never,
    auth: {} as never,
    credits: {} as never,
    publicUrl: PUBLIC_URL,
    camelRun: { url: "https://run.example", apiKey: "unused", fetch: fetchV2 },
    v2Tenant: V2_TENANT,
    v2Skills: false,
  });
  await builderOff.ensureAgent(OWNER);
  await builderOff.managers.ensure(OWNER, botId);
  assert.equal(defs.get(definitionKey(PUBLIC_URL)).skills, undefined);
  assert.equal(defs.get(managerDefinitionKey(PUBLIC_URL)).skills, undefined);
  assert.equal(agents.get(userAgentKey(PUBLIC_URL, OWNER)).skills, undefined);
  assert.equal(agents.get(managerKey(PUBLIC_URL, botId)).skills, undefined);

  const bldrOffReq = await runtime.request(builderToolsUrl, { jsonrpc: "2.0", id: 3, method: "tools/list" }, {
    subject: OWNER, agent: builderAgentId, tenant: V2_TENANT.tenantId, context: { builder: "user" },
  });
  const bldrOffTools = new Set<string>((await (await builderOff.toolServerV2(bldrOffReq)).json()).result.tools.map((t: { name: string }) => t.name));
  assert.equal(bldrOffTools.has("read_guide"), true);
  assert.equal(bldrOffTools.has("read_sdk_reference"), true);

  const mgrOffReq = await runtime.request(managerToolsUrl, { jsonrpc: "2.0", id: 4, method: "tools/list" }, {
    subject: OWNER, agent: managerAgentId, tenant: V2_TENANT.tenantId, context: { builder: "manager", bot: botId },
  });
  const mgrOffTools = new Set<string>((await (await builderOff.managerToolServerV2(mgrOffReq)).json()).result.tools.map((t: { name: string }) => t.name));
  assert.equal(mgrOffTools.has("read_guide"), true);
  assert.equal(mgrOffTools.has("read_sdk_reference"), true);
});
