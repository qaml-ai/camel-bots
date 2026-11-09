import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Link2Off, Lock } from "lucide-react";
import { useState, type ReactNode } from "react";
import { api, ApiError, type BotInvitation } from "@/api";
import { errorText, keys } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { Button } from "@/components/ui/button";
import { pictureColor } from "@/lib/create-flow";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";

/**
 * An editor's invite (`/join/<token>`, src/api/sharing.ts), as Discord shows a server invite: one card in the middle.
 * It works once, for the Discord username it was made for: only that person sees the bot, its owner, or whether the
 * link was used or ended; anyone else, only that it isn't theirs. A join refused in between turns the card into that
 * state.
 */
export function JoinBotPage({ token }: { token: string }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const navigate = useNavigate();
  const invitation = useQuery({ queryKey: ["bot-invites", token], queryFn: () => api.invitation(token), retry: false });
  // What a refused join found, in place of what the page loaded with.
  const [raced, setRaced] = useState<BotInvitation | null>(null);
  const join = useMutation({
    mutationFn: () => api.joinBot(token),
    onSuccess: async (sharing) => {
      await client.invalidateQueries({ queryKey: keys.bots, exact: true });
      void navigate({ to: "/bots/$botId", params: { botId: sharing.bot } });
    },
    onError: async (error) => {
      if (!(error instanceof ApiError)) return;
      if (error.status === 410) setRaced({ status: "used" });
      else if (error.status === 404) setRaced({ status: "ended" });
      else if (error.status === 403) {
        const again = await invitation.refetch();
        if (again.data && again.data.status !== "ok") setRaced(again.data);
      }
    },
  });
  // Sign out and stay: signing in again comes back to this link (RequireMe).
  const signOut = useMutation({
    mutationFn: () => api.signOut(),
    onSuccess: () => {
      client.setQueryData(keys.me, null);
      client.removeQueries({ queryKey: keys.bots });
    },
  });
  const home = () => void navigate({ to: "/" });
  const open = (botId: string) => void navigate({ to: "/bots/$botId", params: { botId } });
  const found = raced ?? invitation.data;
  const myBots = <Button variant="blurple" className={wide} onClick={home}>{t("Go to my bots")}</Button>;
  const quiet = "h-9 text-[15px] text-muted-foreground hover:text-dc-strong";
  const signOutError = signOut.isError ? <p role="alert" className="text-[13px] text-dc-red-text">{errorText(signOut.error)}</p> : null;

  let card: ReactNode;
  if (!found) {
    card = invitation.isError ? (
      <>
        <p role="alert" className="text-sm text-dc-red-text">{errorText(invitation.error)}</p>
        <Button variant="grey" className={cn(wide, "mt-6")} onClick={() => void invitation.refetch()}>{t("Try again")}</Button>
      </>
    ) : (
      <p aria-busy="true" className="py-10 text-sm text-muted-foreground">{t("Loading…")}</p>
    );
  } else if (found.status === "ok") {
    const owner = found.owner.name ?? t("Its owner");
    // As Discord's invite: the picture, who invited you, the name, close together; then what it means, then the buttons.
    card = (
      <>
        <BotPicture picture={found.bot.picture} emoji={found.bot.avatarEmoji ?? "🤖"} color={pictureColor(found.bot.avatarEmoji ?? "🤖", found.bot.avatarColor)} className="mb-4 size-20 text-[80px]" />
        <p className="mb-1 text-base text-muted-foreground">{t("{owner} invited you to help build", { owner })}</p>
        <h1 className={title}>{found.bot.name}</h1>
        <div className="mt-5 grid w-full gap-1.5 rounded-[8px] bg-card px-4 py-3 text-left text-sm text-dc-text">
          <p>{t("As an editor, you can change its code, name and picture, and publish it.")}</p>
          <p>{t("{owner} and other editors can see what you ask for.", { owner })}</p>
        </div>
        <div className="mt-5 grid w-full gap-2">
          <Button variant="blurple" className={wide} disabled={join.isPending} onClick={() => join.mutate()}>{t("Accept invite")}</Button>
          {join.isError && !raced ? <p role="alert" className="text-[13px] text-dc-red-text">{errorText(join.error)}</p> : null}
          <Button variant="text-link" className={quiet} onClick={home}>{t("No thanks")}</Button>
        </div>
      </>
    );
  } else if (found.status === "not_for_you") {
    // Who it's for stays the sender's business. Signed in as someone, going home is the way out; with no username
    // to compare, signing in again is.
    card = (
      <>
        <StateIcon><Lock className="size-7" /></StateIcon>
        <Words title={t("This invite isn't for you")}>
          {found.you ? t("It's for a different Discord account. You're signed in as @{you}.", { you: found.you })
            : t("We couldn't check your Discord account. Sign out and back in, then open this link again.")}
        </Words>
        <div className="mt-6 grid w-full gap-2">
          {found.you ? (
            <>
              {myBots}
              <Button variant="text-link" className={quiet} disabled={signOut.isPending} onClick={() => signOut.mutate()}>{t("Wrong account? Sign out")}</Button>
              {signOutError}
            </>
          ) : (
            <>
              <Button variant="blurple" className={wide} disabled={signOut.isPending} onClick={() => signOut.mutate()}>{t("Sign out")}</Button>
              {signOutError}
              <Button variant="text-link" className={quiet} onClick={home}>{t("Go to my bots")}</Button>
            </>
          )}
        </div>
      </>
    );
  } else if (found.status === "used" || found.status === "ended") {
    card = (
      <>
        <StateIcon><Link2Off className="size-7" /></StateIcon>
        <Words title={found.status === "used" ? t("This invite was already used") : t("This invite has ended")}>
          {found.status === "used" ? t("Each invite works once. Ask whoever sent it for a new one.") : t("Ask whoever sent it for a new one.")}
        </Words>
        <div className="mt-6 w-full">{myBots}</div>
      </>
    );
  } else {
    const yours = found.status === "yours";
    card = (
      <>
        <BotPicture picture={found.bot.picture} emoji={found.bot.avatarEmoji ?? "🤖"} color={pictureColor(found.bot.avatarEmoji ?? "🤖", found.bot.avatarColor)} className="mb-4 size-20 text-[80px]" />
        <Words title={yours ? t("This is your invite for @{username}", { username: found.username }) : t("You're already an editor of {name}", { name: found.bot.name })}>
          {yours ? t("Send it to them. Only they can use it.") : null}
        </Words>
        <Button variant="blurple" className={cn(wide, "mt-6")} onClick={() => open(found.bot.id)}>{t("Open {name}", { name: found.bot.name })}</Button>
      </>
    );
  }
  // Discord's invite card: 480px in the middle; on a phone, the whole screen with 16px sides.
  return (
    <main className="grid min-h-dvh place-items-center bg-background px-4 py-8 max-sm:p-0">
      <div
        aria-live="polite"
        className="grid w-full max-w-[480px] justify-items-center rounded-[12px] border border-input bg-popover px-8 py-8 text-center shadow-[0_16px_48px_rgb(0_0_0/0.6)] max-sm:min-h-dvh max-sm:max-w-none max-sm:content-center max-sm:rounded-none max-sm:border-0 max-sm:px-4 max-sm:shadow-none"
      >
        {card}
      </div>
    </main>
  );
}

const wide = "h-11 w-full text-base";
/** Every state's title, as Discord's invite and "Invite Invalid": 24px, semibold. */
const title = "text-2xl leading-[30px] font-semibold text-pretty wrap-anywhere text-dc-strong";

/** What a state without the bot shows in its place: a round icon. */
function StateIcon({ children }: { children: ReactNode }) {
  return <span aria-hidden className="mb-4 grid size-16 place-items-center rounded-full bg-secondary text-dc-subtle">{children}</span>;
}

/** A state's title, and the line under it when it has one. */
function Words({ title: words, children }: { title: string; children?: ReactNode }) {
  return (
    <>
      <h1 className={title}>{words}</h1>
      {children ? <p className="mt-2 text-[15px] text-pretty text-muted-foreground">{children}</p> : null}
    </>
  );
}
