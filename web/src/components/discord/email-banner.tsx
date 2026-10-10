import { Mail, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import type { Me } from "@/api";
import { useUpdateMe } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { confirmWithDiscord, EmailDialog } from "./email-dialog";

/**
 * A small card for someone we have no email for (`emailPrompt`): confirm it with Discord (signing in again, back to the
 * same page), or, when Discord gave none, add one in the email dialog. Closing it is for good (PATCH /api/me). It floats
 * at the bottom right, like a toast, so no page has to make room for it.
 */
export function EmailBanner({ me }: { me: Me }) {
  const update = useUpdateMe();
  const [adding, setAdding] = useState(false);
  if (!me.emailPrompt) return null;
  const dismiss = () => update.mutate({ emailPromptDismissed: true }, { onError: () => toast.error("Couldn't close it. Try again.") });
  return (
    <>
      <aside
        aria-label="Email notices"
        className="fixed right-4 bottom-24 z-50 flex w-[340px] max-w-[calc(100vw-32px)] items-start gap-3 rounded-xl border border-input bg-card p-3.5 shadow-[0_8px_24px_rgb(0_0_0/0.5)] max-md:left-[84px] max-md:w-auto"
      >
        <Mail aria-hidden className="mt-0.5 size-5 flex-none text-brand" />
        <div className="grid min-w-0 flex-1 gap-2.5">
          <p className="text-sm text-dc-strong">
            Get notified when your bot needs attention: {me.emailPrompt === "discord" ? "confirm your email" : "add your email"}
          </p>
          <div className="flex flex-wrap gap-2">
            {me.emailPrompt === "discord" ? (
              <Button size="sm" variant="blurple" onClick={confirmWithDiscord}>
                Confirm with Discord
              </Button>
            ) : (
              <Button size="sm" variant="blurple" onClick={() => setAdding(true)}>
                Add email
              </Button>
            )}
          </div>
        </div>
        <button
          type="button"
          aria-label="Close"
          disabled={update.isPending}
          onClick={dismiss}
          className="-mt-1 -mr-1 grid size-7 flex-none place-items-center rounded text-muted-foreground hover:bg-white/10 hover:text-dc-text"
        >
          <X className="size-4" />
        </button>
      </aside>
      <EmailDialog me={me} open={adding} onOpenChange={setAdding} />
    </>
  );
}
