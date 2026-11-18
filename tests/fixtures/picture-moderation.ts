import type { PictureModeration } from "../../src/runtime/picture-scan.ts";

export const pictureModeration = (overrides: Partial<PictureModeration> = {}): PictureModeration => ({
  id: "mod_test_picture", model: "image-moderation-test", flagged: false,
  categories: { sexual: false, "sexual/minors": false, violence: false },
  category_scores: { sexual: 0.01, "sexual/minors": 0, violence: 0.02 },
  category_applied_input_types: { sexual: ["image"], "sexual/minors": [], violence: ["image"] },
  ...overrides,
});
