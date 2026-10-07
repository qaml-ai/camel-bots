import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  Client,
  ClientUser,
  Events,
  ChannelType,
  PermissionsBitField,
} from "discord.js";
import {
  discordEnrollmentProvider,
  channelSelection,
} from "../server/discord-enrollment.ts";
import { discordOwner } from "../server/auth-discord.ts";
import { newChallenge } from "../server/auth-oidc.ts";
import { Broker, type EnrollmentProof } from "../runner/broker.ts";
import { connectGateway } from "../runner/gateway.ts";
import { listenControl } from "../runner/control.ts";
import { HostingProvider } from "../server/hosting.ts";
import { execute, testFiles } from "../server/sandbox.ts";
import { starter, digest, type Version } from "../server/domain.ts";
import { Store } from "../server/store.ts";
import { LocalSourceRuntime } from "../server/source-local.ts";
import { LocalObjectStore } from "../server/file-pipeline/store.mjs";
import { createApp } from "../server/app.ts";
import { createBackup, restoreBackup } from "../scripts/preview-backup.ts";
import { approval } from "./helpers/launch.ts";
const origin = "https://bots.camelai.com",
  application = "1556800379226951682",
  user = "1550000000000000001",
  owner = discordOwner(user),
  guild = "1550000000000000100",
  channel = "1550000000000000200";
