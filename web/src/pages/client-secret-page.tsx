import { useI18n as useMessageTranslation } from "@/i18n";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Lock } from "lucide-react";
import { api } from "@/api";
import { errorText, storeApp } from "@/api/queries";
import { ClientSecretForm } from "@/components/discord/client-secret-form";
import { Button } from "@/components/ui/button";

import { T } from "@/i18n";

/**
 * A client secret camel-builder asked for, on a page of its own (`/client-secret/<request id>`): where a link from a
 * Discord DM goes (Discord is no place to paste one). The same as the chat's card; the server answers camel-builder.
 */
export function ClientSecretPage({ requestId }: { requestId: string }) {
  const { t: translateMessage } = useMessageTranslation();
  const client = useQueryClient();
  const request = useQuery({ queryKey: ["builder", "secret-requests", requestId], queryFn: () => api.secretRequest(requestId), retry: false });
  const save = useMutation({
    mutationFn: (secret: string) => api.submitSecretRequest(requestId, secret),
    onSuccess: (answer) => {
      storeApp(client, answer.app);
      void client.invalidateQueries({ queryKey: ["builder", "secret-requests", requestId] });
    },
  });
  const asked = request.data;
  const done = save.isSuccess || asked?.state === "done";
  return (
    <main className="grid min-h-dvh place-items-center bg-background p-4">
      <div className="grid w-full max-w-md gap-3 rounded-xl border bg-card p-5">
        <h1 className="text-lg font-semibold text-dc-strong">{asked ? translateMessage("{value1}'s client secret", { value1: asked.app.name }) : translateMessage("Your app's client secret")}</h1>
        {request.isPending ? <p aria-busy="true" className="text-sm text-muted-foreground"><T source={"Loading…"} /></p> : null}
        {request.isError ? <p role="alert" className="text-sm text-dc-red-text">{errorText(request.error)}</p> : null}
        {done ? (
          <p role="status" className="flex items-start gap-1.5 text-sm text-muted-foreground">
            <Lock aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span><T source={"Saved privately: camel-builder never saw it. Add to Discord is Discord's own screen for its bot now. You can go back to Discord."} /></span>
          </p>
        ) : asked?.state === "expired" ? (
          <p role="alert" className="text-sm text-muted-foreground"><T source={"This request expired. Ask camel-builder again, or add it in the bot's Settings."} /></p>
        ) : asked ? (
          <>
            <p className="text-sm text-muted-foreground"><T source={"With it, Add to Discord is Discord's own screen for its bot. It goes straight to camel bots, never into the chat."} /></p>
            <ClientSecretForm appName={asked.app.name} oauthPortalUrl={asked.oauthPortalUrl} installRedirectUri={asked.installRedirectUri} busy={save.isPending} submitLabel="Save" onSecret={(secret) => save.mutateAsync(secret)} />
            {save.isError ? <p role="alert" className="text-sm text-dc-red-text">{errorText(save.error)}</p> : null}
          </>
        ) : null}
        <Button asChild variant="grey" size="sm" className="justify-self-start px-3.5">
          <Link to="/"><T source={"Open camel-builder"} /></Link>
        </Button>
      </div>
    </main>
  );
}
