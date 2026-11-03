import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { Loader2, Play, Square } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import { errorText, useUpdateBot } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { BOT_VOICES, VOICE_PREVIEW_LIMITS, botVoice, previewLine, type BotVoice } from "@shared/voices";

import { T } from "@/i18n";

const PREVIEW_LINE_MAX = VOICE_PREVIEW_LIMITS.textChars;

/** One preview at a time: which voice is loading or playing. */
type Playing = { voice: string; state: "loading" | "playing" } | null;

/**
 * Its voice in voice calls (Settings → Voice): the voices of @shared/voices, each with Play, which says a line (the one
 * typed, else one with its name) through camelRun in the same OpenAI voice a call speaks in. Picking one saves it, as
 * the picture does. Its code's ctx.voice.join({ voice }) still wins.
 */
export function VoiceRow({ bot }: { bot: Bot }) {
  const { t: translateMessage } = useMessageTranslation();
  const update = useUpdateBot(bot.id);
  const lineId = useId();
  const [line, setLine] = useState("");
  const [playing, setPlaying] = useState<Playing>(null);
  const audio = useRef<{ element: HTMLAudioElement; url: string } | null>(null);
  // Each Play click's own number: an answer that comes after another click (or Stop) isn't played.
  const asked = useRef(0);
  const current = botVoice(bot.voice) ?? BOT_VOICES[0];

  const stop = () => {
    asked.current++;
    if (audio.current) {
      audio.current.element.pause();
      URL.revokeObjectURL(audio.current.url);
      audio.current = null;
    }
    setPlaying(null);
  };
  useEffect(() => stop, []);

  const play = async (voice: BotVoice) => {
    if (playing?.voice === voice.id) return stop();
    stop();
    const mine = ++asked.current;
    setPlaying({ voice: voice.id, state: "loading" });
    try {
      const blob = await api.previewVoice(bot.id, voice.id, line.trim() || undefined);
      if (mine !== asked.current) return;
      const url = URL.createObjectURL(blob);
      const element = new Audio(url);
      audio.current = { element, url };
      element.onended = () => mine === asked.current && stop();
      await element.play();
      if (mine === asked.current) setPlaying({ voice: voice.id, state: "playing" });
    } catch (error) {
      if (mine !== asked.current) return;
      stop();
      toast.error(errorText(error), { id: `voice-preview-${bot.id}` });
    }
  };

  const choose = (voice: BotVoice) => {
    if (voice.id === bot.voice) return;
    update.mutate({ voice: voice.id }, { onSuccess: () => toast.success(translateText("{value1} speaks as {value2} now", { value1: String(bot.name), value2: String(voice.name) }), { id: `voice-${bot.id}` }) });
  };

  if (bot.voiceCharacter) {
    const character = bot.voiceCharacter;
    return (
      <div className="flex flex-col gap-3 border-t px-4 py-3.5 first:border-t-0">
        <b className="text-sm font-semibold text-dc-strong"><T source={"Voice"} /></b>
        <span className="text-[13px] text-muted-foreground">
          {character.provider ?? translateMessage("openai")} · {character.name ?? character.id}
        </span>
        {character.previewUrl ? (
          <audio controls preload="none" src={character.previewUrl} aria-label={translateMessage("Preview {value1}", { value1: character.name ?? character.id })} className="max-w-full" />
        ) : null}
        <span className="text-[13px] text-muted-foreground"><T source={"Ask the builder to change this character voice. It takes effect on the next call."} /></span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 border-t px-4 py-3.5 first:border-t-0">
      <div className="grid min-w-0 gap-0.5 text-sm">
        <b className="font-semibold text-dc-strong"><T source={"Voice"} /></b>
        <span className="text-[13px] text-muted-foreground">
           <T source={"How it sounds when it talks in voice calls:"} /> {current.name}, {current.description.toLowerCase()}<T source={". Press play to hear one; pick one to use it. Its code can still ask for another."} /> </span>
      </div>
      <div role="radiogroup" aria-label={translateMessage("{value1}'s voice", { value1: bot.name })} className="grid gap-2 sm:grid-cols-2">
        {BOT_VOICES.map((voice) => {
          const chosen = voice.id === current.id;
          const state = playing?.voice === voice.id ? playing.state : null;
          return (
            <div
              key={voice.id}
              className={cn("flex min-w-0 items-center gap-2 rounded-lg border p-1.5 pl-3 transition-colors", chosen ? "border-brand bg-brand/10" : "border-input hover:bg-accent/40")}
            >
              <button
                type="button"
                role="radio"
                aria-checked={chosen}
                disabled={update.isPending}
                onClick={() => choose(voice)}
                className="flex min-w-0 flex-1 items-center gap-2.5 rounded-sm py-1 text-left focus-visible:outline-2 focus-visible:outline-ring"
              >
                <span aria-hidden className={cn("grid size-4 flex-none place-items-center rounded-full border-2", chosen ? "border-brand" : "border-muted-foreground/60")}>
                  {chosen ? <span className="size-2 rounded-full bg-brand" /> : null}
                </span>
                <span className="grid min-w-0">
                  <span className="truncate text-sm font-semibold text-dc-strong">{voice.name}</span>
                  <span className="truncate text-[13px] text-muted-foreground">{voice.description}</span>
                </span>
              </button>
              <Button
                variant="ghost"
                size="icon-sm"
                className="flex-none text-muted-foreground"
                aria-label={state ? translateMessage("Stop {value1}", { value1: voice.name }) : translateMessage("Play {value1}", { value1: voice.name })}
                aria-pressed={!!state}
                onClick={() => void play(voice)}
              >
                {state === "loading" ? <Loader2 className="animate-spin" /> : state === "playing" ? <Square className="fill-current" /> : <Play className="fill-current" />}
              </Button>
            </div>
          );
        })}
      </div>
      <div className="grid gap-1">
        <label htmlFor={lineId} className="text-[13px] text-muted-foreground">
           <T source={"What the preview says (optional)"} /> </label>
        <div className="flex items-center gap-2">
          <input
            id={lineId}
            value={line}
            maxLength={PREVIEW_LINE_MAX}
            autoComplete="off"
            placeholder={previewLine(bot.name)}
            onChange={(event) => setLine(event.target.value)}
            className="h-8 w-full min-w-0 rounded-md border border-input bg-dc-field px-2.5 text-sm text-dc-strong outline-none placeholder:text-dc-faint focus:border-brand"
          />
          {line.length > PREVIEW_LINE_MAX - 30 ? (
            <span className="flex-none text-xs text-muted-foreground tabular-nums" aria-live="polite">
              {line.length}/{PREVIEW_LINE_MAX}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
