#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
// The alert-triage agent in camelRun (docs/operations/triage-agent.md): its definition, its one agent, its spend limit
// and its three schedules, made or brought up to date. Safe to run again: the second run changes nothing.
//
//   scripts/triage-agent.ts                       print what it would send camelRun, and call nothing (also --print, --dry-run)
//   scripts/triage-agent.ts --apply               make it so, with CAMELRUN_API_KEY from the environment (never an argument)
//   scripts/triage-agent.ts --apply --remove-schedules   remove its repeating schedules: the agent stops waking (pause, rollback)
//
//   scripts/triage-agent.ts --alarms              print the AWS alarm relay's plan: its definition and its webhook channel
//   scripts/triage-agent.ts --alarms --apply      make them (docs/operations/triage-agent.md, "AWS alarms"): the channel's
//                                                 token is ALARM_WEBHOOK_TOKEN in the environment, needed to create the
//                                                 channel (given again later, it is set again: a rotation). Prints the
//                                                 channel's id and URL, which hold no secret.
//
//   --public-url <url>     the app whose tool server the agent calls (default https://bots.camelai.com): names the
//                          agent's key (camel-triage; camel-triage-<host> elsewhere) and its tools' URL
//   --camelrun-url <url>   default CAMELRUN_URL, else https://run.camelai.com
//   --model <provider/id>  default anthropic/claude-sonnet-5-5
//   --json                 the plan, or the result, as JSON (the plan's with the whole system prompt)
//
// The tool server must be up first (TRIAGE=on with the GitHub App's credentials): camelRun lists a definition's tool
// servers as it saves one. The key is camelRun's API key of the tenant the app's nodes use, the same as their
// CAMELRUN_API_KEY: the tool server answers agents of that tenant only. This script reads no other secret, and GitHub's
// never leave the app.
import { ALARMS_TOKEN_HEADER, alarmsChannel, alarmsDefinition, alarmsKey, setupAlarms, setupTriage, triagePlan, TRIAGE_DAILY_USD, TRIAGE_RUN_USD } from "../src/ops/triage-agent.ts";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
const known = ["--apply", "--print", "--dry-run", "--remove-schedules", "--alarms", "--json", "--public-url", "--camelrun-url", "--model"];
const unknown = args.filter((arg, index) => arg.startsWith("--") ? !known.includes(arg) : !["--public-url", "--camelrun-url", "--model"].includes(args[index - 1] ?? ""));
if (unknown.length) { console.error(`Unknown argument ${unknown[0]}. See the top of scripts/triage-agent.ts.`); process.exit(2); }

const publicUrl = value("--public-url") ?? "https://bots.camelai.com";
const camelRunUrl = value("--camelrun-url") ?? process.env.CAMELRUN_URL ?? "https://run.camelai.com";
const model = value("--model");
const apply = flag("--apply") && !flag("--print") && !flag("--dry-run");

