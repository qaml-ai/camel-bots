import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Check, ExternalLink } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { api, type Bot, type HelloAction, type HelloDraft } from "@/api";
import { errorText, keys, useHello } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { HELLO_ASK } from "@shared/hello";
import { buildInChat } from "@/pages/discord/chat/chat-store";

import { T } from "@/i18n";

/**
 * A bot's hello at its first go-live (src/api/first-users.ts), on the "added to Discord" screen: the bot offers to say
 * hi where it was added, in its own name, so the server knows it's there. Post it posts it now; Copy it copies the words
 * to post them yourself; Not now closes it. Each is kept on the server, once. Ask camel-builder opens the chat with the
 * box filled, to change the words or the channel. Shown only when the server offers it here (its test arm, not offered
 * in camel-builder's chat, not answered yet).
 */
export function HelloOffer({ bot, onLeave }: { bot: Bot; onLeave: () => void }) {
  const offer = useHello(bot.id).data;
  return offer ? <Offer bot={bot} offer={offer} onLeave={onLeave} /> : null;
}

function Offer({ bot, offer, onLeave }: { bot: Bot; offer: HelloDraft; onLeave: () => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const id = useId();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [done, setDone] = useState<{ posted: string } | "copied" | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const told = useRef(new Set<HelloAction>());
  const tell = (action: HelloAction) => {
    if (told.current.has(action)) return;
    told.current.add(action);
    void api.helloAction(bot.id, action).catch(() => {});
  };
  useEffect(() => tell("shown"), []); // eslint-disable-line react-hooks/exhaustive-deps
  // Answered: the server offers it no more.
  const answered = () => client.setQueryData(keys.hello(bot.id), null);
  const post = useMutation({
    mutationFn: () => api.helloAction(bot.id, "post"),
    onSuccess: (url) => setDone({ posted: url ?? translateText("https://discord.com/channels/{value1}/{value2}", { value1: String(offer.guild.id), value2: String(offer.channel.id) }) }),
  });
  const copy = () =>
    void navigator.clipboard.writeText(offer.text).then(
      () => {
        tell("copied");
        setDone("copied");
      },
      () => setCopyFailed(true),
    );
  const notNow = () => {
    tell("dismissed");
    answered();
  };
  const ask = () => {
    buildInChat({ id: bot.id, name: bot.name }, HELLO_ASK);
    onLeave();
    void navigate({ to: "/" });
  };

  if (done)
    return (
      <p role="status" className="mt-4 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
        <Check aria-hidden className="size-4 text-dc-green-text" />
        {done === "copied" ? (
          translateMessage("Copied. Paste it in #{value1}.", { value1: offer.channel.name })
        ) : (
          <>
            {translateMessage("{value1} said hi in #{value2}.", { value1: bot.name, value2: offer.channel.name })}
            <a href={done.posted} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-dc-link hover:underline">
               <T source={"See it in Discord"} /> <ExternalLink aria-hidden className="size-3.5" />
            </a>
          </>
        )}
      </p>
    );
  return (
    <section aria-labelledby={id} className="mt-4 grid gap-3 rounded-xl border bg-muted/50 p-4 text-left text-sm">
      <div className="grid gap-1">
        <h3 id={id} className="font-semibold text-dc-strong">
           <T source={"Want"} /> {bot.name}  <T source={"to say hi so your group knows it's there?"} /> </h3>
        <p className="text-muted-foreground">
           <T source={"It would post this in #"} />{offer.channel.name}.{" "}
          {/* A link in a sentence has no room for a ring: focus underlines it (docs/discord-ui.md). */}
          <Button variant="link" className="h-auto p-0 align-baseline text-sm text-dc-link focus-visible:underline focus-visible:outline-none" onClick={ask}>
             <T source={"Ask camel-builder"} /> </Button>{" "}
           <T source={"to change the words or the channel."} /> </p>
      </div>
      <blockquote className="border-l-4 border-dc-faint py-0.5 pl-3 whitespace-pre-wrap text-dc-text">{offer.text}</blockquote>
      {post.error ? (
        <p role="alert" className="text-dc-red-text">
          {errorText(post.error)}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="green" size="sm" className="px-3.5" disabled={post.isPending} onClick={() => post.mutate()}>
          {post.isPending ? translateMessage("Posting…") : translateMessage("Post it")}
        </Button>
        <Button variant="grey" size="sm" className="px-3.5" disabled={post.isPending} onClick={copy}>
          {copyFailed ? translateMessage("Select it and copy") : translateMessage("Copy it")}
        </Button>
        <Button variant="grey" size="sm" className="px-3.5" disabled={post.isPending} onClick={notNow}>
           <T source={"Not now"} /> </Button>
      </div>
    </section>
  );
}
