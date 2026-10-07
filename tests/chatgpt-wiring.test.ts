import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { createApp } from "../server/app.ts";
import type { ChatGptPluginOptions } from "../server/chatgpt-mcp.ts";
import type { DiscordPlatformRpcRequest } from "../server/discord-platform-rpc.ts";
import type { ChatGptLinks } from "../server/chatgpt-links.ts";

// Included in the default suite after composing the actual application adapters.
// This deliberately verifies createApp's real session/origin/CSRF adapter;
// registerChatGptPlugin and its authorize callback are never called directly.
// All identities and token responses are synthetic, and all HTTP is injected.
for (const profilesEnabled of [false, true])
  test(`integrated createApp links session and revocation with profiles ${profilesEnabled ? "enabled" : "disabled"}`, async () => {
    const origin = "https://bots.example.test",
      issuer = "https://identity.provider.test",
      root = mkdtempSync(join(tmpdir(), "chatgpt-wiring-fixture-"));
    const plugin: ChatGptPluginOptions = {
      clientIds: ["synthetic-chatgpt-client"],
      provider: {
        issuer,
        async begin(challenge) {
          return issuer + "/authorize?state=" + challenge.state;
        },
        async finish() {
          return { issuer, subject: "synthetic-owner" };
        },
        async introspect(token) {
          assert.equal(token, "synthetic-wiring-token");
          const now = Math.floor(Date.now() / 1000);
          return {
            active: true,
            token_type: "Bearer",
            iss: issuer,
            sub: "synthetic-owner",
            client_id: "synthetic-chatgpt-client",
            aud: origin + "/chatgpt/mcp",
            scope: "read write",
            iat: now,
            auth_time: now,
            exp: now + 300,
          };
        },
      },
    };
    // Structural variable permits this reusable test to typecheck on the additive
    // worker branch; runtime assertions still require actual integration wiring.
    const metadataCalls: DiscordPlatformRpcRequest[] = [];
    const identityId = randomUUID();
    const options = {
      fixture: true,
      publicOrigin: origin,
      dataPath: join(root, "control.sqlite"),
      chatgptPlugin: plugin,
      ...(profilesEnabled
        ? {
            discordRemote: {
              endpoint: {
                async call(request: DiscordPlatformRpcRequest) {
                  if (request.method === "features")
                    return {
                      byob: true,
                      bindings: false,
                      managedIdentity: false,
                      commands: false,
                    };
                  assert.equal(request.method, "identity.list");
                  metadataCalls.push(request);
                  return {
                    identities: [
                      {
                        identityId,
                        kind: "byob",
                        applicationId: "1550000000000000002",
                        botUserId: "1550000000000000003",
                        status: "ready",
                        credentialGeneration: 3,
                        displayName: "Fixture bot",
                        applicationName: "Fixture application",
                        avatarUrl: null,
                      },
                    ],
                  };
                },
              },
            },
          }
        : {}),
    };
    const instance = await createApp(options);
    try {
      const login = await instance.app.inject({
        method: "POST",
        url: "/api/login",
        headers: { origin },
        payload: {},
      });
      assert.equal(login.statusCode, 200, login.body);
      const cookie = String(login.headers["set-cookie"]).split(";")[0];
      const headers = {
        host: new URL(origin).host,
        origin,
        cookie,
        "x-csrf-token": login.json().csrf,
      };
      const post = (url: string, payload: object, extra = {}) =>
        instance.app.inject({
          method: "POST",
          url,
          headers: { ...headers, ...extra },
          payload,
        });
      assert.equal(
        (
          await post(
            "/api/chatgpt/link/start",
            { scopes: ["read"] },
            { "x-csrf-token": "wrong" },
          )
        ).statusCode,
        403,
        "ChatGPT routes must be registered with the existing CSRF adapter",
      );
      assert.equal(
        (
          await post(
            "/api/chatgpt/link/start",
            { scopes: ["read"] },
            { origin: "https://foreign.example.test" },
          )
        ).statusCode,
        403,
      );
      const start = await post("/api/chatgpt/link/start", {
        scopes: ["read", "write"],
      });
      assert.equal(start.statusCode, 200, start.body);
      const state = new URL(start.json().authorizationUrl).searchParams.get(
          "state",
        ),
        flowCookie = String(start.headers["set-cookie"]).split(";")[0];
      const callback = await instance.app.inject({
        url:
          "/api/chatgpt/link/callback?state=" +
          state +
          "&code=synthetic&iss=" +
          encodeURIComponent(issuer),
        headers: { host: new URL(origin).host, cookie: flowCookie },
      });
      assert.equal(callback.statusCode, 200, callback.body);
      const consent = await post(
        "/api/chatgpt/link/consent",
        { state, acknowledgeAccountWide: true },
        { cookie: cookie + "; " + flowCookie },
      );
      assert.equal(consent.statusCode, 200, consent.body);
      // Original interactive auth_time must be strictly after local consent.
      await setTimeout(1200);
      const rpc = (method: string, params?: object) =>
        instance.app.inject({
          method: "POST",
          url: "/chatgpt/mcp",
          headers: {
            host: new URL(origin).host,
            authorization: "Bearer synthetic-wiring-token",
            accept: "application/json, text/event-stream",
          },
          payload: {
            jsonrpc: "2.0",
            id: 1,
            method,
            ...(params ? { params } : {}),
          },
        });
      const request = {
        name: "camel_create_bot",
        arguments: { name: "Wiring proof", operationId: randomUUID() },
      };
      const created = await rpc("tools/call", request);
      assert.equal(created.statusCode, 200, created.body);
      assert.notEqual(created.json().result.isError, true, created.body);
      assert.equal(instance.store.list("local-owner")[0].name, "Wiring proof");
      const foreign = instance.store.create(
        "foreign-owner",
        "Private foreign source",
      );
      const deniedOwner = await rpc("tools/call", {
        name: "camel_read_source",
        arguments: { projectId: foreign.id },
      });
      assert.equal(deniedOwner.json().result.isError, true);
      assert.doesNotMatch(deniedOwner.body, /Private foreign source/);
      const catalog = await rpc("tools/list");
      assert.equal(
        catalog.json().result.tools.length,
        profilesEnabled ? 14 : 13,
      );
      if (profilesEnabled) {
        const projectId = instance.store.list("local-owner")[0].id;
        const metadata = await rpc("tools/call", {
          name: "camel_list_discord_profiles",
          arguments: { projectId },
        });
        assert.notEqual(metadata.json().result.isError, true, metadata.body);
        assert.match(metadata.body, /Fixture bot/);
        assert.match(
          metadata.body,
          /developers\/applications\/1550000000000000002\/bot/,
        );
        assert.deepEqual(
          metadataCalls.map(({ method, scope }) => ({ method, scope })),
          [
            {
              method: "identity.list",
              scope: { ownerId: "local-owner", projectId },
            },
          ],
        );
        const deniedProfile = await rpc("tools/call", {
          name: "camel_list_discord_profiles",
          arguments: { projectId: foreign.id },
        });
        assert.equal(deniedProfile.json().result.isError, true);
        assert.equal(metadataCalls.length, 1);
      }
      assert.equal(
        catalog
          .json()
          .result.tools.some(
            (t: { name: string }) => t.name === "camel_build_bot",
          ),
        false,
      );
      const links = Reflect.get(instance, "chatgptLinks") as
        ChatGptLinks | undefined;
      assert.ok(links, "createApp must return its ChatGptLinks security hook");
      links.revokeOwner("local-owner");
      assert.equal((await rpc("tools/list")).statusCode, 401);
      assert.equal((await rpc("tools/call", request)).statusCode, 401);
    } finally {
      await instance.app.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
