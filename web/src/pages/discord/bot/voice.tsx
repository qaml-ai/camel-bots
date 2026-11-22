import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { Loader2, Play, Square } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import { errorText, useUpdateBot } from "@/api/queries";
import { fieldLabel, RadioGroup } from "@/components/discord/controls";
import { Button } from "@/components/ui/button";
import { BOT_VOICES, VOICE_PREVIEW_LIMITS, botVoice, previewLine, type BotVoice } from "@shared/voices";
import { small } from "./problems";

import { T, useI18n } from "@/i18n";

const PREVIEW_LINE_MAX = VOICE_PREVIEW_LIMITS.textChars;
/** A pick is saved once the arrows stop on one for this long: arrowing through the voices saves the last only. */
const SAVE_AFTER = 400;

/** One preview at a time: which voice (or released character) is loading or playing. */
type Playing = { voice: string; state: "loading" | "playing" } | null;

/**
 * Its voice in voice calls (Settings → Voice): the voices of @shared/voices, each with Play, which says a line (the one
 * typed, else one with its name) through camelRun in the same OpenAI voice a call speaks in. Picking one saves it, as
 * the picture does: the dot moves at once, and the save goes once the picks stop (`SAVE_AFTER`). Its code's ctx.voice.join({ voice }) still wins. A released character voice shows instead, with
 * its own sample to play.
 */
