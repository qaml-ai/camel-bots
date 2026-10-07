import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  byobProfileTools,
  dispatchByobProfileTool,
} from "../server/byob-profile-tools.ts";
import { assertPublicDiscordResult } from "../server/discord-platform-rpc.ts";
import type { ByobRouteService } from "../server/byob-routes.ts";
import type { PublicBotIdentity } from "../server/bot-identity.ts";

test("separate profile tools require injected human authorization and strict confirmation/generation without registering grants", async () => {
  const ownerId = "fixture-owner",
    projectId = randomUUID(),
    identityId = randomUUID(),
    identity: PublicBotIdentity = {
      identityId,
      applicationId: "1550000000000000002",
      botUserId: "1550000000000000003",
      kind: "byob",
      status: "ready",
      credentialGeneration: 7,
      displayName: "Fixture",
      applicationName: "Fixture app",
      avatarUrl: null,
    };
  let mutations = 0;
  const service: ByobRouteService = {
    list: (context) => {
      assert.deepEqual(context, { ownerId, projectId });
      return [identity];
    },
    connect: async () => {
      throw Error("Not used");
    },
    rotate: async () => {
      throw Error("Not used");
    },
    disconnect: async () => {
      throw Error("Not used");
    },
    readiness: async () => {
      throw Error("Not used");
    },
    profile: async (context, id, input) => {
      assert.deepEqual(context, { ownerId, projectId });
      assert.equal(id, identityId);
      if (input.credentialGeneration !== 7) return { status: "changed" };
      mutations++;
      return {
        status: "updated",
        brand: {
          displayName: input.username!,
          applicationName: identity.applicationName,
          avatarUrl: null,
        },
      };
    },
  };
  const auth: string[] = [],
    base = {
      service,
      ownerId,
      authorize: (
        action: "read" | "update",
        context: { ownerId: string; projectId: string },
      ) => {
        assert.deepEqual(context, { ownerId, projectId });
        auth.push(action);
      },
    };
  const metadata = await dispatchByobProfileTool({
    ...base,
    name: "camel_list_discord_profiles",
    input: { projectId },
  });
  assertPublicDiscordResult(metadata);
  assert.deepEqual(auth, ["read", "read"]);
  const update = {
    ...base,
    name: "camel_update_discord_profile",
    input: {
      projectId,
      identityId,
      input: {
        credentialGeneration: 7,
        confirm: true,
        username: "New profile",
      },
    },
  };
  assert.equal(
    ((await dispatchByobProfileTool(update)) as { status: string }).status,
    "updated",
  );
  assert.equal(mutations, 1);
  assert.deepEqual(auth.slice(-2), ["update", "update"]);
  assert.deepEqual(
    await dispatchByobProfileTool({
      ...update,
      input: {
        ...update.input,
        input: { ...update.input.input, credentialGeneration: 6 },
      },
    }),
    { status: "changed" },
  );
  for (const input of [
    { ...update.input, ownerId },
    { ...update.input, input: { ...update.input.input, confirm: false } },
    {
      ...update.input,
      input: { ...update.input.input, avatar: "https://127.0.0.1/" },
    },
  ])
    await assert.rejects(dispatchByobProfileTool({ ...update, input }));
  await assert.rejects(
    dispatchByobProfileTool({
      ...update,
      authorize: () => {
        throw Error("Grant revoked");
      },
    }),
  );
  assert.equal(mutations, 1);
  assert.deepEqual(
    await dispatchByobProfileTool({
      ...update,
      service: { ...service, profile: undefined },
    }),
    { status: "unsupported" },
  );
  assert.equal(byobProfileTools[1].annotations.idempotentHint, false);
  assert.equal(byobProfileTools[1].annotations.destructiveHint, true);
});
