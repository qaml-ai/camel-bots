import { describe, expect, it } from "vitest";
import { ApiError } from "@/api/types";
import { checksDone, setupChecks, setupErrorText } from "./app-setup";

const app = (patch: { messageContent?: boolean; serverMembers?: boolean } = {}) => ({ name: "Mochi", messageContent: false, serverMembers: false, ...patch });
const states = (checks: ReturnType<typeof setupChecks>) => Object.fromEntries(checks.map((check) => [check.id, check.state]));

describe("setupChecks", () => {
  it("shows a new app's token and endpoint done, and both intents one click away", () => {
    const checks = setupChecks(app());
    expect(states(checks)).toEqual({ token: "ok", endpoint: "ok", "code-grant": "ok", "message-content": "todo", "server-members": "todo", presence: "info" });
    expect(checks.find((check) => check.id === "message-content")?.action).toBe("message-content");
    expect(checks.find((check) => check.id === "server-members")?.action).toBe("server-members");
    expect(checksDone(checks)).toEqual({ done: 3, of: 5 });
  });
  it("is all done once both intents are on; Presence is only for bots that read statuses", () => {
    const checks = setupChecks(app({ messageContent: true, serverMembers: true }));
    expect(checks.every((check) => check.state === "ok" || check.id === "presence")).toBe(true);
    expect(checks.find((check) => check.id === "presence")?.detail).toMatch(/Only for a bot that reads members. statuses/);
    expect(checksDone(checks)).toEqual({ done: 5, of: 5 });
  });
  it("an older server that doesn't say Server Members reads as off", () => {
    expect(states(setupChecks({ name: "Mochi", messageContent: true }))["server-members"]).toBe("todo");
  });
  it("warns when a bot that reads messages has no Message Content", () => {
    const content = setupChecks(app(), { reads: true }).find((check) => check.id === "message-content")!;
    expect([content.state, content.action]).toEqual(["warn", "message-content"]);
    expect(content.detail).toMatch(/Yours reads what people write/);
  });
  it("warns about Requires OAuth2 Code Grant, which stops it being added anywhere", () => {
    const grant = setupChecks(app(), { codeGrant: true }).find((check) => check.id === "code-grant")!;
    expect([grant.state, grant.action]).toEqual(["warn", "bot-page"]);
    expect(grant.detail).toMatch(/adding Mochi to a server fails/);
  });
  it("asks for a server only where it's asked, and counts them", () => {
    expect(setupChecks(app()).some((check) => check.id === "servers")).toBe(false);
    expect(setupChecks(app(), { servers: 0 }).at(-1)).toMatchObject({ id: "servers", state: "todo", action: "invite" });
    expect(setupChecks(app(), { servers: 1 }).at(-1)?.detail).toBe("Mochi is in 1 server.");
    expect(setupChecks(app(), { servers: 3 }).at(-1)?.detail).toBe("Mochi is in 3 servers.");
  });
});

describe("setupErrorText", () => {
  it("says what to click for each common failure", () => {
    expect(setupErrorText(new ApiError(400, "invalid_token", "x"))).toMatch(/Reset Token, then Copy/);
    expect(setupErrorText(new ApiError(403, "not_owner", "x"))).toMatch(/Sign in to camel bots with the account that made it/);
    expect(setupErrorText(new ApiError(409, "taken", "x"))).toMatch(/Another camel bots account/);
    expect(setupErrorText(new ApiError(409, "limit", "x"))).toMatch(/10 Discord apps/);
    expect(setupErrorText(new ApiError(400, "reserved", "x"))).toMatch(/Camel's own app/);
    expect(setupErrorText(new ApiError(502, "endpoint", "Interactions endpoint URL could not be verified"))).toMatch(/clear that field.*Discord said: Interactions endpoint URL could not be verified/);
  });
  it("falls back to the usual words", () => {
    expect(setupErrorText(new ApiError(429, "rate_limited", "Discord is rate limiting this; try again in 3 s"))).toBe("Discord asked us to slow down. Try again in 3 s.");
    expect(setupErrorText(new Error("Nope"))).toBe("Nope");
  });
});
