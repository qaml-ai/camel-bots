import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { registerDiscordBindingRoutes } from "../server/discord-binding-routes.ts";
import { fixture, guild, channel } from "./helpers/managed-discord.ts";

test("modular binding routes enforce trusted project ownership, CSRF, strict fields and single-use proofs; public views contain no identity credentials", async () => {
  const f = fixture(),
    app = Fastify();
  try {
    registerDiscordBindingRoutes(app, {
      routing: f.routing,
      authorize: async (req, projectId) => {
        if (
          req.headers.authorization !== "fixture-owner" ||
          projectId !== f.scope.projectId
        )
          throw Error("Denied");
        return f.scope;
      },
      assertMutation: (req) => {
        if (
          req.headers.origin !== "https://fixture.invalid" ||
          req.headers["x-csrf-token"] !== "fixture-csrf"
        )
          throw Error("Denied");
      },
      projectIdentity: () => f.identity(),
    });
    const url = "/api/bots/" + f.scope.projectId + "/discord-bindings",
      headers = {
        authorization: "fixture-owner",
        origin: "https://fixture.invalid",
        "x-csrf-token": "fixture-csrf",
      },
      selection = {
        guildId: guild,
        channelIds: [channel],
        defaultMessages: true,
      };
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: url + "/proof",
          payload: selection,
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: url + "/proof",
          headers: { ...headers, "x-csrf-token": "wrong" },
          payload: selection,
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: url + "/proof",
          headers,
          payload: { ...selection, identityId: f.identityId },
        })
      ).statusCode,
      403,
    );
    const proof = (
      await app.inject({
        method: "POST",
        url: url + "/proof",
        headers,
        payload: selection,
      })
    ).json();
    const result = await app.inject({
      method: "POST",
      url,
      headers,
      payload: proof,
    });
    assert.equal(result.statusCode, 200);
    assert.equal(
      (await app.inject({ method: "POST", url, headers, payload: proof }))
        .statusCode,
      403,
    );
    const view = await app.inject({ method: "GET", url, headers });
    assert.equal(view.statusCode, 200);
    assert.equal(view.headers["cache-control"], "no-store");
    assert(!view.body.includes("ownerId"));
    assert(!view.body.includes("identityId"));
    assert(!view.body.includes("secretRef"));
    const other = await f.bind(f.other, { defaultMessages: false });
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: url + "/disconnect",
          headers,
          payload: { bindingId: other.bindingId },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: url + "/disconnect",
          headers,
          payload: result.json(),
        })
      ).statusCode,
      200,
    );
    assert.equal(f.routing.bindings(f.other)[0].state, "active");
  } finally {
    await app.close();
    f.close();
  }
});
