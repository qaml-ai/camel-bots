import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Link2Off, Lock } from "lucide-react";
import { useState, type ReactNode } from "react";
import { api, ApiError, type BotInvitation } from "@/api";
import { errorText, keys } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";

/**
 * An editor's invite (`/join/<token>`, src/api/sharing.ts), as Discord shows a server invite: one card in the middle.
 * It works once, for the Discord username it was made for, so the page says who it's for, and shows the bot and its
 * owner only to that person. A join refused in between (used, ended, someone else's) turns the card into that state.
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

  let card: ReactNode;
  if (!found) {
    card = invitation.isError ? (
      <>
        <p role="alert" className="text-sm text-dc-red-text">{errorText(invitation.error)}</p>
        <Button variant="grey" className={wide} onClick={() => void invitation.refetch()}>{t("Try again")}</Button>
      </>
    ) : (
      <p aria-busy="true" className="py-10 text-sm text-muted-foreground">{t("Loading…")}</p>
    );
  } else if (found.status === "ok") {
    const owner = found.owner.name ?? t("Its owner");
    card = (
      <>
        <p className={eyebrow}>{t("You're invited to help build")}</p>
        <BotPicture emoji={found.bot.avatarEmoji ?? "🤖"} className="mt-1 size-20 bg-secondary text-[80px]" />
        <div className="grid gap-1">
          <h1 className="text-2xl leading-tight font-bold wrap-anywhere text-dc-strong">{found.bot.name}</h1>
          <p className="text-base text-muted-foreground">{t("{owner} wants you as an editor.", { owner })}</p>
        </div>
        <div className="grid w-full gap-1.5 rounded-[8px] bg-card px-4 py-3 text-left text-sm text-dc-text">
          <p>{t("You'll be able to change its code, name and picture, and publish it.")}</p>
          <p>{t("{owner} and other editors can see what you ask for.", { owner })}</p>
        </div>
        <div className="grid w-full gap-2">
          <Button variant="blurple" className={wide} disabled={join.isPending} onClick={() => join.mutate()}>{t("Accept invite")}</Button>
          {join.isError && !raced ? <p role="alert" className="text-[13px] text-dc-red-text">{errorText(join.error)}</p> : null}
          <Button variant="text-link" className="h-9 text-muted-foreground hover:text-dc-strong" onClick={home}>{t("No thanks")}</Button>
        </div>
      </>
    );
  } else if (found.status === "not_for_you") {
    card = (
      <>
        <StateIcon><Lock className="size-7" /></StateIcon>
        <Words title={t("This invite isn't for you")}>
          {found.you ? t("It's for @{username}. You're signed in as @{you}.", { username: found.username, you: found.you })
            : t("It's for @{username}. Sign out and back in, then open this link again.", { username: found.username })}
        </Words>
        {/* Most people here are strangers to it: going home is the main way out, and signing out takes a deliberate tap. */}
        <div className="grid w-full gap-2">
          {myBots}
          <Button variant="text-link" className="h-9 text-muted-foreground hover:text-dc-strong" disabled={signOut.isPending} onClick={() => signOut.mutate()}>{t("Wrong account? Sign out")}</Button>
          {signOut.isError ? <p role="alert" className="text-[13px] text-dc-red-text">{errorText(signOut.error)}</p> : null}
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
        {myBots}
      </>
    );
  } else {
    const yours = found.status === "yours";
    card = (
      <>
        <BotPicture emoji={found.bot.avatarEmoji ?? "🤖"} className="size-20 bg-secondary text-[80px]" />
        <Words title={yours ? t("This is your invite for @{username}", { username: found.username }) : t("You're already an editor of {name}", { name: found.bot.name })}>
          {yours ? t("Send it to them. Only they can use it.") : null}
        </Words>
        <Button variant="blurple" className={wide} onClick={() => open(found.bot.id)}>{t("Open {name}", { name: found.bot.name })}</Button>
      </>
    );
  }
  return (
    <main className="grid min-h-dvh place-items-center bg-background px-4 py-8">
      <div aria-live="polite" className="grid w-full max-w-[440px] justify-items-center gap-5 rounded-[12px] border border-input bg-popover px-8 py-8 text-center shadow-[0_16px_48px_rgb(0_0_0/0.6)] max-sm:px-5 max-sm:py-7">
        {card}
      </div>
    </main>
  );
}

const wide = "h-11 w-full text-[15px]";
const eyebrow = "text-xs font-bold tracking-[0.02em] text-muted-foreground uppercase";

/** What a state without the bot shows in its place: a round icon. */
function StateIcon({ children }: { children: ReactNode }) {
  return <span aria-hidden className="grid size-16 place-items-center rounded-full bg-secondary text-dc-subtle">{children}</span>;
}

/** A state's title, and the line under it when it has one. */
function Words({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="grid gap-2">
      <h1 className="text-xl leading-tight font-semibold text-pretty text-dc-strong">{title}</h1>
      {children ? <p className="text-[15px] text-pretty text-muted-foreground">{children}</p> : null}
    </div>
  );
}
