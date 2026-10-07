import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CapabilityEvent,
  CapabilityProposal,
  CommandManifest,
  commandArguments,
  routingIdentity,
  MessageEvent,
} from "../server/discord-capabilities.ts";
import { guildCommandData } from "../runner/discord-gateway.ts";
import {
  fixture,
  manifest,
  guild,
  channel,
  guild2,
  channel2,
  commandId,
} from "./helpers/managed-discord.ts";

test("routing projection excludes vault references; strict event/action/manifest schemas bound unsupported authority and options", () => {
  const f = fixture();
  try {
    const identity = routingIdentity({
      ...f.identity(),
      ownerId: "platform",
      secretRef: "vault:opaque",
    });
    assert(!("secretRef" in identity));
    assert(!("ownerId" in identity));
    assert.throws(() =>
      CapabilityEvent.parse({
        version: 2,
        kind: "discord.modal",
        token: "private",
      }),
    );
    assert.throws(() =>
      CapabilityProposal.parse({
        actions: [
          { type: "reply", response: { text: "hi" }, channelId: channel },
        ],
      }),
    );
    assert.throws(() =>
      CapabilityProposal.parse({
        actions: [
          {
            type: "reply",
            response: { text: "hi", allowedMentions: { parse: ["everyone"] } },
          },
        ],
      }),
    );
    assert.throws(() =>
      CommandManifest.parse({
        version: 1,
        commands: [manifest.commands[0], manifest.commands[0]],
      }),
    );
    assert.throws(() =>
      commandArguments(manifest.commands[0], { amount: "2" }),
    );
    assert.throws(() =>
      commandArguments(manifest.commands[0], { amount: 2, foreign: true }),
    );
    assert.throws(() =>
      commandArguments(manifest.commands[0], {
        amount: 2,
        target: "user-name",
      }),
    );
    assert.deepEqual(commandArguments(manifest.commands[0], { amount: 2 }), {
      amount: 2,
    });
    assert.throws(
      () => MessageEvent.shape.text.parse("Bearer " + "x".repeat(30)),
      /Credential-like/,
    );
    assert.throws(
      () =>
        CapabilityProposal.parse({
          actions: [
            { type: "reply", response: { text: "art_" + "x".repeat(30) } },
          ],
        }),
      /Credential-like/,
    );
    assert.equal(
      guildCommandData("camel-fixture", manifest.commands).options?.[0].name,
      "count",
    );
  } finally {
    f.close();
  }
});
test("short-lived single-use proofs bind caller, installation, identity generation and exact expiry", async () => {
  const f = fixture();
  try {
    const p = await f.routing.issueBindingProof(f.scope, {
      identityId: f.identityId,
      guildId: guild,
      channelIds: [channel, channel2],
      defaultMessages: true,
    });
    assert.throws(() => f.routing.bind(f.other, p), /proof unavailable/);
    assert.throws(
      () => f.routing.bind(f.scope, { ...p, expiresAt: p.expiresAt + 1 }),
      /expired/,
    );
    const b = f.routing.bind(f.scope, p);
    assert.equal(b.channelIds.length, 2);
    assert.throws(() => f.routing.bind(f.scope, p), /unavailable/);
    const p2 = await f.routing.issueBindingProof(f.scope, {
      identityId: f.identityId,
      guildId: guild2,
      channelIds: [channel2],
      defaultMessages: false,
    });
    f.rotate();
    assert.throws(() => f.routing.bind(f.scope, p2), /identity changed/);
    const p3 = await f.routing.issueBindingProof(f.scope, {
      identityId: f.identityId,
      guildId: guild2,
      channelIds: [channel2],
      defaultMessages: false,
    });
    f.advance(60000);
    assert.throws(() => f.routing.bind(f.scope, p3), /expired/);
    assert.equal(
      (
        f.db
          .prepare(
            "SELECT count(*) n FROM discord_binding_proofs WHERE consumed=1",
          )
          .get() as { n: number }
      ).n,
      1,
    );
  } finally {
    f.close();
  }
});
test("installation authorization, permission changes and deletion while verification awaits cannot create a binding", async () => {
  const f = fixture();
  try {
    f.setPermissions("1024");
    await assert.rejects(f.bind(), /permission proof denied/);
    f.setPermissions("3072");
    const original = f.authority.verifyInstallation;
    f.authority.verifyInstallation = async (...args) => {
      const result = await original(...args);
      f.deleteProject();
      return result;
    };
    await assert.rejects(f.bind(), /deleted or unauthorized/);
    assert.equal(
      (
        f.db.prepare("SELECT count(*) n FROM discord_bindings").get() as {
          n: number;
        }
      ).n,
      0,
    );
  } finally {
    f.close();
  }
});
test("multi-guild/multi-channel routing persists and selects one default or an explicit project, never fans out", async () => {
  const f = fixture();
  try {
    const a = await f.bind(f.scope, { channelIds: [channel, channel2] }),
      b = await f.bind(f.scope, { guildId: guild2, channelIds: [channel2] });
    await assert.rejects(f.bind(f.other), /default route conflict/);
    const other = await f.bind(f.other, { defaultMessages: false });
    assert.equal(
      f.routing.resolveMessage(f.identityId, 1, guild, channel).binding
        .bindingId,
      a.bindingId,
    );
    assert.equal(
      f.routing.resolveMessage(f.identityId, 1, guild, channel, other.selector)
        .binding.bindingId,
      other.bindingId,
    );
    assert.throws(() =>
      f.routing.resolveMessage(f.identityId, 1, guild, channel, "p-unknown"),
    );
    f.restart();
    assert.equal(f.routing.bindings(f.scope).length, 2);
    assert.equal(
      f.routing.resolveMessage(f.identityId, 1, guild2, channel2).binding
        .bindingId,
      b.bindingId,
    );
    f.routing.revokeBinding(f.scope, a.bindingId);
    assert.throws(() =>
      f.routing.resolveMessage(f.identityId, 1, guild, channel),
    );
    assert.equal(
      f.routing.resolveMessage(f.identityId, 1, guild, channel, other.selector)
        .binding.bindingId,
      other.bindingId,
    );
  } finally {
    f.close();
  }
});
test("command plans are release-bound, collide safely and persist Discord IDs without bulk overwrite", async () => {
  const f = fixture();
  try {
    const a = await f.command(),
      other = await f.command(f.other, { defaultMessages: false });
    const root = f.routing.commandRecord(a.bindingId)!.root;
    assert.notEqual(root, f.routing.commandRecord(other.bindingId)!.root);
    assert(root.length <= 32);
    assert.throws(
      () =>
        f.routing.planCommands(
          f.scope,
          a.bindingId,
          { version: 1, commands: [{ name: "tampered", description: "Oops" }] },
          "a".repeat(64),
        ),
      /Manifest differs/,
    );
    const input = {
      identityId: f.identityId,
      credentialGeneration: 1,
      applicationId: f.identity().applicationId,
      guildId: guild,
      channelId: channel,
      commandId,
      root,
      command: "count",
      arguments: { amount: 2 },
      memberPermissions: "2147483648",
      installationGuildId: guild,
    };
    assert.equal(
      f.routing.resolveCommand(input).binding.bindingId,
      a.bindingId,
    );
    for (const edits of [
      { commandId: "1556799758314635401" },
      { applicationId: "1556799758314635401" },
      { installationGuildId: guild2 },
      { channelId: "1556799758314635401" },
      { arguments: { amount: "2" } },
      { memberPermissions: "0" },
    ])
      assert.throws(() => f.routing.resolveCommand({ ...input, ...edits }));
    f.restart();
    assert.equal(f.routing.commandRecord(a.bindingId)!.phase, "ready");
    assert.equal(f.routing.commandRecord(a.bindingId)!.commandId, commandId);
    const row = f.db
      .prepare("SELECT json FROM discord_commands WHERE binding=?")
      .get(a.bindingId) as { json: string };
    const tampered = JSON.parse(row.json);
    tampered.manifest.commands[0].name = "foreign";
    f.db
      .prepare("UPDATE discord_commands SET json=? WHERE binding=?")
      .run(JSON.stringify(tampered), a.bindingId);
    assert.throws(
      () => f.routing.commandRecord(a.bindingId),
      /identity conflict/,
    );
  } finally {
    f.close();
  }
});
test("rotation invalidates old bindings; verified renewal preserves only the same project's owned command", async () => {
  const f = fixture();
  try {
    const old = await f.command(),
      prior = f.routing.commandRecord(old.bindingId)!;
    f.rotate();
    assert(!f.routing.bindingUsable(f.scope, old.bindingId));
    assert.throws(() =>
      f.routing.resolveMessage(f.identityId, 1, guild, channel),
    );
    const renewed = await f.bind(),
      plan = f.routing.planCommands(
        f.scope,
        renewed.bindingId,
        manifest,
        "a".repeat(64),
      );
    assert.equal(plan.commandId, commandId);
    assert.equal(plan.root, prior.root);
    await f.routing.registerCommands(
      f.scope,
      renewed.bindingId,
      plan.digest,
      async (p) => {
        assert.equal(p.previousCommandId, commandId);
        return { commandId };
      },
    );
    assert.equal(
      f.routing.resolveMessage(f.identityId, 2, guild, channel).binding
        .bindingId,
      renewed.bindingId,
    );
    assert.equal(f.routing.commandRecord(old.bindingId), undefined);
    f.restart();
    assert.equal(f.routing.commandRecord(renewed.bindingId)!.phase, "ready");
  } finally {
    f.close();
  }
});
test("registration cannot become ready after deletion, release changes or generation rotation", async () => {
  for (const mutation of ["delete", "release", "rotate"] as const) {
    const f = fixture();
    try {
      const b = await f.bind(),
        plan = f.routing.planCommands(
          f.scope,
          b.bindingId,
          manifest,
          "a".repeat(64),
        );
      await assert.rejects(
        f.routing.registerCommands(
          f.scope,
          b.bindingId,
          plan.digest,
          async () => {
            if (mutation === "delete") f.deleteProject();
            if (mutation === "release") f.setRelease("b".repeat(64));
            if (mutation === "rotate") f.rotate();
            return { commandId };
          },
        ),
        /uncertain/,
      );
      assert.equal(f.routing.commandRecord(b.bindingId)!.phase, "uncertain");
    } finally {
      f.close();
    }
  }
});
test("trusted defer, edit and followup occur once; durable completion deduplicates after restart and rejects tampering", async () => {
  const f = fixture();
  try {
    const b = await f.command(),
      event = f.commandEvent(b),
      calls: string[] = [];
    const execute = async () => {
      calls.push("execute");
      return {
        actions: [
          {
            type: "reply",
            response: { embeds: [{ title: "Count", description: "1" }] },
          },
          { type: "followup", response: { text: "Done" } },
        ],
      };
    };
    const transport = {
      defer: async (e: boolean) => {
        calls.push("defer:" + e);
      },
      reply: async () => {
        calls.push("reply");
      },
      followup: async () => {
        calls.push("followup");
      },
    };
    await f.actions.dispatch(f.scope, event, execute, transport, {
      receivedAt: f.now(),
    });
    assert.deepEqual(calls, ["defer:true", "execute", "reply", "followup"]);
    f.restart();
    assert.deepEqual(
      await f.actions.dispatch(f.scope, event, execute, transport, {
        receivedAt: f.now(),
      }),
      { duplicate: true },
    );
    assert.equal(calls.length, 4);
    await assert.rejects(
      f.actions.dispatch(
        f.scope,
        { ...event, author: "changed" },
        execute,
        transport,
        { receivedAt: f.now() },
      ),
      /ID conflict/,
    );
    assert.deepEqual(
      f.db
        .prepare("SELECT status FROM discord_effects ORDER BY id")
        .all()
        .map((r) => r.status),
      ["sent", "sent"],
    );
    const persisted = JSON.stringify(
      f.db.prepare("SELECT * FROM discord_invocations").all(),
    );
    assert(!persisted.includes("secretRef"));
    assert(!persisted.includes("token"));
  } finally {
    f.close();
  }
});
test("ack deadline, response expiry, revoked identity and missing EmbedLinks prevent effects", async () => {
  for (const mutation of [
    "ack",
    "expiry",
    "rotate",
    "revoke",
    "embed",
  ] as const) {
    const f = fixture();
    try {
      const b = await f.command(),
        event = f.commandEvent(b),
        sent: string[] = [];
      if (mutation === "ack") f.advance(2501);
      const receivedAt = mutation === "ack" ? f.now() - 2501 : f.now();
      await assert.rejects(
        f.actions.dispatch(
          f.scope,
          event,
          async () => {
            if (mutation === "expiry") f.advance(14 * 60000);
            if (mutation === "rotate") f.rotate();
            if (mutation === "revoke") f.revokeIdentity();
            if (mutation === "embed") f.setPermissions("3072");
            return {
              actions: [
                { type: "reply", response: { embeds: [{ title: "hi" }] } },
              ],
            };
          },
          {
            defer: async () => {
              sent.push("defer");
            },
            reply: async () => {
              sent.push("send");
            },
          },
          { receivedAt },
        ),
      );
      assert(!sent.includes("send"));
    } finally {
      f.close();
    }
  }
});
test("deletion during Worker or permission await fences delivery; uncertain sends never retry", async () => {
  const f = fixture();
  try {
    const b = await f.command(),
      event = f.commandEvent(b);
    let sends = 0;
    await assert.rejects(
      f.actions.dispatch(
        f.scope,
        event,
        async () => {
          f.deleteProject();
          return { actions: [{ type: "reply", response: { text: "unsafe" } }] };
        },
        {
          defer: async () => {},
          reply: async () => {
            sends++;
          },
        },
        { receivedAt: f.now() },
      ),
      /uncertain/,
    );
    assert.equal(sends, 0);
    f.restart();
    assert.equal(
      f.db.prepare("SELECT phase FROM discord_invocations").get()!.phase,
      "uncertain",
    );
  } finally {
    f.close();
  }
  const p = fixture();
  try {
    const b = await p.command(),
      event = p.commandEvent(b);
    let reads = 0,
      sends = 0;
    p.authority.channelPermissions = async () => {
      if (++reads === 2) p.deleteProject();
      return "19456";
    };
    await assert.rejects(
      p.actions.dispatch(
        p.scope,
        event,
        async () => ({
          actions: [{ type: "reply", response: { text: "hi" } }],
        }),
        {
          defer: async () => {},
          reply: async () => {
            sends++;
          },
        },
        { receivedAt: p.now() },
      ),
    );
    assert.equal(sends, 0);
  } finally {
    p.close();
  }
  const u = fixture();
  try {
    const b = await u.command(),
      event = u.commandEvent(b);
    let sends = 0;
    const run = () =>
      u.actions.dispatch(
        u.scope,
        event,
        async () => ({
          actions: [{ type: "reply", response: { text: "hi" } }],
        }),
        {
          defer: async () => {},
          reply: async () => {
            sends++;
            throw Error("request with private token");
          },
        },
        { receivedAt: u.now() },
      );
    await assert.rejects(
      run(),
      (e) => e instanceof Error && !e.message.includes("token"),
    );
    u.restart();
    await assert.rejects(run(), /no replay/);
    assert.equal(sends, 1);
    assert.equal(
      u.db.prepare("SELECT status FROM discord_effects").get()!.status,
      "uncertain",
    );
  } finally {
    u.close();
  }
});
test("rates and receipt admission are durable and reject simultaneous duplicate execution", async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 20; i++) f.routing.rate(f.scope, "events");
    f.restart();
    assert.throws(() => f.routing.rate(f.scope, "events"), /rate limit/);
    f.advance(60000);
    f.routing.rate(f.scope, "events");
    const b = await f.command(),
      event = f.commandEvent(b);
    let executions = 0,
      release: (value: unknown) => void = () => {};
    const result = new Promise((resolve) => {
        release = resolve;
      }),
      transport = { defer: async () => {}, reply: async () => {} };
    const first = f.actions.dispatch(
      f.scope,
      event,
      async () => {
        executions++;
        return result;
      },
      transport,
      { receivedAt: f.now() },
    );
    await new Promise((r) => setTimeout(r, 0));
    await assert.rejects(
      f.actions.dispatch(
        f.scope,
        event,
        async () => {
          executions++;
          return { actions: [] };
        },
        transport,
        { receivedAt: f.now() },
      ),
      /in progress/,
    );
    release({ actions: [] });
    await first;
    assert.equal(executions, 1);
  } finally {
    f.close();
  }
});
