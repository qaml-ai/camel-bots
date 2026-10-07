// Deliberately carries no provider error, request URL, cookie, code or token.
export type SigninTokenField =
  "response" | "access_token" | "token_type" | "expires_in" | "scope";
export type SigninTokenIssue =
  | "invalid_type"
  | "invalid_value"
  | "invalid_format"
  | "too_small"
  | "too_big"
  | "invalid";
export type SigninValueType =
  | "undefined"
  | "null"
  | "array"
  | "object"
  | "string"
  | "number"
  | "boolean"
  | "other";
export type SigninFailureCategory =
  | "callback-binding"
  | "token-request"
  | "token-response"
  | "token-schema"
  | `token-schema:${SigninTokenField}:${"present" | "missing"}:${SigninValueType}:${SigninTokenIssue}`
  | "user-request"
  | "user-response"
  | "user-schema"
  | "human-account";

export class SigninProviderFailure extends Error {
  constructor(readonly category: SigninFailureCategory) {
    super("Discord sign-in could not be verified. Start again.");
  }
}

export type SigninDiagnostic = {
  event: "signin_failed";
  category: string;
  cookiePresent: boolean;
  challengeFound: boolean;
};
