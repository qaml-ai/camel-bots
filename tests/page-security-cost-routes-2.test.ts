// Part 2/3 of the 30-fetch reviewShapes route benchmark split from tests/page-security-cost.test.ts.
import { registerReviewRouteCostTest } from "./page-security-cost-helpers.ts";

registerReviewRouteCostTest("security 3–8: whole 30-fetch routes spend under 100 ms CPU on names (part 2/3)", 6, 12);
