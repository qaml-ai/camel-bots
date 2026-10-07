// Deliberately carries no provider error, request URL, cookie, code or token.
export type SigninFailureCategory =
  | "callback-binding"
  | "token-request"
  | "token-response"
  | "token-schema"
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