export function VoiceRow({ bot }: { bot: Bot }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const update = useUpdateBot(bot.id);
  // The voice picked and not saved yet: the dot follows it at once; it's let go once its save has settled.
  const [picked, setPicked] = useState<string | null>(null);
  const waiting = useRef<{ timer: number; voice: BotVoice } | null>(null);
  // What is saved, for a save that waits (the bot may change meanwhile).
  const saved = useRef(bot.voice);
  saved.current = bot.voice;
  const lineId = useId();
  const group = useId();
  const [line, setLine] = useState("");
  const [playing, setPlaying] = useState<Playing>(null);
  // `own`: a file made for this preview, let go when it stops (a character's sample is a link, and stays).
  const audio = useRef<{ element: HTMLAudioElement; url: string; own: boolean } | null>(null);
  // Each Play click's own number: an answer that comes after another click (or Stop) isn't played.
  const asked = useRef(0);
  const current = botVoice(bot.voice) ?? BOT_VOICES[0];

  const stop = () => {
    asked.current++;
    if (audio.current) {
      audio.current.element.pause();
      if (audio.current.own) URL.revokeObjectURL(audio.current.url);
      audio.current = null;
    }
    setPlaying(null);
  };
  useEffect(() => stop, []);

  /** Plays `id`'s sound (a voice's line from camelRun, or a character's sample at its link), or stops it if it plays. */
  const play = async (id: string, sound: () => Promise<Blob | string>) => {
    if (playing?.voice === id) return stop();
    stop();
    const mine = ++asked.current;
    setPlaying({ voice: id, state: "loading" });
    try {
      const got = await sound();
      if (mine !== asked.current) return;
      const own = typeof got !== "string";
      const url = own ? URL.createObjectURL(got) : got;
      const element = new Audio(url);
      audio.current = { element, url, own };
      element.onended = () => mine === asked.current && stop();
      await element.play();
      if (mine === asked.current) setPlaying({ voice: id, state: "playing" });
    } catch (error) {
      if (mine !== asked.current) return;
      stop();
      toast.error(errorText(error), { id: `voice-preview-${bot.id}` });
    }
  };

  const send = (voice: BotVoice) => {
    waiting.current = null;
    update.mutate({ voice: voice.id }, {
      onSuccess: () => toast.success(translateText("{value1} speaks as {value2} now", { value1: String(bot.name), value2: String(voice.name) }), { id: `voice-${bot.id}` }),
      // A newer pick keeps its dot; this one's is let go, so the dot shows what is saved.
      onSettled: () => setPicked((now) => (now === voice.id ? null : now)),
    });
  };
  // Each pick moves the dot; one save goes once the picks stop. The radios never turn off, so they keep the focus.
  const choose = (voice: BotVoice) => {
    setPicked(voice.id);
    if (waiting.current) window.clearTimeout(waiting.current.timer);
    const timer = window.setTimeout(() => {
      if (voice.id !== saved.current) return send(voice);
      waiting.current = null;
      setPicked(null);
    }, SAVE_AFTER);
    waiting.current = { voice, timer };
  };
  // Leaving with a pick still waiting: it's saved now, not lost.
  const flush = useRef(send);
  flush.current = send;
  useEffect(() => () => {
    const left = waiting.current;
    if (!left) return;
    window.clearTimeout(left.timer);
    if (left.voice.id !== saved.current) flush.current(left.voice);
  }, []);

  if (bot.voiceCharacter) {
    const character = bot.voiceCharacter;
    const name = character.name ?? character.id;
    const sample = character.previewUrl;
    const state = playing?.voice === character.id ? playing.state : null;
    return (
      <div className="flex flex-col gap-3 border-t px-4 py-3.5 first:border-t-0">
        <b className="text-sm font-semibold text-dc-strong"><T source={"Voice"} /></b>
        <span className="text-[13px] text-muted-foreground">
          {character.provider ?? translateMessage("openai")} · {character.name ?? character.id}
        </span>
        {sample ? (
          <div>
            <Button
              variant="grey"
              className={small}
              aria-label={state ? translateMessage("Stop {value1}", { value1: name }) : translateMessage("Preview {value1}", { value1: name })}
              aria-pressed={!!state}
              onClick={() => void play(character.id, async () => sample)}
            >
              {state === "loading" ? <Loader2 aria-hidden className="animate-spin" /> : state === "playing" ? <Square aria-hidden className="fill-current" /> : <Play aria-hidden className="fill-current" />}
              {state ? translateMessage("Stop") : translateMessage("Preview")}
            </Button>
          </div>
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
          {t("How {name} sounds in voice calls. Press play to hear a voice, and pick one to use it.", { name: bot.name })}
        </span>
      </div>
      {/* Discord's radio rows, each with Play at its right end: outside the row's label, so pressing it plays without
          picking. */}
      <RadioGroup
        name={group}
        aria-label={translateMessage("{value1}'s voice", { value1: bot.name })}
        className="grid gap-2 sm:grid-cols-2"
        value={picked ?? current.id}
        onChange={(id) => choose(BOT_VOICES.find((voice) => voice.id === id)!)}
        choices={BOT_VOICES.map((voice) => {
          const state = playing?.voice === voice.id ? playing.state : null;
          return {
            value: voice.id,
            label: voice.name,
            description: voice.description,
            // A thumb's 44px on a touch screen, with 8px of its own before it, so a near miss doesn't pick the voice.
            end: (
              <span className="flex pointer-coarse:pl-2">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground pointer-coarse:size-11"
                  aria-label={state ? translateMessage("Stop {value1}", { value1: voice.name }) : translateMessage("Play {value1}", { value1: voice.name })}
                  aria-pressed={!!state}
                  onClick={() => void play(voice.id, () => api.previewVoice(bot.id, voice.id, line.trim() || undefined))}
                >
                  {state === "loading" ? <Loader2 className="animate-spin" /> : state === "playing" ? <Square className="fill-current" /> : <Play className="fill-current" />}
                </Button>
              </span>
            ),
          };
        })}
      />
      <div className="grid gap-2">
        <label htmlFor={lineId} className={fieldLabel}>
           <T source={"What the preview says (optional)"} /></label>
        <div className="flex items-center gap-2">
          <input
            id={lineId}
            value={line}
            maxLength={PREVIEW_LINE_MAX}
            autoComplete="off"
            placeholder={previewLine(bot.name)}
            onChange={(event) => setLine(event.target.value)}
            className="dc-field is-sm min-w-0"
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
