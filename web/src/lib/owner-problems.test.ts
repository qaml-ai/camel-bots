import { describe, expect, it } from "vitest";
import type { OwnerProblem } from "@/api/types";
import { downFor, problemView } from "./owner-problems";

const now = Date.parse("2026-10-11T12:00:00Z");
const problem = (patch: Partial<OwnerProblem> = {}): OwnerProblem => ({
  id: "7", bot: { id: "bot_pebble", name: "pebble" }, app: { id: "1300000000000000077", name: "Pebble" }, reason: "needs_token",
  since: now - 3 * 3_600_000, detail: null, state: "down", ...patch,
});

describe("problemView", () => {
  it("says a token Discord stopped accepting, with the token card one click away; not dismissable while down", () => {
    expect(problemView(problem(), now)).toEqual({
      text: "@pebble has been offline for 3 hours: Discord stopped accepting Pebble's token (it was reset). Reset it in Discord and paste the new one to bring @pebble back.",
      fix: { label: "Paste a new token", botId: "bot_pebble", token: true },
      dismissable: false,
    });
  });
  it("sends an app that's turned off to its page to switch apps", () => {
    const view = problemView(problem({ reason: "disabled" }), now);
    expect(view.text).toBe("@pebble has been offline for 3 hours: its Discord app Pebble is turned off. Switch it to another app to keep it going.");
    expect(view.fix).toEqual({ label: "Switch app", botId: "bot_pebble", token: false });
  });
  it("says why a gateway is offline, and that it reconnects by itself", () => {
    const view = problemView(problem({ reason: "offline", detail: "Discord closed the connection" }), now);
    expect(view.text).toBe("@pebble hasn't heard messages for 3 hours: Pebble can't connect to Discord (Discord closed the connection). camel bots keeps reconnecting it.");
    expect(view.dismissable).toBe(false);
    expect(problemView(problem({ reason: "offline" }), now).text).toContain("can't connect to Discord. camel");
  });
  it("is dismissable once back, with nothing to fix", () => {
    expect(problemView(problem({ state: "back" }), now)).toEqual({ text: "@pebble is back online.", fix: null, dismissable: true });
  });
});

describe("downFor", () => {
  it("rounds down to minutes, hours, then days", () => {
    expect(downFor(now - 60_000, now)).toBe("a few minutes");
    expect(downFor(now - 12 * 60_000, now)).toBe("12 minutes");
    expect(downFor(now - 61 * 60_000, now)).toBe("1 hour");
    expect(downFor(now - 30 * 3_600_000, now)).toBe("30 hours");
    expect(downFor(now - 72 * 3_600_000, now)).toBe("3 days");
  });
});
