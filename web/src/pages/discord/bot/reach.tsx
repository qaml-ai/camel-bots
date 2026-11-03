import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import { errorText, keys, storeApp, storeBot, useApp, useCheck, useReach } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { channelLabel, listed, reachProblem } from "@/lib/reach-problem";
import { Notice, small } from "./problems";

import { T } from "@/i18n";

/**
 * A voice bot whose app lacks Connect or Speak in one of its servers (Grant, on Discord's screen), on either app; and
 * why its own app's bot misses messages while its slash commands still work (`reachProblem`), with the fix, when
 * nothing `botProblem` names is wrong: a channel its app's role can't see or post in (fixed in Discord: Check again),
 * and for code that reads messages, one its owner wrote in that it isn't added to (Add it there), or Message Content
 * off (Turn it on). With `settingsOpen`, Message Content is left to Settings' Discord app row, so it shows once.
 */
export function ReachNotice({ bot, settingsOpen = false }: { bot: Bot; settingsOpen?: boolean }) {
  const { t: translateMessage } = useMessageTranslation();
  const client = useQueryClient();
  const own = bot.app?.status === "ready" ? bot.app : null;
  // Own apps' channels, and any released bot's voice permissions (a voice bot on camel's app too).
  const reach = useReach(bot.id, !!own || bot.releasedVersion !== null);
  const app = useApp(own?.id ?? null);
  const contentOff = !!own && app.data?.messageContent === false && !settingsOpen;
  // Only then is the draft's check needed: whether its code reads messages.
  const check = useCheck(bot.id, contentOff || !!reach.data?.unheard.length);
  const add = useMutation({
    mutationFn: (channel: { guildId: string; id: string }) => api.bind(bot.id, channel.guildId, channel.id),
    onSuccess: (fresh) => {
      storeBot(client, fresh);
      void client.invalidateQueries({ queryKey: keys.reach(bot.id) });
      toast.success(translateText("{value1} hears that channel now", { value1: String(fresh.name) }));
    },
    onError: (error) => toast.error(errorText(error)),
  });
  const content = useMutation({
    mutationFn: () => api.enableMessageContent(own!.id),
    onSuccess: (fresh) => {
      storeApp(client, fresh);
      toast.success(translateText("Message Content is on for {value1}", { value1: String(fresh.name) }));
    },
    onError: (error) => toast.error(errorText(error)),
  });
  const problem = reachProblem(reach.data, { reads: !!own && (check.data?.handlers?.includes("message") ?? false), contentOff });
  if (!problem) return null;

  if (problem.kind === "voice") {
    const app = own?.name ?? "camel's app";
    const where = problem.guild.name ?? "one of its servers";
    return (
      <Notice text={translateMessage("{value1} lacks {value2} in {value3}, so {value4} can't {value5}. Someone who manages {value6} grants it on Discord's screen.", { value1: app, value2: listed(problem.missing), value3: where, value4: bot.name, value5: problem.missing.includes("Connect") ? "join its voice channels" : "talk in its voice channels", value6: where })}>
        <Button variant="blurple" className={small} asChild>
          <a href={problem.grantUrl} target="_blank" rel="noopener noreferrer">
             <T source={"Grant"} /> {listed(problem.missing)}
          </a>
        </Button>
        <Button variant="grey" className={small} disabled={reach.isFetching} onClick={() => void reach.refetch()}>
           <T source={"Check again"} /> </Button>
      </Notice>
    );
  }
  if (!own) return null;

  if (problem.kind === "blocked") {
    const where = channelLabel(problem.channel.name);
    const sees = !problem.missing.includes("View Channel");
    return (
      <Notice
        text={
          `${sees ? translateText("{value1}'s role lacks {value2} in {value3}, so {value4} can't answer there", { value1: String(own.name), value2: String(listed(problem.missing)), value3: String(where), value4: String(bot.name) }) : translateText("{value1}'s role can't see {value2}, so {value3} hears nothing there", { value1: String(own.name), value2: String(where), value3: String(bot.name) })}` +
          translateText(" (its slash commands still work). In Discord, open {value1}'s settings, then Permissions, and allow {value2} for {value3}.", { value1: String(where), value2: String(listed(problem.missing)), value3: String(own.name) })
        }
      >
        <Button variant="grey" className={small} disabled={reach.isFetching} onClick={() => void reach.refetch()}>
           <T source={"Check again"} /> </Button>
      </Notice>
    );
  }
  if (problem.kind === "unheard") {
    const where = channelLabel(problem.channel.name);
    return (
      <Notice text={translateMessage("You wrote in {value1}, but {value2} isn't added there, so it only hears messages there that mention it.", { value1: where, value2: bot.name })}>
        <Button variant="blurple" className={small} disabled={add.isPending} onClick={() => add.mutate({ guildId: problem.channel.guildId, id: problem.channel.id })}>
           <T source={"Add to"} /> {where}
        </Button>
      </Notice>
    );
  }
  return (
    <Notice
      icon="info"
      text={translateMessage("{value1} can only read messages that mention it, reply to it, or are DMs. Discord's Message Content setting lets it read every message in its channels.", { value1: own.name })}
    >
      <Button variant="grey" className={small} disabled={content.isPending} onClick={() => content.mutate()}>
         <T source={"Turn it on"} /> </Button>
    </Notice>
  );
}
