import { translate as translateText } from "@/i18n";
import { Check, Copy, Share2 } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { tellPaywall } from "@/lib/paywall";
import { REFERRAL_COPY } from "@shared/referral-copy";
import type { PaywallTrigger } from "@shared/paywall";

const copy = REFERRAL_COPY.invite;

/** A phone's share sheet is where its people already send things; a computer's isn't, so there it's the clipboard. */
const shares = () => typeof navigator.share === "function" && window.matchMedia("(pointer: coarse)").matches;

/**
 * The one button that sends on a ready invite: people share what's written for them more than a bare link, and they read
 * it as they paste it. `preview`: its words above the button, for the invites page, where there's room for them.
 */
export function InviteShare({ link, trigger, preview = false }: { link: string; trigger: PaywallTrigger; preview?: boolean }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const message = copy.message(link);
  const [share] = useState(shares);
  const send = async () => {
    try {
      if (share) await navigator.share({ text: message });
      else {
        await navigator.clipboard.writeText(message);
        setState("copied");
      }
      tellPaywall("invite", trigger);
    } catch (error) {
      // Closing the share sheet is no failure.
      if (!(error instanceof DOMException && error.name === "AbortError")) setState("failed");
    }
  };
  return (
    <div className="grid gap-2">
      {/* A copy that failed shows them too: its words say to select and copy them. */}
      {preview || state === "failed" ? (
        <p aria-label={copy.label} className="rounded-md bg-dc-field px-3 py-2 text-[13px] leading-[18px] wrap-anywhere text-dc-text">
          {message}
        </p>
      ) : null}
      <Button type="button" variant="blurple" className="w-full" onClick={() => void send()}>
        {state === "copied" ? <Check aria-hidden /> : share ? <Share2 aria-hidden /> : <Copy aria-hidden />}
        {state === "copied" ? copy.copied : share ? copy.share : copy.copy}
      </Button>
      {state === "failed" ? (
        <p role="alert" className="text-[13px] text-dc-red-text">
          {translateText(REFERRAL_COPY.copyFailed)}
        </p>
      ) : null}
    </div>
  );
}
