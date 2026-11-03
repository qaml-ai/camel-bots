import { useI18n as useMessageTranslation } from "@/i18n";
import { voiceChecklist } from "@shared/next-steps";
import { ExternalLink } from "lucide-react";
import type { Bot, Channel, Guild, NextSteps } from "@/api";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { HelloOffer } from "./hello-offer";
import { GuildIcon } from "./pickers";

import { T } from "@/i18n";

/**
 * It's in: in `channel`, or (null) in every channel of `guild`. The server shows with its picture, so a pick of another
 * server with a near-identical name is plain, with a way to add it to the right one (`onElsewhere`). A voice bot gets
 * what to do next in a call (`steps.voice`: its join command and name, from its code); one that needs no text channel
 * (`steps.needsChannel` false) says why it's in every channel. At a bot's first go-live, the server may offer its hello
 * (HelloOffer).
 */
export function Success({ bot, guild, channel, steps, onClose, onDashboard, onElsewhere }: {
  bot: Bot; guild: Guild; channel: Channel | null; steps?: NextSteps | undefined; onClose: () => void; onDashboard: () => void; onElsewhere?: (() => void) | undefined;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const voiceOnly = !channel && steps?.needsChannel === false;
  const checklist = steps?.voice ? voiceChecklist(steps.voice) : null;
  return (
    <div className="py-4 text-center">
      <div aria-hidden className="mx-auto text-6xl motion-safe:animate-in motion-safe:zoom-in-50 motion-safe:duration-500">🎉</div>
      <DialogTitle className="mt-4 text-2xl">
        {bot.avatarEmoji} {bot.name}  <T source={"is live in"} /> {channel ? `#${channel.name}` : voiceOnly ? guild.name : translateMessage("all channels")}
      </DialogTitle>
      <DialogDescription className="mt-2">
        {channel ? translateMessage("On {value1}. Go say hi — type / in that channel to use its commands.", { value1: guild.name })
          : voiceOnly ? translateMessage("It's a voice bot, so it needs no text channel: its commands work in every channel there.")
          : translateMessage("Of {value1}, new ones too. Go say hi — type / in any channel to use its commands.", { value1: guild.name })}
      </DialogDescription>
      <div className="mx-auto mt-4 flex w-fit max-w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-left" aria-label={translateMessage("Server: {value1}", { value1: guild.name })}>
        <GuildIcon guild={guild} className="size-8" />
        <span className="grid min-w-0">
          <b className="truncate text-sm text-dc-strong">{guild.name}</b>
          <span className="text-xs text-muted-foreground"><T source={"Server"} /></span>
        </span>
      </div>
      {checklist ? (
        <section aria-labelledby="voice-next" className="mt-4 rounded-xl border bg-muted/50 p-4 text-left text-sm">
          <h3 id="voice-next" className="font-semibold text-dc-strong"><T source={"Talk to it in a voice call"} /></h3>
          <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-muted-foreground">
            {checklist.map((step) => <li key={step}>{step}</li>)}
          </ol>
        </section>
      ) : null}
      {/* Its hello at its first go-live, when the server offers it here. */}
      <HelloOffer bot={bot} onLeave={onClose} />
      <div className="mt-6 grid gap-2">
        <Button asChild size="lg" className="gap-2 bg-[#5865f2] text-white hover:bg-[#4752c4]">
          <a href={`https://discord.com/channels/${guild.id}${channel ? `/${channel.id}` : ""}`} target="_blank" rel="noreferrer">
             <T source={"Open in Discord"} /> <ExternalLink />
          </a>
        </Button>
        <Button size="lg" variant="outline" onClick={onClose}><T source={"Back to builder"} /></Button>
        <Button variant="link" className="text-muted-foreground" onClick={onDashboard}><T source={"See its activity"} /></Button>
        {onElsewhere ? (
          <Button variant="link" className="h-auto py-0 text-xs text-muted-foreground" onClick={onElsewhere}><T source={"Wrong server? Add it to another"} /></Button>
        ) : null}
      </div>
    </div>
  );
}