const selection = { guildId: guild, channelId: channel };
function proof(overrides: Partial<EnrollmentProof> = {}): EnrollmentProof {
  return {
    id: randomUUID(),
    owner,
    ...selection,
    expiresAt: new Date(Date.now() + 55000).toISOString(),
    ...overrides,
  };
}
function slots(root: string) {
  for (let slot = 0; slot < 10; slot++)
    mkdirSync(join(root, "slots", `slot-${slot}`), {
      recursive: true,
      mode: 0o700,
    });
}
function providerFixture() {
  let identity = user,
    permissions = "32",
    scope = "identify guilds",
    fault = "",
    guildOwner = false,
    calls = 0;
  const provider = discordEnrollmentProvider(
    { origin, clientId: application, clientSecret: "synthetic-oauth-secret" },
    async (input, options) => {
      calls++;
      assert.equal(options?.redirect, "error");
      assert(options?.signal);
      if (fault) throw Error("synthetic-secret-never-disclose");
      const endpoint = String(input);
      if (endpoint === "https://discord.com/api/oauth2/token") {
        assert.equal(
          new URLSearchParams(String(options?.body)).get("redirect_uri"),
          origin + "/api/auth/callback",
        );
        return Response.json({
          access_token: "synthetic-access",
          token_type: "Bearer",
          scope,
          expires_in: 3600,
        });
      }
      assert.equal(
        (options?.headers as Record<string, string>).Authorization,
        "Bearer synthetic-access",
      );
      if (endpoint === "https://discord.com/api/v10/users/@me")
        return Response.json({ id: identity });
      assert.equal(
        endpoint,
        "https://discord.com/api/v10/users/@me/guilds?limit=200",
      );
      return Response.json([{ id: guild, owner: guildOwner, permissions }]);
    },
  );
  return {
    provider,
    set: (v: {
      identity?: string;
      permissions?: string;
      scope?: string;
      fault?: string;
      guildOwner?: boolean;
    }) => {
      identity = v.identity ?? identity;
      permissions = v.permissions ?? permissions;
      scope = v.scope ?? scope;
      fault = v.fault ?? fault;
      guildOwner = v.guildOwner ?? guildOwner;
    },
    calls: () => calls,
  };
}
test("enrollment OAuth uses the registered callback and independently proves Current User and Manage Server; callback hints grant nothing", async () => {
  const f = providerFixture(),
    challenge = newChallenge(),
    url = new URL(await f.provider.begin(challenge, selection));
  assert.equal(url.searchParams.get("scope"), "identify guilds bot");
  assert.equal(url.searchParams.get("permissions"), "3072");
  assert.equal(url.searchParams.get("guild_id"), guild);
  assert.equal(url.searchParams.get("disable_guild_select"), "true");
  const callback = new URL(
    origin +
      "/api/auth/callback?code=synthetic&state=" +
      challenge.state +
      "&guild_id=1550000000000000999&permissions=8",
  );
  f.set({ scope: " identify  guilds bot applications.commands email " });
  await f.provider.finish(callback, challenge, selection, owner);
  f.set({ permissions: "0" });
  await assert.rejects(
    f.provider.finish(callback, challenge, selection, owner),
    /could not be verified/,
  );
  f.set({ guildOwner: true });
  await f.provider.finish(callback, challenge, selection, owner);
  f.set({ guildOwner: false, permissions: "8" });
  await f.provider.finish(callback, challenge, selection, owner);
  f.set({ identity: "1550000000000000002" });
  await assert.rejects(
    f.provider.finish(callback, challenge, selection, owner),
    /could not be verified/,
  );
  f.set({ identity: user, scope: "identify bot" });
  await assert.rejects(
    f.provider.finish(callback, challenge, selection, owner),
    /could not be verified/,
  );
  const calls = f.calls();
  await assert.rejects(
    f.provider.finish(
      new URL(callback + "&state=forged"),
      challenge,
      selection,
      owner,
    ),
  );
  assert.equal(f.calls(), calls);
  f.set({ scope: "identify guilds", fault: "yes" });
  await assert.rejects(
    f.provider.finish(callback, challenge, selection, owner),
    (e) => !(e as Error).message.includes("synthetic-secret"),
  );
  assert.deepEqual(
    channelSelection("https://discord.com/channels/" + guild + "/" + channel),
    selection,
  );
  for (const bad of [
    "https://evil.invalid/channels/" + guild + "/" + channel,
    "https://discord.com/channels/@me/" + channel,
    "https://discord.com/channels/" + guild + "/" + channel + "?owner=forged",
  ])
    assert.throws(() => channelSelection(bad));
});
test("bounded public enrollment denies forged proofs/routes, keeps native SQLite through stop/restart, and restores fenced slot identities", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "enrollment-native-"))),
    a = approval(),
    runner = join(root, "runner"),
    bot = randomUUID(),
    image = a.sandboxImage;
  slots(runner);
  let broker = new Broker(runner, { kind: "test-only", image, execute }, [], {
    serviceMode: "ongoing" as const,
    publicRehearsalUntil: a.host.expiresAt,
    publicHosting: { slots: 10, expiresAt: a.host.expiresAt },
  });
  let verifyCalls = 0;
  broker.setEnrollmentVerifier(async (g, c) => {
    verifyCalls++;
    assert.equal(g, guild);
    assert.equal(c, channel);
  });
  try {
    assert.throws(() => broker.enroll("forged", bot, proof()), /capability/);
    assert.throws(
      () =>
        broker.enroll(
          owner,
          bot,
          proof({ expiresAt: new Date(0).toISOString() }),
        ),
      /capability/,
    );
    const p = proof();
    await broker.enroll(owner, bot, p);
    await assert.rejects(broker.enroll(owner, bot, p), /consumed/);
    await assert.rejects(
      broker.enroll(owner, randomUUID(), proof()),
      /already assigned/,
    );
    broker.setEnrollmentVerifier(async () => {});
    await assert.rejects(
      broker.enroll(owner, bot, proof({ channelId: "1550000000000000201" })),
      /keeps its server/,
    );
    const files = starter("Enrolled", "Native mention #{count}"),
      tests = await testFiles(files);
    const version: Version = {
      id: randomUUID(),
      hash: digest(files),
      files,
      tests,
      artifact: tests.artifact!,
      runnerImage: image,
      createdAt: new Date().toISOString(),
    };
    await broker.deploy(owner, bot, version);
    const event = {
      version: 1 as const,
      kind: "discord.message" as const,
      guildId: guild,
      channelId: channel,
      id: "first",
      author: "Synthetic",
      text: "hi",
      mentioned: true,
    };
    assert.match(
      (await broker.dispatch(owner, bot, guild, event)).actions[0].text,
      /#1/,
    );
    await broker.stop(owner, bot);
    assert.equal(broker.enrollment(owner, bot)?.channelIds[0], channel);
    await broker.close();
    broker = new Broker(runner, { kind: "test-only", image, execute }, [], {
      serviceMode: "ongoing" as const,
      publicRehearsalUntil: a.host.expiresAt,
      publicHosting: { slots: 10, expiresAt: a.host.expiresAt },
    });
    broker.setEnrollmentVerifier(async () => {});
    await broker.enroll(owner, bot, proof());
    await broker.deploy(owner, bot, version);
    assert.match(
      (await broker.dispatch(owner, bot, guild, { ...event, id: "second" }))
        .actions[0].text,
      /#2/,
    );
    const record = JSON.parse(
      (
        broker.db.prepare("SELECT json FROM enrollments").get() as {
          json: string;
        }
      ).json,
    );
    assert.equal(record.slot, 0);
    assert.equal(record.state, "ready");
    assert(existsSync(join(runner, "slots/slot-0/tenant")));
    await broker.close();
    const web = join(root, "web"),
      maintenance = join(root, "maintenance"),
      store = new Store(join(web, "control.sqlite"));
    store.close();
    mkdirSync(maintenance);
    mkdirSync(join(maintenance, ".maintenance"));
    createBackup(
      a.host,
      { web, runner, maintenance, enrollmentSlots: 10 },
      join(root, "archive"),
      () => {},
    );
    assert.throws(
      () => restoreBackup(a.host, join(root, "archive"), join(root, "denied")),
      /identity/,
    );
    restoreBackup(a.host, join(root, "archive"), join(root, "restore"), {
      enrollmentSlots: 10,
    });
    assert(existsSync(join(root, "restore/runner/.restore-pending")));
    assert.equal(
      readFileSync(
        join(root, "archive/runner/slots/slot-0/.tenant-scope"),
        "utf8",
      ),
      readFileSync(
        join(root, "restore/runner/slots/slot-0/.tenant-scope"),
        "utf8",
      ),
    );
    assert.throws(
      () =>
        new Broker(
          join(root, "restore/runner"),
          { kind: "test-only", image, execute },
          [],
        ),
      /fenced/,
    );
    writeFileSync(join(runner, "slots/slot-9/unassigned"), "retain");
    assert.throws(
      () =>
        createBackup(
          a.host,
          { web, runner, maintenance, enrollmentSlots: 10 },
          join(root, "bad-archive"),
          () => {},
        ),
      /Unassigned/,
    );
    assert(verifyCalls >= 3);
  } finally {
    if (existsSync(join(runner, ".owner"))) await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("public enrollment capacity is persistent and channel ownership is exclusive across users; Gateway failure reserves no slot", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "enrollment-cap-"))),
    a = approval();
  slots(root);
  let broker = new Broker(
    root,
    { kind: "test-only", image: a.sandboxImage, execute },
    [],
    {
      serviceMode: "ongoing" as const,
      publicRehearsalUntil: a.host.expiresAt,
      publicHosting: { slots: 10, expiresAt: a.host.expiresAt },
    },
  );
  try {
    broker.setEnrollmentVerifier(async () => {
      throw Error("no permissions");
    });
    await assert.rejects(broker.enroll(owner, randomUUID(), proof()));
    assert.equal(broker.allowances.length, 0);
    broker.setEnrollmentVerifier(async () => {});
    for (let n = 0; n < 10; n++)
      await broker.enroll(
        discordOwner(String(BigInt(user) + BigInt(n))),
        randomUUID(),
        proof({
          owner: discordOwner(String(BigInt(user) + BigInt(n))),
          channelId: String(BigInt(channel) + BigInt(n)),
        }),
      );
    await assert.rejects(
      broker.enroll(
        owner,
        randomUUID(),
        proof({ channelId: "1550000000000000999" }),
      ),
      /capacity/,
    );
    assert.equal(broker.allowances.length, 10);
    await broker.close();
    assert.throws(
      () =>
        new Broker(
          root,
          { kind: "test-only", image: a.sandboxImage, execute },
          [],
        ),
      /approved hosting/,
    );
    assert(!existsSync(join(root, ".owner")));
    broker = new Broker(
      root,
      { kind: "test-only", image: a.sandboxImage, execute },
      [],
      {
        serviceMode: "ongoing" as const,
        publicRehearsalUntil: a.host.expiresAt,
        publicHosting: { slots: 10, expiresAt: a.host.expiresAt },
      },
    );
    broker.setEnrollmentVerifier(async () => {});
    assert.equal(broker.allowances.length, 10);
    await assert.rejects(
      broker.enroll(
        owner,
        randomUUID(),
        proof({ channelId: "1550000000000000999" }),
      ),
      /capacity/,
    );
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("an interrupted reserved enrollment retains its slot and exclusive route, and a fresh verified proof completes it without reusing data", async () => {
  const root = realpathSync(
      mkdtempSync(join(tmpdir(), "enrollment-reserved-")),
    ),
    a = approval(),
    bot = randomUUID(),
    options = {
      serviceMode: "ongoing" as const,
      publicRehearsalUntil: a.host.expiresAt,
      publicHosting: { slots: 10, expiresAt: a.host.expiresAt },
    };
  slots(root);
  let broker = new Broker(
    root,
    { kind: "test-only", image: a.sandboxImage, execute },
    [],
    options,
  );
  broker.setEnrollmentVerifier(async () => {});
  try {
    await broker.enroll(owner, bot, proof());
    const row = broker.db
        .prepare("SELECT scope,json FROM enrollments")
        .get() as { scope: string; json: string },
      record = JSON.parse(row.json);
    record.state = "reserved";
    broker.db
      .prepare("UPDATE enrollments SET json=? WHERE scope=?")
      .run(JSON.stringify(record), row.scope);
    writeFileSync(join(root, "slots/slot-0/tenant/kept"), "retained");
    await broker.close();
    broker = new Broker(
      root,
      { kind: "test-only", image: a.sandboxImage, execute },
      [],
      options,
    );
    broker.setEnrollmentVerifier(async () => {});
    assert.equal(broker.enrollment(owner, bot), null);
    await assert.rejects(
      broker.enroll(
        discordOwner("1550000000000000002"),
        randomUUID(),
        proof({ owner: discordOwner("1550000000000000002") }),
      ),
      /reserved/,
    );
    await broker.enroll(owner, bot, proof());
    assert.equal(
      readFileSync(join(root, "slots/slot-0/tenant/kept"), "utf8"),
      "retained",
    );
    assert.equal(broker.allowances.length, 1);
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("Gateway independently checks application, guild, channel type and effective permissions before enrollment without posting", async () => {
  let verify: ((g: string, c: string) => Promise<void>) | undefined,
    type = ChannelType.GuildText,
    guildId = guild,
    permissions = 3072n,
    fetches = 0,
    client: Client;
  const disconnect = await connectGateway(
    {
      allowances: [],
      setGatewayConnected: () => {},
      setEnrollmentVerifier: (fn) => {
        verify = fn;
      },
      dispatch: async () => {},
      drain: async () => {},
    },
    "synthetic",
    (options) => {
      client = new Client(options);
      Object.defineProperty(client, "user", {
        value: Reflect.construct(ClientUser, [
          client,
          {
            id: application,
            username: "Synthetic",
            discriminator: "0",
            bot: true,
          },
        ]),
      });
      Object.defineProperty(client.channels, "fetch", {
        value: async (id: string, o: unknown) => {
          fetches++;
          assert.equal(id, channel);
          assert.deepEqual(o, { force: true });
          return {
            type,
            guildId,
            guild: { members: { fetchMe: async () => ({}) } },
            permissionsFor: () => new PermissionsBitField(permissions),
          };
        },
      });
      Object.defineProperty(client, "login", {
        value: async () => {
          client.emit(Events.ClientReady, client as Client<true>);
          return "synthetic";
        },
      });
      Object.defineProperty(client, "destroy", { value: async () => {} });
      return client;
    },
    application,
  );
  try {
    await verify!(guild, channel);
    permissions = 1024n;
    await assert.rejects(verify!(guild, channel), /permission/);
    permissions = 3072n;
    guildId = "1550000000000000999";
    await assert.rejects(verify!(guild, channel));
    guildId = guild;
    type = ChannelType.PublicThread;
    await assert.rejects(verify!(guild, channel));
    type = ChannelType.GuildText;
    client!.emit(Events.ShardDisconnect, {} as any, 0);
    const before = fetches;
    await assert.rejects(verify!(guild, channel), /unavailable/);
    assert.equal(fetches, before);
  } finally {
    await disconnect();
    assert.equal(verify, undefined);
  }
});
test("authenticated enrollment binds the session, owner, bot, CSRF and channel; one-use callback grants private control capability only", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "enrollment-http-"))),
    a = approval(),
    scratch = new Store(join(root, "scratch.sqlite")),
    local = new LocalSourceRuntime(scratch),
    runtime = {
      kind: "camelrun" as const,
      me: () => local.me(),
      createVolume: () => local.createVolume(),
      volume: (id: string) => local.volume(id),
    },
    f = providerFixture(),
    runner = join(root, "runner");
  slots(runner);
  const broker = new Broker(
    runner,
    { kind: "test-only", image: a.sandboxImage, execute },
    [],
    {
      serviceMode: "ongoing" as const,
      publicRehearsalUntil: a.host.expiresAt,
      publicHosting: { slots: 10, expiresAt: a.host.expiresAt },
    },
  );
  broker.setEnrollmentVerifier(async () => {});
  const socket = join(root, "control.sock"),
    control = await listenControl(broker, socket),
    prior = process.env.ALLOW_LOCAL_RUNNER;
  process.env.ALLOW_LOCAL_RUNNER = "true";
  const instance = await createApp({
    launchApproval: a,
    publicAccess: true,
    publicOrigin: origin,
    dataPath: join(root, "web/control.sqlite"),
    sourceRuntime: runtime,
    sourceObjects: new LocalObjectStore(join(root, "objects")),
    hosting: new HostingProvider("live", socket),
    enrollmentProvider: f.provider,
    identityProvider: {
      kind: "discord",
      begin: async () => "https://discord.com/oauth2/authorize",
      finish: async () => owner,
    },
  });
  const sid = randomBytes(32).toString("hex"),
    csrf = "synthetic-csrf",
    headers = { cookie: "__Host-session=" + sid, origin, "x-csrf-token": csrf };
  instance.store.admitAccount(owner);
  instance.store.db
    .prepare("INSERT INTO sessions VALUES(?,?,?,?)")
    .run(sid, owner, csrf, Date.now() + 600000);
  const bot = instance.store.create(owner, "Enrolled", a),
    path = "/api/bots/" + bot.id + "/connect-discord";
  const start = () =>
    instance.app.inject({
      method: "POST",
      url: path,
      headers,
      payload: {
        guildId: guild,
        channelId: channel,
      },
    });
  try {
    for (const bad of [
      { ...headers, origin: "https://evil.invalid" },
      { ...headers, "x-csrf-token": "wrong" },
    ])
      assert.equal(
        (
          await instance.app.inject({
            method: "POST",
            url: path,
            headers: bad,
            payload: { channelUrl: "x" },
          })
        ).statusCode,
        403,
      );
    assert.equal(
      (
        await instance.app.inject({
          method: "POST",
          url: path,
          headers,
          payload: {
            channelUrl: `https://discord.com/channels/${guild}/${channel}`,
            owner: "forged",
            proof: proof(),
          },
        })
      ).statusCode,
      400,
    );
    const other = instance.store.create(
      discordOwner("1550000000000000002"),
      "Other",
      a,
    );
    assert.notEqual(
      (
        await instance.app.inject({
          method: "POST",
          url: "/api/bots/" + other.id + "/connect-discord",
          headers,
          payload: {
            channelUrl: `https://discord.com/channels/${guild}/${channel}`,
          },
        })
      ).statusCode,
      200,
    );
    f.set({ scope: " identify  guilds bot applications.commands email " });
    const started = await start();
    assert.equal(started.statusCode, 200);
    const challengeCookie = String(started.headers["set-cookie"]).split(";")[0],
      state = new URL(started.json().url).searchParams.get("state"),
      callback = "/api/auth/callback?code=synthetic&state=" + state;
    assert.equal(
      (
        await instance.app.inject({
          url: callback,
          headers: { cookie: challengeCookie },
        })
      ).statusCode,
      302,
    );
    assert.equal(
      instance.store.get(bot.id, owner).connector.channelId,
      channel,
    );
    assert.equal(broker.allowances.length, 1);
    assert.equal(
      (
        await instance.app.inject({
          url: callback,
          headers: { cookie: challengeCookie },
        })
      ).statusCode,
      401,
    );
    const serialized = JSON.stringify(instance.store.get(bot.id, owner));
    assert(!serialized.includes("synthetic-access"));
    assert(!serialized.includes("synthetic-oauth-secret"));
    const refreshed = await instance.app.inject({
      url: "/api/bots/" + bot.id + "/discord",
      headers,
    });
    assert.equal(refreshed.json().connector.secretReady, true);
    const again = await start();
    instance.store.db.prepare("DELETE FROM sessions WHERE id=?").run(sid);
    const n = f.calls();
    assert.equal(
      (
        await instance.app.inject({
          url:
            "/api/auth/callback?code=synthetic&state=" +
            new URL(again.json().url).searchParams.get("state"),
          headers: {
            cookie: String(again.headers["set-cookie"]).split(";")[0],
          },
        })
      ).statusCode,
      401,
    );
    assert.equal(f.calls(), n);
  } finally {
    await instance.app.close();
    await new Promise<void>((r) => control.close(() => r()));
    await broker.close();
    scratch.close();
    if (prior === undefined) delete process.env.ALLOW_LOCAL_RUNNER;
    else process.env.ALLOW_LOCAL_RUNNER = prior;
    rmSync(root, { recursive: true, force: true });
  }
});
