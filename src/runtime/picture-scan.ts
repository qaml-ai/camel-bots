import type { CamelRun } from "../app/camelrun.ts";
import { pictureType } from "./picture.ts";

// Deliberately well under OpenAI's own flagging line so "sexual of any kind" also covers minors in practice.
// sexual/minors is text-only and scores 0 on images; never read it as having checked an image.
export const PICTURE_SEXUAL_MAX = 0.2;
export type PictureCheck = (bytes: Uint8Array) => Promise<"ok" | "refused" | "unavailable">;
export type PictureModeration = {
  id: string; model: string; flagged: boolean;
  categories: Record<string, boolean> & { sexual: boolean };
  category_scores: Record<string, number> & { sexual: number };
  category_applied_input_types: Record<string, string[]> & { sexual: string[] };
};
export type PictureScan = { status: "unavailable"; timeoutMs?: number } | { status: "ok" | "refused"; moderation: PictureModeration };

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
function validModeration(value: unknown): value is PictureModeration {
  return object(value) && typeof value.id === "string" && !!value.id.trim()
    && typeof value.model === "string" && !!value.model.trim() && typeof value.flagged === "boolean"
    && object(value.categories) && typeof value.categories.sexual === "boolean"
    && Object.values(value.categories).every(flag => typeof flag === "boolean")
    && object(value.category_scores) && typeof value.category_scores.sexual === "number"
    && Object.values(value.category_scores).every(score => typeof score === "number" && Number.isFinite(score) && score >= 0 && score <= 1)
    && object(value.category_applied_input_types)
    && Object.values(value.category_applied_input_types).every(types => Array.isArray(types) && types.every(type => typeof type === "string"))
    && Array.isArray(value.category_applied_input_types.sexual) && value.category_applied_input_types.sexual.includes("image");
}

/** No configured client, incomplete coverage or a failed request can authorize storing a picture. */
export class PictureScanner {
  private readonly camelRun?: Pick<CamelRun, "moderateImage">;
  private readonly timeoutMs: number;
  private readonly types: readonly ("image/jpeg" | "image/png")[];
  /** A shorter deadline lets tests exercise the same abort path. */
  constructor(camelRun?: Pick<CamelRun, "moderateImage">, timeoutMs = 5_000, types: readonly ("image/jpeg" | "image/png")[] = ["image/jpeg"]) {
    this.camelRun = camelRun; this.timeoutMs = timeoutMs; this.types = types;
  }

  async checkPicture(bytes: Uint8Array): ReturnType<PictureCheck> {
    return (await this.checkPictureDetails(bytes)).status;
  }

  async checkPictureDetails(bytes: Uint8Array): Promise<PictureScan> {
    const type = pictureType(bytes);
    const contentType = this.types.find(allowed => allowed === type);
    if (!this.camelRun || !contentType) return { status: "unavailable" };
    let signal: AbortSignal | undefined, stop: (() => void) | undefined;
    try {
      signal = AbortSignal.timeout(this.timeoutMs);
      const deadline = new Promise<null>(resolve => {
        stop = () => resolve(null);
        signal!.addEventListener("abort", stop, { once: true });
      });
      const moderation = await Promise.race([this.camelRun.moderateImage(bytes, contentType, signal), deadline]);
      if (signal.aborted) return { status: "unavailable", timeoutMs: this.timeoutMs };
      if (!validModeration(moderation)) return { status: "unavailable" };
      // Other categories (and the aggregate flag) are recorded, but do not decide this policy.
      return { status: moderation.categories.sexual || moderation.category_scores.sexual >= PICTURE_SEXUAL_MAX ? "refused" : "ok", moderation };
    } catch { return { status: "unavailable", ...(signal?.aborted ? { timeoutMs: this.timeoutMs } : {}) }; }
    finally { if (stop) signal?.removeEventListener("abort", stop); }
  }
}
