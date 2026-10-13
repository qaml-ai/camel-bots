// The shared mailer (src/api/mail.ts) and how a node picks it from its environment (mailFromEnv, src/app/main.ts): SES
// sends every message in SES_CONFIGURATION_SET when it is set (bounces and complaints to support,
// infra/terraform/mail.tf) and in none when it is unset; MAIL=log sends nothing whatever else is set. SES is faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SESv2Client, SendEmailCommandInput } from "@aws-sdk/client-sesv2";
import { mailFromEnv, sesMailer, type OutgoingMail } from "../src/api/mail.ts";

/** A fake SES client: records each SendEmail's input. */
function fakeSes() {
  const sent: SendEmailCommandInput[] = [];
  const client = { send: async (command: { input: SendEmailCommandInput }) => { sent.push(command.input); return {}; } } as unknown as SESv2Client;
  return { client, sent };
}
const mail: OutgoingMail = {
  to: ["support@example.com"], from: "camel bots <camel-bots@mail.example>", subject: "Help: HR-7KQ2", text: "Hello",
  cc: ["pat@example.com"], replyTo: ["pat@example.com"], tags: { kind: "help" },
};
const signal = new AbortController().signal;

test("SES with a configuration set: every SendEmail names it", async () => {
  const ses = fakeSes();
  const mailer = sesMailer(ses.client, { configurationSet: "camel-bots-mail" });
  await mailer.send(mail, signal);
  await mailer.send({ ...mail, cc: [], tags: undefined }, signal);
  assert.equal(ses.sent.length, 2);
  for (const input of ses.sent) assert.equal(input.ConfigurationSetName, "camel-bots-mail");
  assert.equal(ses.sent[0].FromEmailAddress, "camel bots <camel-bots@mail.example>");
  assert.deepEqual(ses.sent[0].Destination, { ToAddresses: ["support@example.com"], CcAddresses: ["pat@example.com"] });
  assert.deepEqual(ses.sent[0].EmailTags, [{ Name: "kind", Value: "help" }]);
});

test("SES without a configuration set: SendEmail has no ConfigurationSetName at all", async () => {
  for (const mailer of [(ses: ReturnType<typeof fakeSes>) => sesMailer(ses.client), (ses: ReturnType<typeof fakeSes>) => sesMailer(ses.client, {})]) {
    const ses = fakeSes();
    await mailer(ses).send(mail, signal);
    assert.equal(ses.sent.length, 1);
    assert.ok(!("ConfigurationSetName" in ses.sent[0]));
    assert.equal(ses.sent[0].FromEmailAddress, "camel bots <camel-bots@mail.example>");
  }
});

test("from the environment: SES_CONFIGURATION_SET reaches SendEmail; unset or blank, the field is absent", async () => {
  const configured = fakeSes();
  const withSet = mailFromEnv({ ISSUE_REPORT_FROM: "camel-bots@mail.example", SES_CONFIGURATION_SET: "camel-bots-mail" }, configured.client);
  assert.equal(withSet?.from, "camel-bots@mail.example");
  await withSet!.mailer.send(mail, signal);
  assert.equal(configured.sent[0].ConfigurationSetName, "camel-bots-mail");

  for (const SES_CONFIGURATION_SET of [undefined, "", "  "]) {
    const unset = fakeSes();
    const env = { ISSUE_REPORT_FROM: "camel-bots@mail.example", ...(SES_CONFIGURATION_SET === undefined ? {} : { SES_CONFIGURATION_SET }) };
    await mailFromEnv(env, unset.client)!.mailer.send(mail, signal);
    assert.equal(unset.sent.length, 1);
    assert.ok(!("ConfigurationSetName" in unset.sent[0]), `SES_CONFIGURATION_SET=${JSON.stringify(SES_CONFIGURATION_SET)}`);
  }
});

test("from the environment: no ISSUE_REPORT_FROM, no mailer, configuration set or not", () => {
  assert.equal(mailFromEnv({}), undefined);
  assert.equal(mailFromEnv({ SES_CONFIGURATION_SET: "camel-bots-mail" }), undefined);
});

test("MAIL=log is unaffected by SES_CONFIGURATION_SET: nothing reaches SES, and the log line is the same", async () => {
  const logged = async (env: Record<string, string>) => {
    const ses = fakeSes();
    const picked = mailFromEnv({ MAIL: "log", ...env }, ses.client)!;
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try { await picked.mailer.send(mail, signal); } finally { console.log = log; }
    assert.equal(ses.sent.length, 0);
    return { from: picked.from, lines };
  };
  const plain = await logged({});
  const withSet = await logged({ SES_CONFIGURATION_SET: "camel-bots-mail" });
  assert.deepEqual(withSet, plain);
  assert.equal(plain.from, "camel-bots@mail.camelai.com");
  assert.deepEqual(plain.lines.map(line => JSON.parse(line)), [
    { type: "mail_logged", to: ["support@example.com"], cc: ["pat@example.com"], replyTo: ["pat@example.com"], subject: "Help: HR-7KQ2" },
  ]);
  const fromSet = await logged({ ISSUE_REPORT_FROM: "camel-bots@mail.example", SES_CONFIGURATION_SET: "camel-bots-mail" });
  assert.equal(fromSet.from, "camel-bots@mail.example");
  assert.deepEqual(fromSet.lines, plain.lines);
});
