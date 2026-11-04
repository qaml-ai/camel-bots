import { expect, test } from "vitest";
import { teamCanEditMember } from "./team-permissions";

test("only owners can change another owner or admin; admins can manage members and demote themselves", () => {
  for (const target of ["owner", "admin", "member"] as const) {
    expect(teamCanEditMember("owner", target, false)).toBe(true);
    expect(teamCanEditMember("member", target, false)).toBe(false);
  }
  expect(teamCanEditMember("admin", "owner", false)).toBe(false);
  expect(teamCanEditMember("admin", "owner", true)).toBe(false);
  expect(teamCanEditMember("admin", "admin", false)).toBe(false);
  expect(teamCanEditMember("admin", "member", false)).toBe(true);
  expect(teamCanEditMember("admin", "admin", true)).toBe(true);
  expect(teamCanEditMember("member", "member", true)).toBe(false);
});
