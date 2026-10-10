import { useState } from "react";
import { toast } from "sonner";
import { api, type Me } from "@/api";
import { errorText, useUpdateMe } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { signInUrl } from "@/lib/sign-in";

/** Signing in with Discord again, back to this page: Discord asks for the email scope, and gives its verified email. */
export const confirmWithDiscord = () => window.location.assign(signInUrl(window.location));

/**
 * The account's email (src/api/user-email.ts): where it is, Discord's verified one in one click, or one typed and
 * confirmed by the link we email it (the fallback when Discord's isn't verified), and whether we email at all.
 */
export function EmailDialog({ me, open, onOpenChange }: { me: Me; open: boolean; onOpenChange: (open: boolean) => void }) {
  const update = useUpdateMe();
  const [typed, setTyped] = useState("");
  const [sending, setSending] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const send = async () => {
    const email = typed.trim();
    if (!email) return;
    setSending(true);
    try {
      await api.confirmEmail(email);
      setSentTo(email);
      setTyped("");
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setSending(false);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setSentTo(null);
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>Email</DialogTitle>
          <DialogDescription>
            {me.email ? (
              <>
                We email <strong className="break-all text-dc-strong">{me.email}</strong> when one of your bots needs attention.
              </>
            ) : (
              "Get an email when one of your bots needs attention, like when it goes offline."
            )}
          </DialogDescription>
        </DialogHeader>
        {me.emailSource !== "discord" ? (
          <div className="grid gap-1.5">
            <Button variant="blurple" className="justify-self-start" onClick={confirmWithDiscord}>
              Use my Discord email
            </Button>
            <p className="text-xs text-muted-foreground">You sign in with Discord again, and come back here.</p>
          </div>
        ) : null}
        <form
          className="grid gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <Label htmlFor="email-typed">{me.email ? "Use another email" : me.emailSource === "discord" ? "Or another email" : "Or type one"}</Label>
          <div className="flex gap-2">
            <Input
              id="email-typed"
              type="email"
              autoComplete="email"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              placeholder="you@example.com"
              maxLength={254}
            />
            <Button type="submit" variant="grey" disabled={sending || !typed.trim()}>
              Send link
            </Button>
          </div>
          <p role="status" className="text-xs text-muted-foreground">
            {sentTo ? `Check your inbox: we sent a link to ${sentTo}. It works for 24 hours.` : "We email it a link. It counts once you open it."}
          </p>
        </form>
        {me.email ? (
          <label className="flex items-center justify-between gap-3 text-sm">
            <span>Email me about my bots</span>
            <Switch
              checked={!me.emailOff}
              disabled={update.isPending}
              onCheckedChange={(on) =>
                update.mutate(
                  { emailOff: !on },
                  {
                    onError: () => toast.error("Couldn't change that. Try again."),
                  },
                )
              }
            />
          </label>
        ) : null}
        <DialogFooter>
          <Button variant="grey" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
