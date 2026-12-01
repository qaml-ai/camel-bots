// Shared helpers for templates-tickets-page-acts tests.
import assert from "node:assert/strict";
import { after, type TestContext } from "node:test";
import { joinList } from "../templates/lib/core/text.ts";
import { TICKET_TYPES } from "../templates/lib/tickets/config.ts";
import type { Run, TemplateRig } from "./template-harness.ts";
import { ADA, BO, G, calls, card, closePool, fresh, plain, words, type Stored } from "./templates-tickets-page-rig.ts";

const audited: Run["calls"] = [];

/** Wrap `fresh` so all outgoing Discord calls and plain-text done replies are audited at suite teardown. */
export async function fixture(t: TestContext, source?: string[] | Record<string, string>) {
  const rig = await fresh(t, source);
  t.after(() => {
    for (const run of rig.runs) {
      audited.push(...run.calls);
      const result = run.outcome.result;
      if (result && typeof result === "object" && "done" in result) {
        assert.equal(typeof result.done, "string");
        plain(result.done as string);
      }
    }
  });
  return rig;
}

/** Register end-of-suite Discord outbound call safety audit and runtime pool teardown. */
export function registerTicketsActsLifecycle(): void {
  after(async () => {
    try {
      assert.deepEqual(
        audited.filter((c) => /^(dm|kick|ban)$|invite/i.test(c.method)),
        [],
      );
      for (const { method, args } of audited)
        if (["send", "reply", "edit"].includes(method)) {
          assert.doesNotMatch(JSON.stringify(args), /discord(?:\.gg\/|(?:app)?\.com\/invite\/)|dsc\.gg\//i);
        }
    } finally {
      await closePool();
    }
  });
}

export const note = "Front desk has a replacement badge.",
  reason = "The badge has been replaced.";
export const busy = new Error("rate limited by Discord (try it again later)");
export const channelChecks = (run: Run) => calls(run, "memberPermissions").filter((call) => call.args[2] != null).map((call) => call.args);
export const allTypes = joinList(TICKET_TYPES.map((t) => t.name));
export const mutations = (run: Run) =>
  run.calls.filter((c) => ["send", "edit", "editThread", "editChannel", "addMember", "removeMember", "setPermissions"].includes(c.method));
export const saved = (rig: TemplateRig) =>
  JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild=? and module='tickets'", G)[0]?.value ?? "{}");
export const timer = (rig: TemplateRig, kind: string) =>
  rig.query<{ due: number }>("select due from core_timers where module='tickets' and kind=? and key='1'", kind)[0]?.due;

export const claimOther = (rig: TemplateRig, t: Stored) => card(rig, t, "claim", { user: BO });
export const closeCard = (rig: TemplateRig, t: Stored, when = "now") =>
  card(rig, t, "sclose", { modal: "tickets-staff-close", fields: { when, reason } });
export const memberCommand = (rig: TemplateRig, t: Stored, adding: boolean) =>
  rig.command("ticket " + (adding ? "add-member" : "remove-member"), { member: BO.id }, { channel: t.channel_id });
export const hasSend = (run: Run, channel: string, pattern: RegExp) =>
  assert.ok(
    calls(run, "send").some((c) => c.args[0] === channel && pattern.test(words(c.args[1]))),
    String(pattern),
  );
