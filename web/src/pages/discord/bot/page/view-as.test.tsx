import { describe, expect, it, vi } from "vitest";
import { hiddenFrom } from "./view-as";

// The faces in the menu come through the app's user menu, which loads the API.
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));

const page = (access?: "owner" | "guildAdmin" | "member") => ({ access });

describe("what the person looked as does not get", () => {
  it("is nothing in the owner's own view, or before the owner's list is known", () => {
    expect(hiddenFrom("owner", [page("owner"), page("guildAdmin")])).toBe("none");
    expect(hiddenFrom("admin", undefined)).toBe("none");
    expect(hiddenFrom("member", undefined)).toBe("none");
  });

  it("is the owner's own pages for an admin, and only when there is one", () => {
    expect(hiddenFrom("admin", [page("member"), page("guildAdmin")])).toBe("none");
    expect(hiddenFrom("admin", [page("member"), page("owner")])).toBe("owner");
    // A list from before pages said who they are for: nothing is known to be hidden, so nothing is said.
    expect(hiddenFrom("admin", [page()])).toBe("none");
  });

  it("is the admins' pages for a member, else the owner's own, else nothing", () => {
    expect(hiddenFrom("member", [page("member"), page("guildAdmin")])).toBe("admin");
    expect(hiddenFrom("member", [page("guildAdmin"), page("owner")])).toBe("admin");
    expect(hiddenFrom("member", [page("member"), page("owner")])).toBe("owner");
    expect(hiddenFrom("member", [page("member"), page()])).toBe("none");
    expect(hiddenFrom("member", [])).toBe("none");
  });
});
