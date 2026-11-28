import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import type { StartAnswer, TemplateStartCard } from "@shared/template-starts";
import { api } from "@/api";
import { errorText, useBot } from "@/api/queries";
import { useInstallOffer } from "@/pages/discord/bot/test-settings";
import { Button } from "@/components/ui/button";
import { translate as translateText } from "@/i18n";
import { picksHere } from "@/lib/errors";
import { templateAnswerMessage } from "@/lib/template-starts";

/** The opening message's words; an answered card has no action rows. */
export function TemplateStartCardBody({ card, actions }: { card: TemplateStartCard; actions?: { answers: StartAnswer[]; busy: boolean; send: (text: string) => Promise<void> } }) {
  return (
    <div className="grid gap-2 text-base leading-[1.375] break-words text-dc-text [overflow-wrap:anywhere]">
      <p className="font-semibold text-dc-strong">{card.title}</p>
      <p>{card.body}</p>
      {card.after ? <p className="text-[13px] text-muted-foreground">{card.after}</p> : null}
      <p>{card.question}</p>
      {actions ? <TemplateStartActions card={card} {...actions} /> : null}
    </div>
  );
}

export function TemplateStartActions({ card, answers, busy, send }: { card: TemplateStartCard; answers: StartAnswer[]; busy: boolean; send: (text: string) => Promise<void> }) {
  const navigate = useNavigate();
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const [problem, setProblem] = useState<string | null>(null);
  const pick = () => void navigate({ to: "/bots/$botId", params: { botId: card.bot }, search: { pick: "1" } });
  // Discord's screen publishes a bot that needs no channel: its test settings are offered first (test-settings.tsx).
  const bot = useBot(card.bot).data;
  const offer = useInstallOffer(bot);
  const install = useMutation({
    mutationFn: (testSettings: string[] = []) => api.installUrl(card.bot, undefined, testSettings.length ? testSettings : undefined),
    onSuccess: url => { window.open(url, "_blank", "noopener"); },
    onError: error => { if (picksHere(error)) pick(); },
  });
  const answer = async (message: string) => {
    if (inFlight.current || busy) return;
    inFlight.current = true;
    setSending(true);
    setProblem(null);
    try { await send(templateAnswerMessage(card.name, message)); }
    catch (error) { setProblem(errorText(error)); }
    finally { inFlight.current = false; setSending(false); }
  };
  const disabled = busy || sending || install.isPending || offer.checking;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {answers.map(option => (
          <Button key={option.id} variant="grey" size="sm" className="px-3" disabled={disabled} onClick={() => void answer(option.message)}>
            {option.label}
          </Button>
        ))}
      </div>
      <div className="mt-1 flex flex-wrap gap-2">
        <Button variant="grey" size="sm" className="px-3.5" disabled={disabled}
          onClick={() => offer.open({ title: translateText("Add {name} to Discord?", { name: bot?.name ?? card.name }), action: translateText("Add to Discord"), go: (testSettings) => install.mutateAsync(testSettings) })}>
          {translateText("Add it as it is")}
        </Button>
      </div>
      {problem || (install.isError && !picksHere(install.error)) ? <p role="alert" className="text-sm text-dc-red-text">{problem ?? errorText(install.error)}</p> : null}
      {offer.dialog}
    </>
  );
}
