import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { LoaderCircle, Plug, Rocket } from "lucide-react";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import { errorText, keys, useCheck, useVersions } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { picksHere } from "@/lib/errors";
import { liveBar, liveBarSettled, type LiveBarState } from "@/lib/live-bar";
import { usePending } from "../../bot/use-publish";
import type { TestSetting } from "@shared/bot-config";
import { copiedWords, useInstallOffer, useReleaseAndCopy, useTestSettingsOffer } from "../bot/test-settings";

import { T } from "@/i18n";

/** The LiveBar of the bot the chat is about (null: none), and whether that's settled or still loading (lib/live-bar.ts). */
export function useLiveBar(bot: Bot): { bar: LiveBarState | null; settled: boolean } {
  const pending = usePending(bot);
  const versions = useVersions(bot.id);
  const check = useCheck(bot.id);
  const bar = liveBar(bot, { pending, commands: check.data?.manifest?.commands?.length ?? 0 });
  return { bar, settled: bar !== null || liveBarSettled(bot, { versions: !versions.isPending, check: !check.isPending }) };
}

/**
 * Above the message box, for the bot the chat is about, while it isn't what people get in Discord: "2 changes not live"
 * with Publish (or, never published, "isn't live yet"), then, published in no channel, Add to a channel. It stays until
 * done: the cards in the log go by as the chat moves on, and "saved but not published" was the trap nearly everyone hit.
 * `bar`: what useLiveBar says. It goes before any announcement (announcement-bar.tsx). At the first publish with
 * settings, Publish asks first which test settings go live too (test-settings.tsx), as the chat's Publish card does.
 */
export function LiveBar({ bot, bar }: { bot: Bot; bar: LiveBarState }) {
  const { t: translateMessage } = useMessageTranslation();
  const client = useQueryClient();
  const navigate = useNavigate();
  const refresh = () => {
    void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
    void client.invalidateQueries({ queryKey: keys.bots, exact: true });
    void client.invalidateQueries({ queryKey: keys.versions(bot.id) });
  };
  const releaseAndCopy = useReleaseAndCopy();
  const publish = useMutation({
    mutationFn: (copy: TestSetting[]) => releaseAndCopy(bot, copy),
    onSuccess: ({ released, copied, refused }) => {
      refresh();
      // One toast a press: a refused copy's says it was published already.
      if (refused) return;
      toast.success(translateText("@{value1} version {value2} is live{value3}", { value1: String(bot.name), value2: String(released.version), value3: String((bot.bindings.length ? translateText(" in Discord") : "")) }),
        copied ? { description: copiedWords(copied) } : undefined);
    },
    onError: (error) => toast.error(errorText(error)),
  });
  const pick = () => void navigate({ to: "/bots/$botId", params: { botId: bot.id }, search: { pick: "1" } });
  const add = useMutation({
    mutationFn: (testSettings: string[]) => api.installUrl(bot.id, undefined, testSettings.length ? testSettings : undefined),
    onSuccess: (url) => window.open(url, "_blank", "noopener"),
    onError: (error) => (picksHere(error) ? pick() : toast.error(errorText(error))),
  });
  const offer = useTestSettingsOffer(bot);
  const install = useInstallOffer(bot);
  const checking = offer.checking || install.checking;
  const busy = publish.isPending || add.isPending || checking;
  return (
    <div role="status" aria-label={translateMessage("@{value1} in Discord", { value1: bot.name })} className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-input bg-dc-embed px-3 py-1.5 text-sm">
      <span className="min-w-0 flex-1 text-dc-text">
        <strong className="font-semibold text-dc-strong">@{bot.name}</strong> {bar.text}
      </span>
      {bar.action === "publish" ? (
        <Button variant="green" size="sm" className="h-7 px-3" disabled={busy}
          onClick={() => offer.ask({ title: translateText("Publish @{name}?", { name: bot.name }), action: translateText("Publish"), run: (copy) => publish.mutateAsync(copy) })}>
          {publish.isPending || checking ? <LoaderCircle aria-hidden className="animate-spin" /> : <Rocket aria-hidden />}
           <T source={"Publish"} /></Button>
      ) : (
        <Button variant="blurple" size="sm" className="h-7 px-3" disabled={busy}
          onClick={() => (bot.app && !bot.app.oneScreenInstall ? pick() : install.open({ title: translateText("Add {name} to Discord?", { name: bot.name }), action: translateText("Add to Discord"), go: (testSettings) => add.mutateAsync(testSettings) }))}>
          {add.isPending || checking ? <LoaderCircle aria-hidden className="animate-spin" /> : <Plug aria-hidden />}
           <T source={"Add to a channel"} /></Button>
      )}
      {offer.dialog}
      {install.dialog}
    </div>
  );
}
