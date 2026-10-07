// Fixed diagnostic vocabulary; never expose provider messages or parameter data.
export type ReceiptStage =
  "parameter-read" | "receipt-validation" | "receiver-preflight";
const codes = new Set([
  "AccessDenied",
  "AccessDeniedException",
  "ParameterNotFound",
  "InvalidKeyId",
  "ExpiredToken",
  "ExpiredTokenException",
  "CredentialsProviderError",
  "AbortError",
  "TimeoutError",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ENOTFOUND",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "RECEIPT_REFUSED",
  "RECEIPT_DEADLINE",
]);
export class LaunchReceiptError extends Error {
  constructor(
    readonly stage: ReceiptStage,
    readonly code: string,
  ) {
    super("Selected private receipt refused");
    this.name = "LaunchReceiptError";
    this.code = codes.has(code) ? code : "RECEIPT_REFUSED";
  }
}
export function receiptError(stage: ReceiptStage, error: unknown) {
  if (error instanceof LaunchReceiptError) return error;
  const e = error as { name?: unknown; code?: unknown } | null;
  const candidate = [e?.name, e?.code].find(
    (v) => typeof v === "string" && codes.has(v),
  );
  return new LaunchReceiptError(
    stage,
    typeof candidate === "string" ? candidate : "RECEIPT_REFUSED",
  );
}
export function receiptDiagnostic(error: unknown) {
  const safe = receiptError("receiver-preflight", error);
  return `Selected private SDK receiver refused [${safe.stage}:${safe.code}]; no credential values displayed.`;
}