if (flag("--alarms")) {
  if (!apply) {
    const plan = { key: alarmsKey(publicUrl), definition: alarmsDefinition({ publicUrl, tenant: "<tenant>", ...(model ? { model } : {}) }), channel: { ...alarmsChannel("<the definition's id>"), credentials: { secret: "<ALARM_WEBHOOK_TOKEN>" } } };
    if (flag("--json")) console.log(JSON.stringify(plan, null, 2));
    else {
      console.log(`Nothing is sent: this is what --alarms --apply would send ${camelRunUrl}.\n`);
      console.log(`definition  ${plan.key}  (upsert)`);
      console.log(JSON.stringify(plan.definition, null, 2));
      console.log(`\nchannel  (one webhook channel made from that definition; found again by it, never made twice)`);
      console.log(JSON.stringify(plan.channel, null, 2));
      console.log(`\nEventBridge sends the token in the ${ALARMS_TOKEN_HEADER} header (infra/alarm-connection.sh).`);
    }
    process.exit(0);
  }
  const key = process.env.CAMELRUN_API_KEY;
  if (!key) { console.error("Set CAMELRUN_API_KEY (the app's camelRun API key) in the environment."); process.exit(2); }
  try {
    const result = await setupAlarms({ camelRun: { url: camelRunUrl, apiKey: key }, publicUrl, ...(model ? { model } : {}), ...(process.env.ALARM_WEBHOOK_TOKEN ? { token: process.env.ALARM_WEBHOOK_TOKEN.trim() } : {}) });
    if (flag("--json")) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`tenant      ${result.tenant}`);
      console.log(`definition  ${result.definition.key}  ${result.definition.id}  revision ${result.definition.revision}`);
      console.log(`channel     ${result.channel.id}  ${result.channel.did}${process.env.ALARM_WEBHOOK_TOKEN ? "; token set" : "; token left as it is"}`);
      console.log(`url         ${result.channel.webhookUrl ?? "(camelRun answered none)"}`);
      console.log(`\nNext: infra/apply.sh triage_alarm_channel=${result.channel.id}`);
    }
    process.exit(0);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}

if (!apply) {
  const plan = triagePlan({ publicUrl, ...(model ? { model } : {}) });
  if (flag("--json")) { console.log(JSON.stringify(plan, null, 2)); process.exit(0); }
  const { systemPrompt, ...definition } = plan.definition;
  console.log(`Nothing is sent: this is what --apply would send ${camelRunUrl}.\n`);
  console.log(`definition  ${plan.key}  (upsert: a new revision only when it changed, applied to the agent)`);
  console.log(JSON.stringify({ ...definition, systemPrompt: `<${systemPrompt.length} characters: src/ops/triage-agent.ts TRIAGE_INSTRUCTIONS; --json prints it>` }, null, 2));
  console.log(`\nagent  ${plan.key}  (made once; $${TRIAGE_DAILY_USD} a UTC day, set afresh each day by the app's nodes; a tick's run $${TRIAGE_RUN_USD})`);
  console.log(JSON.stringify(plan.agent, null, 2));
  console.log(`\nschedules${flag("--remove-schedules") ? "  (--remove-schedules: these would be removed, and none made)" : ""}`);
  for (const schedule of plan.schedules) {
    console.log(`  ${schedule.name.padEnd(10)} every ${schedule.everySeconds} s${schedule.at ? `, first at ${schedule.at}` : ""}${schedule.history ? ", history none" : ""}: ${schedule.code ? `code, no model: ${schedule.code}` : JSON.stringify(schedule.text!.split("\n")[0])}`);
  }
  process.exit(0);
}

const apiKey = process.env.CAMELRUN_API_KEY;
if (!apiKey) { console.error("Set CAMELRUN_API_KEY (the app's camelRun API key) in the environment. Without --apply this prints the plan and calls nothing."); process.exit(2); }
try {
  const result = await setupTriage({ camelRun: { url: camelRunUrl, apiKey }, publicUrl, ...(model ? { model } : {}), removeSchedules: flag("--remove-schedules") });
  if (flag("--json")) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`tenant      ${result.tenant}`);
    console.log(`definition  ${result.key}  ${result.definition.id}  revision ${result.definition.revision}${result.definition.applied !== undefined ? ` (applied to ${result.definition.applied} agent${result.definition.applied === 1 ? "" : "s"})` : ""}`);
    console.log(`agent       ${result.agent.id}  ${result.agent.created ? "created" : "already there"}; spend limit ${result.agent.spendLimit === "set" ? `set to $${TRIAGE_DAILY_USD}` : "left as it is"}`);
    for (const schedule of result.schedules) console.log(`schedule    ${schedule.did.padEnd(8)} ${schedule.name}${schedule.id ? `  ${schedule.id}` : ""}`);
    if (!result.schedules.length) console.log("schedule    none");
  }
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
