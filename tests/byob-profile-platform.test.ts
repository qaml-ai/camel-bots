import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/store.ts";
import { ByobIdentityStore } from "../server/byob-store.ts";
import { createDiscordPlatform } from "../server/discord-platform.ts";
import { createDiscordRemotePlatform } from "../server/discord-remote-platform.ts";
import type { DiscordPlatformRpcRequest } from "../server/discord-platform-rpc.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "profile-metadata-platform-"));
  const store = new Store(join(root, "control.sqlite"));
  const own = store.create("alice", "Owned fixture");
  const foreign = store.create("bob", "Foreign fixture");
  return {
    store,
    own,
    foreign,
    scope: { ownerId: "alice", projectId: own.id },
    close() {
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
const profile = {
  identityId: randomUUID(),
  kind: "byob",
  applicationId: "1550000000000000002",
  botUserId: "1550000000000000003",
  status: "ready",
  credentialGeneration: 3,
  displayName: "Private fixture bot",
  applicationName: "Fixture application",
  avatarUrl: null,
};

test("local profile reader is absent without a complete BYOB configuration", () => {
  const f = fixture();
  try {
    assert.equal(createDiscordPlatform(f.store).listDiscordProfiles, undefined);
    assert.equal(
      createDiscordPlatform(f.store, { reservedApplicationIds: [] })
        .listDiscordProfiles,
      undefined,
    );
  } finally {
    f.close();
  }
});

test("local profile reader checks owner/project and exposes current public BYOB metadata only", async () => {
  const f = fixture();
  let effects = 0;
  const forbidden = async () => {
    effects++;
    throw Error("Metadata must not perform external or credential operations");
  };
  const platform = createDiscordPlatform(f.store, {
    reservedApplicationIds: [],
    secretBackend: { put: forbidden, read: forbidden, remove: forbidden },
    provider: {
      verify: forbidden,
      installation: forbidden,
      profile: forbidden,
    },
    runtime: {
      fence() {
        effects++;
      },
      stop: forbidden,
      start: forbidden,
      ready() {
        effects++;
        return false;
      },
    },
    authorizeInstallation: forbidden,
    bindings: {
      bindings: forbidden,
      bindingUsable: forbidden,
      commandRecord: forbidden,
      issueBindingProof: forbidden,
      bind: forbidden,
      revokeBinding: forbidden,
      fenceProject: forbidden,
    },
  });
  try {
    const ledger = new ByobIdentityStore(f.store.db);
    const { displayName, applicationName, avatarUrl } = profile;
    const brand = { displayName, applicationName, avatarUrl };
    const owned = ledger.reserve(
      "alice",
      profile.applicationId,
      profile.botUserId,
      brand,
    );
    ledger.reserve("bob", "1550000000000000004", "1550000000000000005", brand);
    const reader = platform.listDiscordProfiles!;
    const result = await reader(f.scope);
    assert.equal(result.length, 1);
    assert.equal(result[0].identityId, owned.identityId);
    assert.equal(result[0].status, "pending");
    assert.equal("ownerId" in result[0], false);
    assert.equal("secretRef" in result[0], false);
    assert.equal(
      result[0].editInDiscordUrl,
      `https://discord.com/developers/applications/${profile.applicationId}/bot`,
    );
    ledger.fence("alice", owned.identityId, "revoked");
    const [revoked] = await reader(f.scope);
    assert.equal(revoked.status, "revoked");
    assert.equal(revoked.credentialGeneration, 2);
    await assert.rejects(reader({ ...f.scope, projectId: f.foreign.id }));
    await assert.rejects(reader({ ...f.scope, ownerId: "bob" }));
    f.store.archive(f.own.id, "alice");
    await assert.rejects(reader(f.scope));
    assert.equal(effects, 0);
  } finally {
    f.close();
  }
});

async function remote(
  f: ReturnType<typeof fixture>,
  byob: boolean,
  response: () => Promise<unknown>,
) {
  const calls: DiscordPlatformRpcRequest[] = [];
  const platform = await createDiscordRemotePlatform(f.store, {
    guildAuthorization: false,
    endpoint: {
      async call(request) {
        calls.push(request);
        if (request.method === "features")
          return {
            byob,
            bindings: false,
            managedIdentity: false,
            commands: false,
          };
        assert.equal(request.method, "identity.list");
        assert.deepEqual(request.scope, f.scope);
        return response();
      },
    },
  });
  return { platform, calls };
}

test("remote reader is optional and uses only the private owner-scoped list RPC", async () => {
  const f = fixture();
  try {
    const disabled = await remote(f, false, async () => {
      throw Error("Disabled reader invoked");
    });
    assert.equal(disabled.platform.listDiscordProfiles, undefined);
    const { platform, calls } = await remote(f, true, async () => ({
      identities: [profile],
    }));
    const reader = platform.listDiscordProfiles!;
    const [result] = await reader(f.scope);
    assert.equal(result.identityId, profile.identityId);
    assert.equal(
      result.editInDiscordUrl,
      `https://discord.com/developers/applications/${profile.applicationId}/bot`,
    );
    await assert.rejects(reader({ ...f.scope, projectId: f.foreign.id }));
    await assert.rejects(reader({ ...f.scope, ownerId: "bob" }));
    assert.deepEqual(
      calls.map((call) => call.method),
      ["features", "identity.list"],
    );
  } finally {
    f.close();
  }
});

test("remote metadata cannot disclose a project deleted while its read was pending", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const { platform } = await remote(f, true, async () => {
      await gate;
      return { identities: [profile] };
    });
    const pending = platform.listDiscordProfiles!(f.scope);
    f.store.archive(f.own.id, "alice");
    release();
    await assert.rejects(pending);
  } finally {
    f.close();
  }
});

test("remote profile reader rejects private, managed and deceptive CDN data", async () => {
  const f = fixture();
  try {
    for (const extra of [
      { ownerId: "alice" },
      { secretRef: "fixture-private-reference" },
      { token: "fixture-private-token" },
      { kind: "managed" },
      { avatarUrl: "http://127.0.0.1/private" },
      {
        avatarUrl:
          "https://cdn.discordapp.com/avatars/1550000000000000003/arbitrary.png?size=128",
      },
    ]) {
      const { platform } = await remote(f, true, async () => ({
        identities: [{ ...profile, ...extra }],
      }));
      await assert.rejects(platform.listDiscordProfiles!(f.scope));
    }
  } finally {
    f.close();
  }
});
