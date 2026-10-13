import { expect, it } from "vitest";
import { linkGone } from "./file-link";

it("takes a file as gone only when the chat's route says so (403, 404), never for a server's or the network's failure", () => {
  expect(linkGone({ code: "not_found", message: "no such file", status: 404 })).toBe(true);
  expect(linkGone({ code: "forbidden", message: "Only files the agent presented…", status: 403 })).toBe(true);
  expect(linkGone({ code: "http_502", message: "HTTP 502", status: 502 })).toBe(false);
  expect(linkGone({ code: "http_500", message: "HTTP 500", status: 500 })).toBe(false);
  expect(linkGone({ code: "network_error", message: "Could not reach /api/builder/chat" })).toBe(false);
  expect(linkGone(new Error("boom"))).toBe(false);
  expect(linkGone(null)).toBe(false);
});
