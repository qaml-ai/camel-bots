import { expect, test } from "vitest";
import { CREATOR_STATUSES, CREATOR_DAILY_CREDITS } from "@shared/creators";
import { REFERRAL_CREDITS } from "@shared/referral-copy";
import { CREATOR_ANNOUNCEMENT } from "@shared/announcements";
import { creatorMeSchema, opsCreatorsSchema } from "../types";
import { seedState } from "./db";
import { mockCreatorMe, mockApplyCreator, mockOpsCreator, mockOpsCreators } from "./creators";
import { mockMeResponse } from "./help";
import { mockRedeemCode } from "./rewards";
import { mockReferralInvite } from "./referrals";

test("all creator states parse; locked is absent on Me and approved has the shared allowance and fixture stats", () => {
  const state = seedState("seeded");
  for (const status of CREATOR_STATUSES) {
    state.creatorStatus = status;
    expect(creatorMeSchema.parse(mockCreatorMe(state)).status).toBe(status);
    expect(mockMeResponse(state).creator).toBe(status === "locked" ? undefined : status);
  }
  state.creatorStatus = "approved";
  expect(mockCreatorMe(state)).toMatchObject({ code: "SKY", dailyCredits: CREATOR_DAILY_CREDITS, stats: { views: 41, signups: 6, makers: 2 } });
});

test("application updates the account and removes its announcement; repeated applications and bad codes fail", () => {
  const state = seedState("seeded"); state.creatorStatus = "offer"; state.announcement = { id: CREATOR_ANNOUNCEMENT, actions: [] };
  const input = { socialUrl: "https://example.org/sky", videoUrl: "https://example.org/video", code: "sky", disclosure: true };
  expect(() => mockApplyCreator(state, { ...input, code: "CAMEL" })).toThrow(expect.objectContaining({ code: "bad_code" }));
  expect(mockApplyCreator(state, input).status).toBe("pending"); expect(mockMeResponse(state).announcements).toEqual([]);
  expect(() => mockApplyCreator(state, input)).toThrow(expect.objectContaining({ code: "already_applied" }));
});

test("typed creator codes pay once, reflect in the wallet, and OLD gives the age error", () => {
  const state = seedState("seeded");
  expect(mockRedeemCode(state, " sky ")).toEqual({ credits: REFERRAL_CREDITS, waiting: false });
  expect(mockMeResponse(state).credits?.balance).toBe(REFERRAL_CREDITS);
  expect(mockReferralInvite("SKY").creator).toBe(true);
  expect(() => mockRedeemCode(state, "SKY")).toThrow(expect.objectContaining({ code: "code_already_referred" }));
  expect(() => mockRedeemCode(state, "OLD")).toThrow(expect.objectContaining({ code: "code_new_accounts" }));
});

test("ops decisions update the target and report without changing the signed-in creator", () => {
  const state = seedState("seeded"); state.creatorStatus = "offer";
  expect(opsCreatorsSchema.parse(mockOpsCreators()).summary.pending).toBe(1);
  expect(mockOpsCreator(state, "creator-pending", { action: "approve" }).status).toBe("approved");
  expect(opsCreatorsSchema.parse(state.opsCreators).summary.pending).toBe(0);
  expect(state.creatorStatus).toBe("offer");
  expect(mockOpsCreator(state, "creator-pending", { action: "remove" }).status).toBe("removed");
  expect(state.opsCreators?.summary.removed).toBe(1);
});
