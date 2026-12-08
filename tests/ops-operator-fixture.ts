/**
 * `OpsApiConfig.operator` for tests of the operator API's writes: the bearer `token` stands in for a team operator's
 * ops OAuth sign-in (production checks a real OAuth grant: src/ops/api.ts `oauthOperator`).
 */
export const tokenOperator = (token: string, operator = "770000000000000001") =>
  async (authorization: string | null): Promise<string | null> => authorization === `Bearer ${token}` ? operator : null;
