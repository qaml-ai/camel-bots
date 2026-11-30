import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Lock } from "lucide-react";
import { useState } from "react";
import { api, ApiError, type DiscordApp } from "@/api";
import { errorText, keys, storeApp, useApps, useMe } from "@/api/queries";
import { OwnAppPlanNote } from "@/components/discord/own-app-plan";
import { LiveAppChecks, NewAppSteps } from "@/components/discord/own-app-setup";
import { TokenField } from "@/components/discord/token-field";
import { Button } from "@/components/ui/button";
import { setupFailed } from "@/lib/app-setup";
import { ownAppLimit } from "@/lib/own-app-room";

import { T } from "@/i18n";

/**
 * A bot token camel-builder asked for (request_bot_token), on a page of its own (`/connect/<request id>`): where a link
 * from a Discord DM goes (Discord is no place to paste one). The same as the chat's token card; the server answers
 * camel-builder, and when it can't, the chat's card offers Tell camel-builder. A new app with no room for it on their plan:
 * the plan it comes with, and See plans, instead of the steps.
 */
export function TokenRequestPage({ requestId }: { requestId: string }) {
  const { t: translateMessage } = useMessageTranslation();
  const client = useQueryClient();
  const request = useQuery({ queryKey: ["builder", "token-requests", requestId], queryFn: () => api.tokenRequest(requestId), retry: false });
  const [connected, setConnected] = useState<{ app: DiscordApp; codeGrant: boolean; answered: boolean } | null>(null);
  const asked = request.data;
  const replace = asked?.purpose === "replace";
  const me = useMe().data;
  const apps = useApps(false).data;
  const planFull = asked?.purpose === "connect" ? ownAppLimit(me, apps) : null;
  const title = replace ? translateText("New token for {value1}", { value1: String(asked.app?.name ?? "your Discord app") }) : asked?.bot ? translateText("Connect {value1}'s Discord app", { value1: String(asked.bot.name) }) : "Connect your Discord app";
  return (
    <main className="grid min-h-dvh place-items-center bg-background p-4">
      <div className="grid w-full max-w-md gap-3 rounded-xl border bg-card p-5">
        <h1 className="text-lg font-semibold text-dc-strong">{translateMessage(title)}</h1>
        {request.isPending ? <p aria-busy="true" className="text-sm text-muted-foreground"><T source={"Loading…"} /></p> : null}
        {request.isError ? <p role="alert" className="text-sm text-dc-red-text">{requestError(request.error)}</p> : null}
        {connected ? (
          <>
            <p className="font-semibold text-dc-strong"><T source={"Connected:"} /> {connected.app.name}</p>
            <p role="status" className="flex items-start gap-1.5 text-sm text-muted-foreground">
              <Lock aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span>
                 <T source={"Token saved privately. camel-builder never saw it. Keep it private: don't reset it again or paste it anywhere else, or Discord turns it off."} />{" "}
                {connected.answered ? translateMessage("You can go back to Discord.") : translateMessage("camel-builder didn't hear it yet. Open camel-builder and click Tell camel-builder.")}
              </span>
            </p>
            {!replace ? <LiveAppChecks app={connected.app} codeGrant={connected.codeGrant} /> : null}
          </>
        ) : asked?.state === "done" ? (
          <p role="status" className="text-sm text-muted-foreground"><T source={"A token was added for this already. You can go back to Discord."} /></p>
        ) : asked?.state === "expired" ? (
          <p role="alert" className="text-sm text-muted-foreground"><T source={"This request expired. Ask camel-builder again."} /></p>
        ) : asked && planFull ? (
          <OwnAppPlanNote limit={planFull} placement="token_request" />
        ) : asked ? (
          <>
            {!replace ? <NewAppSteps /> : null}
            <TokenField
              submitLabel="Connect"
              autoFocus
              appId={asked.app?.id}
              onToken={async (token) => {
                const check = await api.checkAppToken(token).catch(setupFailed);
                const done = await api.submitTokenRequest(requestId, token).catch((error: unknown) => {
                  // Closed meanwhile (a token went in elsewhere, or it expired): read it again, so the page says so.
                  if (error instanceof ApiError && error.status === 409) void client.invalidateQueries({ queryKey: ["builder", "token-requests", requestId] });
                  return setupFailed(error);
                });
                storeApp(client, done.app);
                void client.invalidateQueries({ queryKey: keys.apps });
                void client.invalidateQueries({ queryKey: ["builder", "token-requests", requestId] });
                setConnected({ app: done.app, codeGrant: check.requiresCodeGrant, answered: done.answered });
              }}
            />
          </>
        ) : null}
        <Button asChild variant="grey" size="sm" className="justify-self-start px-3.5">
          <Link to="/"><T source={"Open camel-builder"} /></Link>
        </Button>
      </div>
    </main>
  );
}

/** Why the request didn't load. Not found is most often a browser signed in to another Discord account than the DM's. */
function requestError(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) return translateText("This request isn't on this account. Sign in with the Discord account you talk to camelBot from, or ask camel-builder again.");
  return errorText(error);
}
