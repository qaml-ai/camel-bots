import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Loader2, Plug } from "lucide-react";
import type { TemplateStartCard } from "@shared/template-starts";
import { api } from "@/api";
import { errorText, keys, useBot } from "@/api/queries";
import { useInstallOffer } from "@/pages/discord/bot/test-settings";
import { Button } from "@/components/ui/button";
import { useOptionalI18n } from "@/i18n";
import { picksHere } from "@/lib/errors";

/** True on phones, tablets, or coarse-pointer touch screens where `window.open` popups are frequently blocked. */
export function isMobileInstall(): boolean {
  if (typeof window === "undefined") return false;
  const coarse = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 768px), (pointer: coarse)").matches;
  const ua = typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent ?? "");
  return coarse || ua;
}

/**
 * Open Discord's install screen reliably: same-tab on mobile (never silently blocked by Safari/Chrome popup blockers),
 * new tab on desktop with a same-tab fallback if the browser blocks the popup.
 */
export function openInstallUrl(url: string): void {
  if (typeof window === "undefined") return;
  if (isMobileInstall()) {
    window.location.assign(url);
    return;
  }
  const opened = window.open(url, "_blank", "noopener");
  if (!opened) window.location.assign(url);
}

/**
 * The opening message's words, localized in the active language.
 * When live (`actions` present), renders inside Discord's native blurple-accent embed card with a prominent primary
 * "Add to Discord" CTA; in chat history (`actions` omitted), renders cleanly as compact message copy without buttons.
 */
export function TemplateStartCardBody({ card, actions }: { card: TemplateStartCard; actions?: { busy: boolean } }) {
  const { t } = useOptionalI18n();
  const title = t(card.title, { name: card.name });
  const body = t(card.body, { name: card.name });
  const after = card.after ? t(card.after, { name: card.name }) : null;
  if (!actions) {
    return (
      <div className="grid gap-1.5 text-base leading-[1.375] break-words text-dc-text [overflow-wrap:anywhere]">
        <p className="font-semibold text-dc-strong">{title}</p>
        <p>{body}</p>
        {after ? <p className="text-[13px] text-muted-foreground">{after}</p> : null}
      </div>
    );
  }
  return (
    <div className="mt-1.5 grid max-w-[440px] gap-2 rounded-[4px] border border-l-4 border-l-brand bg-dc-embed pt-3 pr-4 pb-3.5 pl-3.5 text-[15px] leading-[1.4] break-words whitespace-normal text-dc-text [overflow-wrap:anywhere]">
      <p className="text-base font-semibold text-dc-strong">{title}</p>
      <p>{body}</p>
      {after ? <p className="text-[13px] text-muted-foreground">{after}</p> : null}
      <TemplateStartActions card={card} busy={actions.busy} />
    </div>
  );
}

export function TemplateStartActions({ card, busy }: { card: TemplateStartCard; busy: boolean }) {
  const { t } = useOptionalI18n();
  const navigate = useNavigate();
  const pick = () => void navigate({ to: "/bots/$botId", params: { botId: card.bot }, search: { pick: "1" } });
  // Discord's screen publishes a bot that needs no channel: its test settings are offered first (test-settings.tsx).
  const bot = useBot(card.bot).data;
  const canOneScreen = !bot?.app || bot.app.oneScreenInstall;
  const offer = useInstallOffer(bot);
  // Prefetch the signed Discord install link on card mount (valid 30 min) so clicking Add to Discord never awaits a
  // multi-fetch chain before navigating, avoiding mobile Safari/Chrome popup blocking.
  const prefetched = useQuery({
    queryKey: [...keys.bot(card.bot), "install-url", bot?.updatedAt ?? ""] as const,
    queryFn: () => api.installUrl(card.bot),
    enabled: canOneScreen && typeof api.installUrl === "function",
    staleTime: 10 * 60_000,
    retry: false,
  });
  const install = useMutation({
    mutationFn: (testSettings: string[] = []) => api.installUrl(card.bot, undefined, testSettings.length ? testSettings : undefined),
    onSuccess: (url) => openInstallUrl(url),
    onError: (error) => { if (picksHere(error)) pick(); },
  });
  const disabled = busy || install.isPending || offer.checking;
  const mobile = isMobileInstall();
  const directUrl = !disabled && canOneScreen && offer.readyWithoutDialog === true ? prefetched.data : undefined;
  const onInstallClick = () => {
    if (!canOneScreen || (prefetched.isError && picksHere(prefetched.error))) {
      pick();
      return;
    }
    offer.open({
      title: t("Add {name} to Discord?", { name: bot?.name ?? card.name }),
      action: t("Add to Discord"),
      go: async (testSettings) => {
        if (!testSettings.length && prefetched.data) {
          openInstallUrl(prefetched.data);
          return prefetched.data;
        }
        return install.mutateAsync(testSettings);
      },
    });
  };
  const showError = install.isError && !picksHere(install.error);
  return (
    <>
      <div className="mt-1 flex flex-wrap items-center gap-2.5">
        {directUrl ? (
          <Button asChild variant="blurple" size="default" className="h-9 px-4 font-semibold" translate="no">
            <a href={directUrl} {...(mobile ? {} : { target: "_blank", rel: "noopener noreferrer" })}>
              <Plug aria-hidden className="size-4" />
              <span>{t("Add to Discord")}</span>
            </a>
          </Button>
        ) : (
          <Button variant="blurple" size="default" className="h-9 px-4 font-semibold" disabled={disabled} translate="no" onClick={onInstallClick}>
            {install.isPending || offer.checking ? <Loader2 aria-hidden className="size-4 animate-spin" /> : <Plug aria-hidden className="size-4" />}
            <span>{t("Add to Discord")}</span>
          </Button>
        )}
      </div>
      <p className="text-[13px] text-muted-foreground">{t("Want to change anything? Just type in the chat below.")}</p>
      {showError ? <p role="alert" className="text-sm text-dc-red-text">{errorText(install.error)}</p> : null}
      {offer.dialog}
    </>
  );
}
