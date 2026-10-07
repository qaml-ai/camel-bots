import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomBytes, randomUUID } from "node:crypto";
import { discordOwner } from "../server/auth-discord.ts";
import { ByobIdentityStore } from "../server/byob-store.ts";
import {
  ByobCredentialVault,
  EncryptedSqliteSecretBackend,
  type SecretBackend,
} from "../server/byob-vault.ts";
import {
  ByobIdentityService,
  type IdentityRuntime,
} from "../server/byob-service.ts";
import type { ByobProvider } from "../server/byob-provider.ts";
import {
  BotIdentitySchema,
  publicBotIdentity,
  type IdentityScope,
} from "../server/bot-identity.ts";
const alice = discordOwner("1550000000000000001"),
  bob = discordOwner("1550000000000000002"),
  applicationId = "1550000000000000003",
  botUserId = "1550000000000000004",
  token = "synthetic-bot-token-private-alpha",
  replacement = "synthetic-bot-token-private-beta";
function gate() {
  let release!: () => void;
  let entered!: () => void;
  return {
    hold: new Promise<void>((r) => (release = r)),
    entered: new Promise<void>((r) => (entered = r)),
    release: () => release(),
    enter: () => entered(),
  };
}
function fixture() {
  const db = new DatabaseSync(":memory:"),
    store = new ByobIdentityStore(db),
    encrypted = new EncryptedSqliteSecretBackend(db, randomBytes(32));
  let cleanupFails = false,
    readGate: ReturnType<typeof gate> | undefined,
    verifyGate: ReturnType<typeof gate> | undefined,
    stageGate: ReturnType<typeof gate> | undefined,
    stopFails = false,
    revoked = false,
    deleted = false,
    selectionAllowed = true,
    reserved = false;
  const backend: SecretBackend = {
    async put(ref, scope, value) {
      if (stageGate) {
        stageGate.enter();
        await stageGate.hold;
      }
      await encrypted.put(ref, scope, value);
    },
    async read(ref, scope) {
      const value = await encrypted.read(ref, scope);
      if (readGate) {
        readGate.enter();
        await readGate.hold;
      }
      return value;
    },
    async remove(ref, scope) {
      if (cleanupFails) throw Error("private diagnostic " + token);
      return encrypted.remove(ref, scope);
    },
  };
  const vault = new ByobCredentialVault(db, backend),
    clients = new Map<string, number>(),
    acquisitions = new Map<
      number,
      <T>(fn: (token: string) => Promise<T>) => Promise<T>
    >();
  const runtime: IdentityRuntime = {
    fence(id, generation) {
      if ((clients.get(id) || 0) < generation) clients.delete(id);
    },
    async stop(id, generation) {
      if (stopFails) throw Error(token);
      if ((clients.get(id) || 0) < generation) clients.delete(id);
    },
    async start(identity, credential) {
      assert(!("secretRef" in identity));
      assert(!("ownerId" in identity));
      assert(identity.botUserId);
      assert(identity.applicationId);
      acquisitions.set(identity.credentialGeneration, credential);
      await credential(async () => {});
      clients.set(identity.identityId, identity.credentialGeneration);
    },
    ready: (id, generation) => clients.get(id) === generation,
  };
  const provider: ByobProvider = {
    async verify(value, app, owner) {
      if (verifyGate) {
        verifyGate.enter();
        await verifyGate.hold;
      }
      if (
        ![token, replacement].includes(value) ||
        app !== applicationId ||
        owner !== alice
      )
        throw Error("Provider private error " + value);
      return {
        applicationId,
        botUserId,
        brand: {
          displayName: "My own Discord name",
          applicationName: "My app",
          avatarUrl: null,
        },
        installable: true,
      };
    },
    async installation() {
      return { status: revoked ? "revoked" : "ready" };
    },
  };
  const context = { ownerId: alice, projectId: randomUUID() },
    service = new ByobIdentityService(store, vault, provider, runtime, {
      assertProject(owner, project) {
        if (deleted || owner !== alice || project !== context.projectId)
          throw Error("Project unavailable");
      },
      async authorizeInstallation() {
        if (!selectionAllowed) throw Error("Server authority denied");
      },
      applicationAvailable: () => !reserved,
    });
  return {
    db,
    store,
    vault,
    service,
    context,
    acquisitions,
    encrypted,
    runtime,
    setCleanupFails: (v: boolean) => (cleanupFails = v),
    setReadGate: (v: typeof readGate) => (readGate = v),
    setStageGate: (v: typeof stageGate) => (stageGate = v),
    setVerifyGate: (v: typeof verifyGate) => (verifyGate = v),
    setStopFails: (v: boolean) => (stopFails = v),
    setDeleted: () => (deleted = true),
    setRevoked: () => (revoked = true),
    setSelectionAllowed: (v: boolean) => (selectionAllowed = v),
    setReserved: () => (reserved = true),
    connect: () =>
      service.connect(context, { applicationId, token, consent: true }),
    close() {
      encrypted.close();
      db.close();
    },
  };
}
test("BYOB verifies identity, keeps ciphertext/ref out of DTO and scopes credentials to account/application/generation", async () => {
  const f = fixture();
  try {
    const publicIdentity = await f.connect();
    assert.equal(publicIdentity.displayName, "My own Discord name");
    assert.equal(publicIdentity.status, "ready");
    assert(!("secretRef" in publicIdentity));
    assert(!("ownerId" in publicIdentity));
    const identity = f.service.getAuthorizedIdentity(
      f.context,
      publicIdentity.identityId,
    );
    assert(identity.secretRef);
    assert.equal(
      await f.service.withCredential(
        f.context,
        identity.identityId,
        async (value) => value === token,
      ),
      true,
    );
    await assert.rejects(
      f.vault.withToken(
        identity.secretRef,
        { ...identity, ownerId: bob },
        () => true,
        async () => {},
      ),
      /denied/,
    );
    await assert.rejects(
      f.vault.withToken(
        identity.secretRef,
        { ...identity, ownerId: null },
        () => true,
        async () => {},
      ),
      /denied/,
    );
    await assert.rejects(
      f.vault.withToken(
        identity.secretRef,
        { ...identity, applicationId: "1550000000000000005" },
        () => true,
        async () => {},
      ),
      /denied/,
    );
    const durable =
      JSON.stringify(f.db.prepare("SELECT * FROM byob_identities").all()) +
      JSON.stringify(f.db.prepare("SELECT * FROM byob_secrets").all()) +
      JSON.stringify(
        f.db.prepare("SELECT hex(blob) FROM byob_secret_blobs").all(),
      );
    assert(!durable.includes(token));
    assert.throws(
      () =>
        f.service.getAuthorizedIdentity(
          { ...f.context, ownerId: bob },
          identity.identityId,
        ),
      /unavailable/,
    );
    await assert.rejects(
      f.service.rotate({ ...f.context, ownerId: bob }, identity.identityId, {
        token: replacement,
        consent: true,
      }),
    );
    await assert.rejects(
      f.service.connect(f.context, { applicationId, token, consent: false }),
      /consent/,
    );
    await assert.rejects(f.connect(), /already connected/);
  } finally {
    f.close();
  }
});
test("rotation fences old token reads and stale transport callbacks before verification completes", async () => {
  const f = fixture();
  try {
    const identity = await f.connect(),
      oldAcquire = f.acquisitions.get(1)!;
    const read = gate();
    f.setReadGate(read);
    let consumed = false;
    const pendingRead = f.service.withCredential(
      f.context,
      identity.identityId,
      async () => {
        consumed = true;
      },
    );
    await read.entered;
    const verify = gate();
    f.setVerifyGate(verify);
    const rotation = f.service.rotate(f.context, identity.identityId, {
      token: replacement,
      consent: true,
    });
    await verify.entered;
    assert.throws(() =>
      f.service.getAuthorizedIdentity(f.context, identity.identityId),
    );
    assert.equal(f.service.isCurrent(f.context, identity), false);
    read.release();
    await assert.rejects(pendingRead, /denied/);
    assert.equal(consumed, false);
    f.setReadGate(undefined);
    verify.release();
    const rotated = await rotation;
    assert.equal(rotated.credentialGeneration, 2);
    await assert.rejects(
      oldAcquire(async () => {
        throw Error("Old transport must not receive the replacement");
      }),
      /denied/,
    );
    assert.equal(
      await f.service.withCredential(
        f.context,
        identity.identityId,
        async (value) => value === replacement,
      ),
      true,
    );
    assert.equal(
      (
        f.db.prepare("SELECT count(*) n FROM byob_secret_blobs").get() as {
          n: number;
        }
      ).n,
      1,
    );
  } finally {
    f.close();
  }
});
test("disconnect wins a rotation race; a revoked/deleted identity cannot resurrect", async () => {
  const f = fixture();
  try {
    const identity = await f.connect(),
      verify = gate();
    f.setVerifyGate(verify);
    const rotating = f.service.rotate(f.context, identity.identityId, {
      token: replacement,
      consent: true,
    });
    await verify.entered;
    const deletion = await f.service.disconnect(
      f.context,
      identity.identityId,
      true,
    );
    assert.equal(deletion.deleted, true);
    verify.release();
    await assert.rejects(rotating, /fenced/);
    assert.deepEqual(f.service.list(f.context), []);
    assert.equal(
      (
        f.db.prepare("SELECT count(*) n FROM byob_secret_blobs").get() as {
          n: number;
        }
      ).n,
      0,
    );
    await f.service.disconnect(f.context, identity.identityId, true);
    assert.throws(() =>
      f.service.getAuthorizedIdentity(f.context, identity.identityId),
    );
  } finally {
    f.close();
  }
});
test("project deletion during vault staging cleans the secret and never activates a route", async () => {
  const f = fixture();
  try {
    const stage = gate();
    f.setStageGate(stage);
    const connecting = f.connect();
    await stage.entered;
    f.setDeleted();
    stage.release();
    await assert.rejects(connecting, /failed/);
    assert.equal(
      (
        f.db.prepare("SELECT count(*) n FROM byob_secret_blobs").get() as {
          n: number;
        }
      ).n,
      0,
    );
    const rows = f.store.list(alice);
    assert.equal(rows[0].status, "revoked");
  } finally {
    f.close();
  }
});
test("failed cleanup/shutdown remains durably fenced and retryable without provider diagnostics", async () => {
  const f = fixture();
  try {
    const identity = await f.connect();
    f.setCleanupFails(true);
    f.setStopFails(true);
    const result = await f.service.disconnect(f.context, identity.identityId);
    assert.equal(result.cleanupPending, 1);
    assert.equal(result.transportStopPending, true);
    assert(!JSON.stringify(result).includes(token));
    assert.throws(() =>
      f.service.getAuthorizedIdentity(f.context, identity.identityId),
    );
    const restarted = new ByobIdentityStore(f.db);
    assert.equal(restarted.get(alice, identity.identityId).status, "revoked");
    f.setCleanupFails(false);
    f.setStopFails(false);
    assert.equal((await f.service.reconcile()).cleanupPending, 0);
    assert.equal(
      (
        f.db.prepare("SELECT count(*) n FROM byob_secret_blobs").get() as {
          n: number;
        }
      ).n,
      0,
    );
  } finally {
    f.close();
  }
});
test("startup reconciliation cleans stale active refs and unknown-outcome staged writes", async () => {
  const f = fixture();
  try {
    const identity = await f.connect();
    f.store.fence(alice, identity.identityId, "revoked");
    await f.service.reconcile();
    const scope: IdentityScope = {
      ownerId: alice,
      identityId: randomUUID(),
      applicationId,
      credentialGeneration: 1,
    };
    const ref = await f.vault.stage(scope, token);
    const restartedVault = new ByobCredentialVault(f.db, f.encrypted);
    await restartedVault.reconcile(() => false);
    await assert.rejects(f.encrypted.put(ref, scope, token), /fenced/);
    assert.equal(
      (
        f.db.prepare("SELECT count(*) n FROM byob_secret_blobs").get() as {
          n: number;
        }
      ).n,
      0,
    );
  } finally {
    f.close();
  }
});
test("readiness requires trusted server selection proof and revocation fences a lost credential", async () => {
  const f = fixture();
  try {
    const identity = await f.connect();
    f.setSelectionAllowed(false);
    await assert.rejects(
      f.service.readiness(
        f.context,
        identity.identityId,
        "1550000000000000006",
        "1550000000000000007",
      ),
      /authority/,
    );
    f.setSelectionAllowed(true);
    f.setRevoked();
    const result = await f.service.readiness(
      f.context,
      identity.identityId,
      "1550000000000000006",
      "1550000000000000007",
    );
    assert.equal(result.status, "revoked");
    assert.equal(result.gatewayReady, false);
    assert.throws(() =>
      f.service.getAuthorizedIdentity(f.context, identity.identityId),
    );
  } finally {
    f.close();
  }
});
test("managed reserved applications cannot be connected as customer BYOB", async () => {
  const f = fixture();
  try {
    f.setReserved();
    await assert.rejects(f.connect(), /unavailable/);
    assert.deepEqual(f.store.list(alice), []);
  } finally {
    f.close();
  }
});
test("stale Gateway revocation reports cannot disable a replacement credential", async () => {
  const f = fixture();
  try {
    const before = await f.connect(),
      after = await f.service.rotate(f.context, before.identityId, {
        token: replacement,
        consent: true,
      });
    assert.equal(
      (await f.service.reportCredentialRevocation(alice, before)).revoked,
      false,
    );
    assert.equal(
      await f.service.withCredential(
        f.context,
        after.identityId,
        async (value) => value === replacement,
      ),
      true,
    );
    assert.equal(
      (await f.service.reportCredentialRevocation(alice, after)).revoked,
      true,
    );
    assert.throws(() =>
      f.service.getAuthorizedIdentity(f.context, after.identityId),
    );
  } finally {
    f.close();
  }
});
test("multiple customer identities share a vault without cross-account credentials or lifecycle effects", async () => {
  const f = fixture();
  try {
    const aliceIdentity = await f.connect(),
      bobContext = { ownerId: bob, projectId: randomUUID() },
      bobApp = "1550000000000000008",
      bobBot = "1550000000000000009";
    const bobService = new ByobIdentityService(
      f.store,
      f.vault,
      {
        async verify(value, app, owner) {
          assert.equal(value, replacement);
          assert.equal(owner, bob);
          assert([bobApp, applicationId].includes(app));
          return {
            applicationId: app,
            botUserId: app === bobApp ? bobBot : botUserId,
            brand: {
              displayName: "Bob's own bot",
              applicationName: "Bob's app",
              avatarUrl: null,
            },
            installable: true,
          };
        },
        async installation() {
          return { status: "ready" };
        },
      },
      f.runtime,
      {
        assertProject(owner, project) {
          if (owner !== bob || project !== bobContext.projectId)
            throw Error("Project unavailable");
        },
        async authorizeInstallation() {},
        applicationAvailable: () => true,
      },
    );
    await assert.rejects(
      bobService.connect(bobContext, {
        applicationId,
        token: replacement,
        consent: true,
      }),
      /already connected/,
    );
    const bobIdentity = await bobService.connect(bobContext, {
      applicationId: bobApp,
      token: replacement,
      consent: true,
    });
    assert.equal(
      await bobService.withCredential(
        bobContext,
        bobIdentity.identityId,
        async (value) => value === replacement,
      ),
      true,
    );
    await assert.rejects(
      f.service.withCredential(
        f.context,
        bobIdentity.identityId,
        async () => {},
      ),
      /unavailable/,
    );
    await assert.rejects(
      bobService.withCredential(
        bobContext,
        aliceIdentity.identityId,
        async () => {},
      ),
      /unavailable/,
    );
    await bobService.disconnect(bobContext, bobIdentity.identityId, true);
    assert.equal(
      await f.service.withCredential(
        f.context,
        aliceIdentity.identityId,
        async (value) => value === token,
      ),
      true,
    );
    assert.equal(f.store.list(alice).length, 1);
    assert.equal(f.store.list(bob).length, 0);
  } finally {
    f.close();
  }
});

test("managed identities may omit account ownership while private identities require it", () => {
  const identity = {
    identityId: randomUUID(),
    ownerId: null,
    kind: "managed",
    applicationId,
    botUserId,
    status: "ready",
    credentialGeneration: 1,
  };
  const managed = BotIdentitySchema.parse(identity);
  assert.equal(managed.ownerId, null);
  assert.equal(
    BotIdentitySchema.safeParse({ ...identity, kind: "byob" }).success,
    false,
  );
  const view = publicBotIdentity(managed, {
    displayName: "Managed",
    applicationName: "Managed",
    avatarUrl: null,
  });
  assert.equal("ownerId" in view, false);
  assert.equal("secretRef" in view, false);
});
