// How a node picks its mailer from its environment (mailFromEnv, src/api/mail.ts, used by src/app/main.ts):
// Cloudflare Email Sending when it is configured, MAIL=log sends nothing whatever else is set, and otherwise there is
// no mailer (what would be sent is stored only). Cloudflare's API is faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mailFromEnv, type OutgoingMail } from "../src/api/mail.ts";

const mail: OutgoingMail = {
  to: ["support@example.com"], from: "camel bots <camel-bots@mail.example>", subject: "Help: HR-7KQ2", text: "Hello",
  cc: ["pat@example.com"], replyTo: ["pat@example.com"], tags: { kind: "help" },
};
const signal = new AbortController().signal;
const cloudflare = { CF_EMAIL_SENDING: "true", CF_EMAIL_ACCOUNT_ID: "acct_test", CF_EMAIL_API_TOKEN: "token_test" };

function fakeFetch() {
  const calls: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { calls, fetchFn };
}

test("from the environment: no ISSUE_REPORT_FROM, no mailer", () => {
  assert.equal(mailFromEnv({}), undefined);
  assert.equal(mailFromEnv({ ...cloudflare }), undefined);
});

test("from the environment: a sender without Cloudflare Email Sending configured has no mailer (stored only)", () => {
  assert.equal(mailFromEnv({ ISSUE_REPORT_FROM: "camel-bots@mail.example" }), undefined);
  assert.equal(mailFromEnv({ ISSUE_REPORT_FROM: "camel-bots@mail.example", CF_EMAIL_SENDING: "true" }), undefined, "no account or token");
});

test("from the environment: Cloudflare Email Sending with a sender, account and token", async () => {
  const { calls, fetchFn } = fakeFetch();
  const picked = mailFromEnv({ ISSUE_REPORT_FROM: "camel-bots@mail.example", ...cloudflare }, fetchFn)!;
  assert.equal(picked.from, "camel-bots@mail.example");
  await picked.mailer.send(mail, signal);
  assert.deepEqual(calls, ["https://api.cloudflare.com/client/v4/accounts/acct_test/email/sending/send"]);
});

test("MAIL=log sends nothing, whatever else is set, and logs the same line", async () => {
  const logged = async (env: Record<string, string>) => {
    const { calls, fetchFn } = fakeFetch();
    const picked = mailFromEnv({ MAIL: "log", ...env }, fetchFn)!;
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try { await picked.mailer.send(mail, signal); } finally { console.log = log; }
    assert.equal(calls.length, 0);
    return { from: picked.from, lines };
  };
  const plain = await logged({});
  const withCloudflare = await logged({ ...cloudflare });
  assert.deepEqual(withCloudflare, plain);
  assert.equal(plain.from, "camel-bots@mail.camelai.com");
  assert.deepEqual(plain.lines.map(line => JSON.parse(line)), [
    { type: "mail_logged", to: ["support@example.com"], cc: ["pat@example.com"], replyTo: ["pat@example.com"], subject: "Help: HR-7KQ2" },
  ]);
  const fromSet = await logged({ ISSUE_REPORT_FROM: "camel-bots@mail.example", ...cloudflare });
  assert.equal(fromSet.from, "camel-bots@mail.example");
  assert.deepEqual(fromSet.lines, plain.lines);
});
