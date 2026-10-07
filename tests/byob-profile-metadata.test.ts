import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  byobProfileMetadataTool,
  projectDiscordProfiles,
  readDiscordProfiles,
} from "../server/byob-profile-metadata.ts";

const projectId = randomUUID();
const publicProfile = {
  identityId: randomUUID(),
  kind: "byob" as const,
  applicationId: "1550000000000000002",
  botUserId: "1550000000000000003",
  status: "ready" as const,
  credentialGeneration: 3,
  displayName: "Private fixture bot",
  applicationName: "Fixture application",
  avatarUrl: null,
};

test("metadata is bounded public BYOB data with a generated canonical Bot page", () => {
  const [profile] = projectDiscordProfiles([publicProfile]);
  assert.deepEqual(profile, {
    ...publicProfile,
    editInDiscordUrl:
      "https://discord.com/developers/applications/1550000000000000002/bot",
  });
  assert.equal("browserEditorUrl" in profile, false);
  assert.equal(byobProfileMetadataTool.name, "camel_list_discord_profiles");
  assert.deepEqual(byobProfileMetadataTool.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
});

test("raw private/managed records and deceptive or oversized metadata fail closed", () => {
  for (const input of [
    [{ ...publicProfile, ownerId: "alice" }],
    [{ ...publicProfile, secretRef: "private-vault-reference" }],
    [{ ...publicProfile, token: "private-fixture-token" }],
    [{ ...publicProfile, kind: "managed" }],
    [{ ...publicProfile, applicationId: "2/../../secret" }],
    [{ ...publicProfile, avatarUrl: "http://127.0.0.1/internal" }],
    [{ ...publicProfile, avatarUrl: "https://cdn.discordapp.com.evil/secret" }],
    [{ ...publicProfile, displayName: "a".repeat(101) }],
    Array(11).fill(publicProfile),
  ]) {
    assert.throws(() => projectDiscordProfiles(input), {
      message: "Discord profile metadata unavailable",
    });
  }
});

test("reader uses trusted owner scope and performs live checks before and after await", async () => {
  const checks: string[] = [];
  const result = await readDiscordProfiles({
    input: { projectId },
    ownerId: "alice",
    check: () => checks.push("check"),
    async listDiscordProfiles(scope) {
      assert.deepEqual(scope, { projectId, ownerId: "alice" });
      checks.push("list");
      return projectDiscordProfiles([publicProfile]);
    },
  });
  assert.deepEqual(checks, ["check", "list", "check"]);
  assert.equal(result.profiles[0].credentialGeneration, 3);
});

test("model owner/grant/confirmation fields and invalid project input never dispatch", async () => {
  let calls = 0;
  for (const input of [
    {},
    { projectId: "invalid" },
    { projectId, ownerId: "bob" },
    { projectId, scope: "deploy" },
    { projectId, confirm: true },
    { projectId, credentialGeneration: 3 },
  ]) {
    await assert.rejects(
      readDiscordProfiles({
        input,
        ownerId: "alice",
        check() {},
        async listDiscordProfiles() {
          calls++;
          return [];
        },
      }),
      { message: "Invalid Discord profile metadata request" },
    );
  }
  assert.equal(calls, 0);
});

test("authorization failures propagate unchanged and revoke a pending read", async () => {
  let allowed = true;
  const denial = new Error("OAuth owner revoked");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const options = {
    input: { projectId },
    ownerId: "alice",
    check() {
      if (!allowed) throw denial;
    },
    async listDiscordProfiles() {
      calls++;
      await gate;
      return projectDiscordProfiles([publicProfile]);
    },
  };
  const pending = readDiscordProfiles(options);
  allowed = false;
  release();
  await assert.rejects(pending, (error) => error === denial);
  await assert.rejects(
    readDiscordProfiles(options),
    (error) => error === denial,
  );
  assert.equal(calls, 1);
});

test("injected reader cannot return private fields or arbitrary generated links", async () => {
  const [profile] = projectDiscordProfiles([publicProfile]);
  for (const extra of [
    { ownerId: "private-owner" },
    { secretRef: "private-reference" },
    { editInDiscordUrl: "https://evil.example/steal" },
    {
      editInDiscordUrl:
        "https://discord.com/developers/applications/1550000000000000009/bot",
    },
    { browserEditorUrl: "https://bots.example/?guessed=1" },
  ]) {
    await assert.rejects(
      readDiscordProfiles({
        input: { projectId },
        ownerId: "alice",
        check() {},
        async listDiscordProfiles() {
          return [{ ...profile, ...extra }];
        },
      }),
      { message: "Discord profile metadata unavailable" },
    );
  }
});
