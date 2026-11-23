import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Agents } from "@camelai/run";
import { Drafts, CamelFsRepoClient, draftOfRepo } from "../src/api/drafts.ts";
import { ENTRY, TEMPLATE, sourceHash } from "../src/api/bots.ts";
import { Versions } from "../src/app/versions.ts";
import { backfillBotRepos } from "../scripts/backfill-bot-repos.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";

interface FakeRepo {
  repoId: string;
  name: string;
  lineage: string;
  defaultRef: string;
  commits: Map<string, Map<string, { content: string; binary: boolean; base64: string | null }>>;
  refs: Map<string, string>;
  head: string;
  seq: number;
}

/** Minimal in-memory fake of CamelRun v2 `/v2/repos` endpoints matching worker/src/index.ts. */
function createFakeCamelFs(apiKey = "test-v2-key") {
  const repos = new Map<string, FakeRepo>();
  const calls: Array<{ method: string; path: string }> = [];
  let counter = 0;

  const hashOf = (s: string) => createHash("sha256").update(s).digest("hex");
  const treeHash = (files: Map<string, { content: string }>) =>
    hashOf([...files.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v.content}`).join("\0"));
  const commitHash = (repoId: string, seq: number, files: Map<string, { content: string }>) =>
    hashOf(`${repoId}:${seq}:${treeHash(files)}`);

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const auth = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("authorization");
    if (auth !== `Bearer ${apiKey}`) return Response.json({ error: { code: "unauthorized", message: "Bad token" } }, { status: 401 });
    calls.push({ method, path: url.pathname + url.search });

    const rawBody = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (method === "POST" && url.pathname === "/v2/repos") {
      const repoId = `repo_${++counter}`;
      const initFiles = new Map<string, { content: string; binary: boolean; base64: string | null }>();
      const head = commitHash(repoId, 0, initFiles);
      const commits = new Map([[head, initFiles]]);
      const refs = new Map([["refs/heads/main", head]]);
      const repo: FakeRepo = { repoId, name: rawBody?.name || repoId, lineage: `lin_${counter}`, defaultRef: "refs/heads/main", commits, refs, head, seq: 0 };
      repos.set(repoId, repo);
      return Response.json({ repoId, name: repo.name, lineage: repo.lineage, defaultRef: repo.defaultRef, commit: head, tree: treeHash(initFiles), createdAt: Date.now() }, { status: 201 });
    }

    const match = /^\/v2\/repos\/([^/]+)(?:\/(.+))?$/.exec(url.pathname);
    if (!match) return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
    const repoId = decodeURIComponent(match[1]!);
    const sub = match[2] ?? "";
    const repo = repos.get(repoId);
    if (!repo) return Response.json({ error: { code: "not_found", message: `Repository '${repoId}' not found` } }, { status: 404 });

    const resolveAt = (at?: string | null) => {
      const target = !at || at === repo.defaultRef || at === "main"
        ? (repo.refs.get(repo.defaultRef) ?? repo.head)
        : (repo.refs.get(at) ?? at);
      const tree = repo.commits.get(target);
      if (!tree) return null;
      return { commit: target, tree };
    };

    if (method === "GET" && sub === "") {
      const head = repo.refs.get(repo.defaultRef) ?? repo.head;
      return Response.json({
        repoId: repo.repoId, name: repo.name, lineage: repo.lineage, defaultRef: repo.defaultRef, commit: head,
        tree: treeHash(repo.commits.get(head)!),
        refs: [...repo.refs.entries()].map(([name, commit]) => ({
          name, commit, tree: treeHash(repo.commits.get(commit)!), updatedAt: Date.now(),
        })),
      });
    }

    if (method === "DELETE" && sub === "") {
      repos.delete(repoId);
      return Response.json({ deleted: true });
    }

    if (method === "POST" && sub === "fork") {
      const resolved = resolveAt(rawBody?.atCommit ?? rawBody?.sourceRef);
      if (!resolved) return Response.json({ error: { code: "not_found", message: "Unknown fork target" } }, { status: 404 });
      const forkId = `repo_${++counter}`;
      const forkedCommits = new Map<string, Map<string, { content: string; binary: boolean; base64: string | null }>>();
      for (const [k, v] of repo.commits) forkedCommits.set(k, new Map(v));
      const forkRefs = new Map([[repo.defaultRef, resolved.commit]]);
      const forked: FakeRepo = {
        repoId: forkId, name: rawBody?.name || forkId, lineage: repo.lineage, defaultRef: repo.defaultRef,
        commits: forkedCommits, refs: forkRefs, head: resolved.commit, seq: repo.seq,
      };
      repos.set(forkId, forked);
      return Response.json({
        repoId: forkId, name: forked.name, lineage: forked.lineage, defaultRef: forked.defaultRef,
        commit: resolved.commit, tree: treeHash(resolved.tree), createdAt: Date.now(),
      }, { status: 201 });
    }

    if (method === "POST" && sub === "refs") {
      const refName = String(rawBody?.ref ?? "");
      const current = repo.refs.get(refName);
      if (rawBody?.expectedCommit && current !== rawBody.expectedCommit) {
        return Response.json({ error: { code: "cas_conflict", message: "Ref CAS conflict" } }, { status: 409 });
      }
      if (rawBody?.delete) {
        repo.refs.delete(refName);
        return Response.json({ ref: refName, deleted: true });
      }
      const commit = String(rawBody?.commit ?? "");
      const tree = repo.commits.get(commit);
      if (!tree) return Response.json({ error: { code: "not_found", message: "Unknown commit" } }, { status: 404 });
      repo.refs.set(refName, commit);
      if (refName === repo.defaultRef) repo.head = commit;
      return Response.json({ ref: refName, commit, tree: treeHash(tree) });
    }

    if (method === "GET" && sub === "read-all") {
      const resolved = resolveAt(url.searchParams.get("at"));
      if (!resolved) return Response.json({ error: { code: "not_found", message: "Unknown commit" } }, { status: 404 });
      const files = [...resolved.tree.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([path, entry]) => ({
        path,
        size: Buffer.byteLength(entry.content),
        mode: 0o644,
        hash: hashOf(entry.content),
        binary: entry.binary,
        content: entry.binary ? null : entry.content,
        base64: entry.base64,
      }));
      return Response.json({ commit: resolved.commit, files });
    }

    if (method === "GET" && sub === "files") {
      const path = (url.searchParams.get("path") ?? "").replace(/^\/+/, "");
      const resolved = resolveAt(url.searchParams.get("at"));
      const entry = resolved?.tree.get(path);
      if (!resolved || !entry) return Response.json({ error: { code: "not_found", message: "No such file" } }, { status: 404 });
      const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : undefined;
      const offset = url.searchParams.get("offset") ? Number(url.searchParams.get("offset")) : 0;
      const sliced = limit !== undefined ? Buffer.from(entry.content).subarray(offset, offset + limit).toString("utf8") : entry.content;
      return Response.json({
        commit: resolved.commit, path, size: Buffer.byteLength(entry.content), mode: 0o644,
        binary: entry.binary, content: entry.binary ? null : sliced, base64: entry.base64,
      });
    }

    if (method === "GET" && sub === "ls") {
      const resolved = resolveAt(url.searchParams.get("at"));
      if (!resolved) return Response.json({ error: { code: "not_found", message: "Unknown commit" } }, { status: 404 });
      const entries = [...resolved.tree.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([path, entry]) => ({
        path, type: "file" as const, size: Buffer.byteLength(entry.content), mode: 0o644, hash: hashOf(entry.content),
      }));
      return Response.json({ commit: resolved.commit, entries });
    }

    if (method === "POST" && sub === "write") {
      const targetRef = rawBody?.ref || repo.defaultRef;
      const currentCommit = repo.refs.get(targetRef) ?? repo.head;
      if (rawBody?.expectedCommit && rawBody.expectedCommit !== currentCommit) {
        return Response.json({ error: { code: "cas_conflict", message: "Commit conflict" } }, { status: 409 });
      }
      const next = new Map(repo.commits.get(currentCommit)!);
      const changed: string[] = [];
      for (const d of rawBody?.deletes ?? []) {
        next.delete(String(d).replace(/^\/+/, ""));
        changed.push(String(d));
      }
      for (const p of rawBody?.puts ?? []) {
        const clean = String(p.path).replace(/^\/+/, "");
        const content = p.base64 ? Buffer.from(p.base64, "base64").toString("utf8") : String(p.content ?? "");
        next.set(clean, { content, binary: false, base64: null });
        changed.push(clean);
      }
      repo.seq++;
      const nextCommit = commitHash(repoId, repo.seq, next);
      repo.commits.set(nextCommit, next);
      repo.refs.set(targetRef, nextCommit);
      if (targetRef === repo.defaultRef) repo.head = nextCommit;
      return Response.json({ commit: nextCommit, tree: treeHash(next), changed, totalBytes: 0 });
    }

    if (method === "POST" && sub === "restore") {
      const targetRef = rawBody?.ref || repo.defaultRef;
      const currentCommit = repo.refs.get(targetRef) ?? repo.head;
      if (rawBody?.expectedCommit && rawBody.expectedCommit !== currentCommit) {
        return Response.json({ error: { code: "cas_conflict", message: "Restore CAS conflict" } }, { status: 409 });
      }
      const resolvedTarget = resolveAt(rawBody?.targetCommit);
      if (!resolvedTarget) return Response.json({ error: { code: "not_found", message: "Unknown targetCommit" } }, { status: 404 });
      repo.seq++;
      const nextTree = new Map(resolvedTarget.tree);
      const nextCommit = commitHash(repoId, repo.seq, nextTree);
      repo.commits.set(nextCommit, nextTree);
      repo.refs.set(targetRef, nextCommit);
      if (targetRef === repo.defaultRef) repo.head = nextCommit;
      return Response.json({ commit: nextCommit, tree: treeHash(nextTree) });
    }

    return Response.json({ error: { code: "not_found", message: "Unhandled route" } }, { status: 404 });
  };

  return { repos, calls, fetcher, apiKey, url: "https://run.camelai.com/v2" };
}

test("draftOfRepo filters invalid paths, binary files, and oversized files", () => {
  const draft = draftOfRepo([
    { path: "bot.ts", size: 10, mode: 0o644, hash: "a", binary: false, content: "export {}", base64: null },
    { path: "notes.txt", size: 4, mode: 0o644, hash: "b", binary: false, content: "skip", base64: null },
    { path: "lib/bin.ts", size: 4, mode: 0o644, hash: "c", binary: true, content: null, base64: "AAAA" },
  ], "sha_head");
  assert.deepEqual(draft.files, { "bot.ts": "export {}" });
  assert.deepEqual(draft.ignored, ["notes.txt"]);
  assert.equal(draft.problems.length, 1);
  assert.equal(draft.commit, "sha_head");
});

test("Drafts backed by CamelFS repos collapses draft/saved/live to HEAD + live commits", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const cfs = createFakeCamelFs();
  const drafts = new Drafts(db, {} as never, bot => `bot-${bot}`, { url: cfs.url, apiKey: cfs.apiKey, fetch: cfs.fetcher });
  const versions = new Versions(db);

  await db.query("insert into users (id, name) values ('100000000000000001', 'Owner')");
  await db.query("insert into discord_bots (bot, name) values ('b_cfs1', 'mochi')");
  await db.query("insert into app_bots (bot, owner) values ('b_cfs1', '100000000000000001')");

  // Before repo creation, saved() returns TEMPLATE.
  assert.deepEqual((await drafts.saved("b_cfs1")).files, { [ENTRY]: TEMPLATE });
  assert.equal(await drafts.unsaved("b_cfs1"), false);

  // ensureRepo creates and seeds a CamelFS repo and stores app_bots.repo_id.
  const repoId = await drafts.ensureRepo("b_cfs1");
  assert.equal(await drafts.repoIdOf("b_cfs1"), repoId);
  assert.equal(await drafts.ensureRepo("b_cfs1"), repoId); // idempotent

  // Write a file -> HEAD advances immediately and saved() reflects HEAD with no separate save step.
  const v1Code = "export const manifest = { name: 'v1' };";
  const w1 = await drafts.write("b_cfs1", [
    { path: "bot.ts", content: v1Code, version: 1 },
    { path: "NOTES.md", content: "# Notes\nHello world", version: 0 },
  ]);
  assert.ok(w1.commit);
  assert.equal((await drafts.saved("b_cfs1")).files["bot.ts"], v1Code);
  assert.equal((await drafts.saved("b_cfs1")).commit, w1.commit);

  // Glance lists files and reads NOTES.md.
  const glance = await drafts.glance("b_cfs1", { files: 10, notesBytes: 100 });
  assert.deepEqual(glance.files, ["NOTES.md", "bot.ts"]);
  assert.equal(glance.notes, "# Notes\nHello world");

  // Record v1 release with commit_sha.
  const made1 = await drafts.withReleaseSnapshot("b_cfs1", { "bot.ts": v1Code, "NOTES.md": "# Notes\nHello world" }, w1.commit!, pin =>
    versions.create("b_cfs1", "/* v1 */", { name: "v1" } as never, async v => {
      const sha = await pin(v);
      return { sourceHash: sourceHash({ "bot.ts": v1Code }), snapshot: sha, commitSha: sha };
    }));
  await db.query("insert into bot_releases (bot, version) values ('b_cfs1', $1) on conflict (bot) do update set version = excluded.version", [made1.version]);

  assert.equal(await drafts.unsaved("b_cfs1"), false);
  assert.equal(await drafts.savedMatchesVersion("b_cfs1", made1.version), true);

  // Edit HEAD -> unsaved becomes true, savedMatchesVersion becomes false, while v1 remains readable at its commit_sha.
  const v2Code = "export const manifest = { name: 'v2' };";
  const w2 = await drafts.write("b_cfs1", [{ path: "bot.ts", content: v2Code, version: 1 }], { expectedCommit: w1.commit! });
  assert.notEqual(w2.commit, w1.commit);
  assert.equal(await drafts.unsaved("b_cfs1"), true);
  assert.equal(await drafts.savedMatchesVersion("b_cfs1", made1.version), false);
  assert.equal((await drafts.version("b_cfs1", made1.version))?.["bot.ts"], v1Code);
  assert.equal((await drafts.read("b_cfs1")).files["bot.ts"], v2Code);

  // Restore to v1 -> HEAD tree matches v1 again.
  const restored = await drafts.restoreRepo("b_cfs1", w1.commit!);
  assert.ok(restored.commit);
  assert.equal((await drafts.read("b_cfs1")).files["bot.ts"], v1Code);
  assert.equal(await drafts.savedMatchesVersion("b_cfs1", made1.version), true);

  // Version paths and scratch repo + delete.
  const paths = await drafts.versionPaths("b_cfs1", [made1.version]);
  assert.deepEqual(paths.get(made1.version), ["NOTES.md", "bot.ts"]);

  const scratch = await drafts.scratch("b_cfs1", "att1", { "bot.ts": "export {}" });
  assert.deepEqual(await scratch.files(), { "bot.ts": "export {}" });
  await scratch.remove();
  assert.equal(cfs.repos.has(scratch.id), false);

  await drafts.remove("b_cfs1");
  assert.equal(cfs.repos.has(repoId), false);
});

test("backfillBotRepos migrates v1 draft_volume + bot_versions snapshots into CamelFS repos idempotently", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const v1 = await fakeCamelRun();
  const cfs = createFakeCamelFs();
  const v1Runtime = new Agents({ url: v1.url, apiKey: v1.apiKey, fetch: v1.fetch }).runtime;
  const v2Client = new CamelFsRepoClient({ url: cfs.url, apiKey: cfs.apiKey, fetch: cfs.fetcher });

  try {
    await db.query("insert into users (id, name) values ('200000000000000001', 'Owner')");
    await db.query("insert into discord_bots (bot, name) values ('b_mig1', 'migrated')");
    const proj = await v1Runtime.projects.create({ key: "bot-b_mig1", name: "migrated", template: { "bot.ts": "// v1" } });
    const snap1 = await proj.volume.snapshot({ name: "release:v1", pinned: true });
    await proj.volume.write("bot.ts", "// v2");
    await proj.volume.write("lib/util.ts", "export const x = 2;");
    const snap2 = await proj.volume.snapshot({ name: "release:v2", pinned: true });
    await proj.volume.write("bot.ts", "// head draft");

    await db.query("insert into app_bots (bot, owner, draft_volume, saved_snapshot) values ('b_mig1', '200000000000000001', $1, $2)", [proj.id, snap2.id]);
    await db.query("insert into bot_versions (bot, version, script, manifest, snapshot) values ('b_mig1', 1, 's1', '{}', $1), ('b_mig1', 2, 's2', '{}', $2)", [snap1.id, snap2.id]);

    const logs: Record<string, unknown>[] = [];
    // Dry run touches nothing.
    const dry = await backfillBotRepos({ db, v1Runtime, v2Client, publicUrl: "https://bots.camelai.com", dryRun: true, log: e => logs.push(e) });
    assert.equal(dry.total, 1);
    assert.equal(dry.migrated, 1);
    assert.equal(cfs.repos.size, 0);

    // Real run migrates both versions + draft HEAD.
    const run1 = await backfillBotRepos({ db, v1Runtime, v2Client, publicUrl: "https://bots.camelai.com", log: e => logs.push(e) });
    assert.equal(run1.failed, 0);
    assert.equal(run1.migrated, 1);
    assert.equal(run1.versionsMigrated, 2);

    const { rows: [botRow] } = await db.query("select repo_id from app_bots where bot = 'b_mig1'");
    assert.ok(botRow.repo_id);
    const { rows: verRows } = await db.query("select version, commit_sha from bot_versions where bot = 'b_mig1' order by version asc");
    assert.equal(verRows.length, 2);
    assert.ok(verRows[0].commit_sha);
    assert.ok(verRows[1].commit_sha);
    assert.notEqual(verRows[0].commit_sha, verRows[1].commit_sha);

    // Verify historical commits and HEAD content match v1 exactly.
    const atV1 = await v2Client.readAll(botRow.repo_id, { at: verRows[0].commit_sha });
    assert.equal(atV1.files.find(f => f.path === "bot.ts")?.content, "// v1");
    const atV2 = await v2Client.readAll(botRow.repo_id, { at: verRows[1].commit_sha });
    assert.equal(atV2.files.find(f => f.path === "bot.ts")?.content, "// v2");
    assert.equal(atV2.files.find(f => f.path === "lib/util.ts")?.content, "export const x = 2;");
    const atHead = await v2Client.readAll(botRow.repo_id);
    assert.equal(atHead.files.find(f => f.path === "bot.ts")?.content, "// head draft");

    // Second run is a complete no-op (idempotent).
    const repoCountBefore = cfs.repos.size;
    const run2 = await backfillBotRepos({ db, v1Runtime, v2Client, publicUrl: "https://bots.camelai.com", log: e => logs.push(e) });
    assert.equal(run2.total, 0);
    assert.equal(run2.migrated, 0);
    assert.equal(cfs.repos.size, repoCountBefore);
  } finally {
    await v1.close();
  }
});
