import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { api } from "@/api";
import { errorText, keys } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { T, useI18n } from "@/i18n";

/**
 * A shared bot's invite link (`/join/<token>`, src/api/sharing.ts): whose bot it is, and Join, signed in. Once in, the
 * bot's page; they work on it from their own camel-builder chat.
 */
export function JoinBotPage({ token }: { token: string }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const navigate = useNavigate();
  const invitation = useQuery({ queryKey: ["bot-invites", token], queryFn: () => api.invitation(token), retry: false });
  const join = useMutation({
    mutationFn: () => api.joinBot(token),
    onSuccess: async (sharing) => {
      await client.invalidateQueries({ queryKey: keys.bots, exact: true });
      void navigate({ to: "/bots/$botId", params: { botId: sharing.bot } });
    },
  });
  const found = invitation.data;
  return (
    <main className="grid min-h-dvh place-items-center bg-background p-4">
      <div className="grid w-full max-w-md gap-3 rounded-xl border bg-card p-5">
        {invitation.isPending ? <p aria-busy="true" className="text-sm text-muted-foreground"><T source={"Loading…"} /></p> : null}
        {invitation.isError ? <p role="alert" className="text-sm text-dc-red-text">{errorText(invitation.error)}</p> : null}
        {found && "bot" in found ? (
          <>
            <h1 className="text-lg font-semibold text-dc-strong">{t("Work on {name} with {owner}", { name: `${found.bot.avatarEmoji ?? ""} ${found.bot.name}`.trim(), owner: ("owner" in found ? found.owner.name : null) ?? t("its owner") })}</h1>
            <p className="text-sm text-muted-foreground"><T source={"You'll be able to change it, test it, publish it and add it to servers from your own camel-builder chat."} /></p>
            <p className="text-sm text-muted-foreground"><T source={"Everyone working on this bot shares one manager agent, so what you ask can show up in its notes and answers to others."} /></p>
            {join.isError ? <p role="alert" className="text-sm text-dc-red-text">{errorText(join.error)}</p> : null}
            <div>
              {found.status === "joined" || found.status === "yours" ? (
                <Button variant="blurple" onClick={() => void navigate({ to: "/bots/$botId", params: { botId: found.bot.id } })}><T source={"Open the bot"} /></Button>
              ) : (
                <Button variant="blurple" disabled={join.isPending} onClick={() => join.mutate()}><T source={"Join"} /></Button>
              )}
            </div>
          </>
        ) : null}
      </div>
    </main>
  );
}
