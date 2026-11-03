import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type Bot } from "@/api";
import { errorText, keys, useBots } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { startTemplate } from "@/lib/template-starts";
import { startIdea } from "@/lib/idea";
import { startInChat } from "../chat/chat-store";

import { T } from "@/i18n";

/**
 * `/new?idea=<id>`: a new bot from an idea's link (`lib/idea.ts`). Its bot is made once, then the chat opens on it
 * while camel-builder starts on the idea, as after the create flow's Create. Should it fail, it says so, with the
 * create flow to start by hand.
 */
export function StartFromIdea({ idea }: { idea: string }) {
  return <StartFromLink id={idea} kind="idea" />;
}

export function StartFromLink({ id: idea, kind }: { id: string; kind: "idea" | "template" }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const bots = useBots();
  const [failed, setFailed] = useState<string | null>(null);
  // Once per idea, even when React runs effects twice.
  const started = useRef<string | null>(null);
  const ready = !!bots.data || bots.errorUpdateCount > 0;

  useEffect(() => {
    if (!ready || started.current === idea) return;
    started.current = idea;
    (kind === "template" ? startTemplate : startIdea)(api, idea, bots.data ?? [])
      .then(async ({ bot }) => {
        client.setQueryData(keys.bot(bot.id), bot);
        startInChat({ id: bot.id, name: bot.name });
        if (kind === "template") await client.invalidateQueries({ queryKey: ["builder"], exact: true });
        await navigate({ to: "/", replace: true });
        client.setQueryData<Bot[]>(keys.bots, (list) => list && [bot, ...list.filter((other) => other.id !== bot.id)]);
        void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      })
      .catch((error) => setFailed(errorText(error)));
  }, [ready, idea, kind, bots.data, client, navigate]);

  if (failed)
    return (
      <main className="grid min-h-dvh place-items-center p-6 text-center">
        <div className="max-w-sm">
          <h1 className="text-lg font-semibold text-dc-strong"><T source={"We couldn't start your bot"} /></h1>
          <p role="alert" className="mt-2 text-sm text-muted-foreground">{failed}</p>
          <Button asChild className="mt-4" variant="blurple" size="sm">
            <Link to="/new" search={{}}><T source={"Make a bot"} /></Link>
          </Button>
        </div>
      </main>
    );
  return (
    <main className="grid min-h-dvh place-items-center p-6" aria-busy="true">
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
         <T source={"Making your bot…"} /></p>
    </main>
  );
}
