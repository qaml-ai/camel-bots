import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { LoaderCircle, Plug, Rocket } from "lucide-react";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import { errorText, keys, useCheck } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { picksHere } from "@/lib/errors";
import { liveBar } from "@/lib/live-bar";
import { usePending } from "../../bot/use-publish";

/**
 * Above the message box, for the bot the chat is about, while it isn't what people get in Discord: "2 changes not live"
 * with Publish (or, never published, "isn't live yet"), then, published in no channel, Add to a channel. It stays until
 * done: the cards in the log go by as the chat moves on, and "saved but not published" was the trap nearly everyone hit.
 */
export function LiveBar({ bot }: { bot: Bot }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const pending = usePending(bot);
  const commands = useCheck(bot.id).data?.manifest?.commands?.length ?? 0;
  const bar = liveBar(bot, { pending, commands });
  const refresh = () => {
    void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
    void client.invalidateQueries({ queryKey: keys.bots, exact: true });
    void client.invalidateQueries({ queryKey: keys.versions(bot.id) });
  };
  const publish = useMutation({
    mutationFn: () => api.release(bot.id),
    onSuccess: (released) => {
      refresh();
      toast.success(`@${bot.name} version ${released.version} is live${bot.bindings.length ? " in Discord" : ""}`);
    },
    onError: (error) => toast.error(errorText(error)),
  });
  const pick = () => void navigate({ to: "/bots/$botId", params: { botId: bot.id }, search: { pick: "1" } });
  const add = useMutation({
    mutationFn: () => api.installUrl(bot.id),
    onSuccess: (url) => window.open(url, "_blank", "noopener"),
    onError: (error) => (picksHere(error) ? pick() : toast.error(errorText(error))),
  });
  if (!bar) return null;
  const busy = publish.isPending || add.isPending;
  return (
    <div role="status" aria-label={`@${bot.name} in Discord`} className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-input bg-dc-embed px-3 py-1.5 text-sm">
      <span className="min-w-0 flex-1 text-dc-text">
        <strong className="font-semibold text-dc-strong">@{bot.name}</strong> {bar.text}
      </span>
      {bar.action === "publish" ? (
        <Button variant="green" size="sm" className="h-7 px-3" disabled={busy} onClick={() => publish.mutate()}>
          {publish.isPending ? <LoaderCircle aria-hidden className="animate-spin" /> : <Rocket aria-hidden />}
          Publish
        </Button>
      ) : (
        <Button variant="blurple" size="sm" className="h-7 px-3" disabled={busy} onClick={() => (bot.app && !bot.app.oneScreenInstall ? pick() : add.mutate())}>
          {add.isPending ? <LoaderCircle aria-hidden className="animate-spin" /> : <Plug aria-hidden />}
          Add to a channel
        </Button>
      )}
    </div>
  );
}
