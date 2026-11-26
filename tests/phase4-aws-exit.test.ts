import assert from "node:assert/strict";
import { test } from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import { S3ObjectStore } from "../src/storage/object-store.ts";
import { CompositeTokenVault, KmsTokenVault, LocalTokenVault, VaultError, vaultFromEnv } from "../src/discord/vault.ts";
import { cloudflareEmailMailer, mailFromEnv, type OutgoingMail } from "../src/api/mail.ts";

test("S3ObjectStore with R2 endpoint uses custom host and path-style SigV4 presigned GET", async () => {
  const client = new S3Client({
    region: "auto",
    endpoint: "https://acct123.r2.cloudflarestorage.com",
    forcePathStyle: true,
    credentials: { accessKeyId: "r2-key", secretAccessKey: "r2-secret" },
  });
  try {
    const store = new S3ObjectStore(client, {
      bucket: "camel-bots-pictures",
      endpoint: "https://acct123.r2.cloudflarestorage.com",
      forcePathStyle: true,
    });
    assert.equal(await store.host(), "acct123.r2.cloudflarestorage.com");
    const url = new URL(await store.signedGet("p/bot/guild/pic_test.jpg", "image/jpeg", 600));
    assert.equal(url.protocol, "https:");
    assert.equal(url.host, "acct123.r2.cloudflarestorage.com");
    assert.equal(url.pathname, "/camel-bots-pictures/p/bot/guild/pic_test.jpg");
    assert.equal(url.searchParams.get("X-Amz-Expires"), "600");
    assert.equal(url.searchParams.get("response-content-type"), "image/jpeg");
    assert.match(url.searchParams.get("X-Amz-Signature")!, /^[a-f0-9]{64}$/);
  } finally {
    client.destroy();
  }
});

test("CompositeTokenVault seals with AES and opens both AES and legacy KMS ciphertexts", async () => {
  const aes = new LocalTokenVault("ab".repeat(32));
  const fakeKms = new KmsTokenVault({
    keyId: "alias/test",
    client: {
      send: async (cmd: any) => {
        if (cmd.constructor.name === "EncryptCommand") {
          return { CiphertextBlob: Buffer.from(`enc:${cmd.input.EncryptionContext.application}:${Buffer.from(cmd.input.Plaintext).toString("utf8")}`) };
        }
        const raw = Buffer.from(cmd.input.CiphertextBlob).toString("utf8");
        const prefix = `enc:${cmd.input.EncryptionContext.application}:`;
        if (!raw.startsWith(prefix)) throw new Error("context mismatch");
        return { Plaintext: Buffer.from(raw.slice(prefix.length), "utf8") };
      },
    } as any,
  });

  const composite = new CompositeTokenVault(aes, fakeKms);
  const sealedAes = await composite.seal("app-1", "secret-token-1");
  assert.ok(sealedAes.startsWith("aes:"));
  assert.equal(await composite.open("app-1", sealedAes), "secret-token-1");

  const legacyKms = await fakeKms.seal("app-2", "legacy-token-2");
  assert.ok(legacyKms.startsWith("kms:"));
  assert.equal(await composite.open("app-2", legacyKms), "legacy-token-2");

  await assert.rejects(composite.open("app-3", "other:xyz"), VaultError);

  assert.ok(vaultFromEnv({ TOKEN_ENCRYPTION_KEY: "ab".repeat(32), TOKEN_KMS_KEY_ID: "alias/x" }) instanceof CompositeTokenVault);
  assert.ok(vaultFromEnv({ TOKEN_KMS_KEY_ID: "alias/x" }) instanceof KmsTokenVault);
  assert.ok(vaultFromEnv({ TOKEN_ENCRYPTION_KEY: "ab".repeat(32) }) instanceof LocalTokenVault);
});

test("cloudflareEmailMailer posts to Cloudflare Email Sending API and MAIL=log still overrides", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({ success: true, result: { delivered: ["ops@example.com"] } }), { status: 200 });
  }) as typeof globalThis.fetch;

  const mail: OutgoingMail = {
    to: ["ops@example.com"],
    from: "camel bots <camel-bots@mail.camelai.com>",
    subject: "Test",
    text: "Hello",
    cc: ["cc@example.com"],
    replyTo: ["Pat <reply@example.com>"],
    headers: { "List-Unsubscribe": "<https://bots.camelai.com/unsub>" },
  };
  const signal = new AbortController().signal;

  const picked = mailFromEnv(
    {
      ISSUE_REPORT_FROM: "camel-bots@mail.camelai.com",
      CF_EMAIL_SENDING: "true",
      CF_ANALYTICS_ACCOUNT_ID: "acct_123",
      CF_ANALYTICS_API_TOKEN: "cf_tok_123",
    },
    undefined,
    fakeFetch,
  )!;
  assert.equal(picked.from, "camel-bots@mail.camelai.com");
  await picked.mailer.send(mail, signal);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://api.cloudflare.com/client/v4/accounts/acct_123/email/sending/send");
  assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer cf_tok_123");
  const payload = JSON.parse(String(calls[0]!.init.body));
  assert.deepEqual(payload.from, { address: "camel-bots@mail.camelai.com", name: "camel bots" });
  assert.equal(payload.to, "ops@example.com");
  assert.deepEqual(payload.cc, ["cc@example.com"]);
  assert.deepEqual(payload.reply_to, { address: "reply@example.com", name: "Pat" });
  assert.deepEqual(payload.headers, { "List-Unsubscribe": "<https://bots.camelai.com/unsub>" });

  // MAIL=log must still win even when CF_EMAIL_SENDING=true
  const logPicked = mailFromEnv(
    { MAIL: "log", ISSUE_REPORT_FROM: "camel-bots@mail.camelai.com", CF_EMAIL_SENDING: "true", CF_ANALYTICS_ACCOUNT_ID: "acct_123", CF_ANALYTICS_API_TOKEN: "cf_tok_123" },
    undefined,
    fakeFetch,
  )!;
  const origLog = console.log;
  console.log = () => {};
  try {
    await logPicked.mailer.send(mail, signal);
  } finally {
    console.log = origLog;
  }
  assert.equal(calls.length, 1, "MAIL=log must not call Cloudflare Email Sending");

  // Direct cloudflareEmailMailer error propagation (HTTP error & JSON success=false)
  const failingHttp = cloudflareEmailMailer({
    accountId: "acct_123",
    apiToken: "cf_bad",
    fetchFn: (async () => new Response("unauthorized", { status: 401 })) as typeof globalThis.fetch,
  });
  await assert.rejects(failingHttp.send(mail, signal), /Cloudflare Email Sending HTTP 401/);

  const failingJson = cloudflareEmailMailer({
    accountId: "acct_123",
    apiToken: "cf_bad",
    fetchFn: (async () => new Response(JSON.stringify({ success: false, errors: [{ message: "domain not verified" }] }), { status: 200 })) as typeof globalThis.fetch,
  });
  await assert.rejects(failingJson.send(mail, signal), /domain not verified/);
});
