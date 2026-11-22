import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode, type SyntheticEvent } from "react";
import { Download, LoaderCircle } from "lucide-react";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

/**
 * Discord's own players in the test channel, on <audio> and <video> without the browser's controls.
 *
 * - VoicePlayer: a voice message. A pill: a round blurple play button, a waveform that fills as it plays, the time left,
 *   and the speed (1×, 1.5×, 2×).
 * - AudioPlayer: an audio file. Discord's file card (icon, name, size, download) over a player row (play, time, seek
 *   bar, volume).
 * - VideoPlayer: a video. A big play button before it starts, then a bar on hover (play, time, seek bar, volume, full
 *   screen); an attached video also shows its name, size and download along the top on hover.
 *
 * Every control is a real button or slider with a name. On a seek bar Space plays and pauses and the arrows move it.
 * The length shows once the file gives it (a voice message brings its own), a spinner shows while it waits for data,
 * and a plain line says so when the file can't be played. One plays at a time, as in Discord.
 */

type Media = HTMLAudioElement | HTMLVideoElement;

/** The one playing: starting another pauses it. */
let playingNow: Media | null = null;

/** A time as Discord writes it: 0:07, 3:21, 1:02:03. */
export function clock(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = String(whole % 60).padStart(2, "0");
  return whole >= 3600 ? `${Math.floor(whole / 3600)}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

const percent = (fraction: number) => `${Math.min(1, Math.max(0, fraction)) * 100}%`;

/** The keyboard's ring: outside the control, in Discord's focus blue, never after a click. */
const ring = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--dash-ring)]";

interface Playback {
  playing: boolean;
  /** Away from its start (playing, paused part way, or moved along); false again once it ends. */
  started: boolean;
  /** Played at least once. */
  played: boolean;
  time: number;
  /** Its length in seconds: the file's once it gives it, or what the message says (a voice message's); null until then. */
  length: number | null;
  /** How much is loaded from where it is, 0 to 1. */
  loaded: number;
  failed: boolean;
  volume: number;
  muted: boolean;
}

/** An <audio> or <video>'s state and what can be done to it. `known` is a length the message gives. */
function usePlayback<E extends Media>(known?: number) {
  const ref = useRef<E>(null);
  const [state, setState] = useState<Playback>({ playing: false, started: false, played: false, time: 0, length: known ?? null, loaded: 0, failed: false, volume: 1, muted: false });
  // Waiting for data, and whether it has waited long enough to show (a blink isn't worth a spinner).
  const [waiting, setWaiting] = useState(false);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setSlow(true), 200);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [waiting]);

  // A recording made in a browser (WebM) may never say its length: the message's is used then.
  const lengthOf = (media: Media) => (Number.isFinite(media.duration) && media.duration > 0 ? media.duration : (known ?? null));
  const read = (media: Media) => {
    const length = lengthOf(media);
    let loaded = 0;
    for (let index = 0; index < media.buffered.length; index++) {
      if (media.buffered.start(index) <= media.currentTime + 0.5) loaded = Math.max(loaded, media.buffered.end(index));
    }
    setState((now) => ({ ...now, time: media.currentTime, length, loaded: length ? loaded / length : 0, volume: media.volume, muted: media.muted }));
  };

  // While it plays, the time follows every frame (timeupdate comes four times a second: too jumpy for a bar).
  useEffect(() => {
    if (!state.playing) return;
    let frame = 0;
    const tick = () => {
      if (ref.current) read(ref.current);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [state.playing]);

  useEffect(() => {
    const media = ref.current;
    return () => {
      if (playingNow === media) playingNow = null;
    };
  }, []);

  const onRead = (event: SyntheticEvent<E>) => read(event.currentTarget);
  const events = {
    onLoadedMetadata: onRead,
    onDurationChange: onRead,
    onProgress: onRead,
    onSeeked: onRead,
    onVolumeChange: onRead,
    onTimeUpdate: (event: SyntheticEvent<E>) => {
      if (event.currentTarget.paused) read(event.currentTarget);
    },
    onPlay: (event: SyntheticEvent<E>) => {
      const media = event.currentTarget;
      if (playingNow && playingNow !== media) playingNow.pause();
      playingNow = media;
      setState((now) => ({ ...now, playing: true, started: true, played: true, failed: false }));
    },
    onPause: (event: SyntheticEvent<E>) => {
      if (playingNow === event.currentTarget) playingNow = null;
      setWaiting(false);
      setState((now) => ({ ...now, playing: false }));
      read(event.currentTarget);
    },
    onWaiting: () => setWaiting(true),
    onPlaying: () => setWaiting(false),
    onCanPlay: () => setWaiting(false),
    // At its end it goes back to its start, as Discord's do.
    onEnded: (event: SyntheticEvent<E>) => {
      event.currentTarget.currentTime = 0;
      setWaiting(false);
      setState((now) => ({ ...now, playing: false, started: false, time: 0 }));
    },
    onError: () => {
      setWaiting(false);
      setState((now) => ({ ...now, playing: false, failed: true }));
    },
  };

  /** Play or pause. After a failure, play loads the file again first. */
  const toggle = () => {
    const media = ref.current;
    if (!media) return;
    if (!media.paused) {
      media.pause();
      return;
    }
    if (state.failed) {
      setState((now) => ({ ...now, failed: false }));
      media.load();
    }
    if (media.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) setWaiting(true);
    media.play().catch((error: unknown) => {
      // A pause before it started isn't a failure; a file it can't play is (its error event says so too).
      if (error instanceof DOMException && error.name === "AbortError") return;
      setWaiting(false);
      setState((now) => ({ ...now, playing: false, failed: error instanceof DOMException && error.name === "NotSupportedError" ? true : now.failed }));
    });
  };

  const seek = (seconds: number) => {
    const media = ref.current;
    const length = state.length;
    if (!media || length === null) return;
    media.currentTime = Math.min(Math.max(seconds, 0), length);
    setState((now) => ({ ...now, time: media.currentTime, started: true }));
  };

  // Shown at once (volumechange comes a moment later), so a second arrow press goes on from the first.
  const setVolume = (volume: number) => {
    const media = ref.current;
    if (!media) return;
    media.volume = volume;
    media.muted = volume === 0;
    setState((now) => ({ ...now, volume, muted: volume === 0 }));
  };
  const toggleMute = () => {
    const media = ref.current;
    if (!media) return;
    if (media.muted || media.volume === 0) {
      media.muted = false;
      if (media.volume === 0) media.volume = 1;
    } else media.muted = true;
    setState((now) => ({ ...now, volume: media.volume, muted: media.muted }));
  };

  return { ref, state, waiting: waiting && slow, events, toggle, seek, setVolume, toggleMute };
}
/** What a seek bar and the volume need of a player. */
type Player = Pick<ReturnType<typeof usePlayback>, "state" | "toggle" | "seek" | "setVolume" | "toggleMute">;

/**
 * A slider drawn by its user (a waveform, a seek bar, a volume bar): click or drag to set it, the arrows, Page Up/Down,
 * Home and End from the keyboard. `onSpace` makes Space play and pause on it.
 */
function Slider({ label, value, max, text, step, onChange, onSpace, live, vertical, disabled, className, children }: {
  label: string;
  value: number;
  max: number;
  /** What a screen reader says for where it is ("0:42 of 3:21"). */
  text?: string;
  /** How far an arrow moves it. */
  step: number;
  onChange: (value: number) => void;
  onSpace?: () => void;
  /** Changes as it's dragged (volume), not only where it's let go (a seek). */
  live?: boolean;
  vertical?: boolean;
  disabled?: boolean;
  className?: string;
  /** Draws it: where it is (0 to 1, following a drag), and where the mouse is over it. */
  children: (at: number, hover: number | null) => ReactNode;
}) {
  const [drag, setDrag] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const fractionAt = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const fraction = vertical ? (box.bottom - event.clientY) / box.height : (event.clientX - box.left) / box.width;
    return Math.min(1, Math.max(0, fraction));
  };
  const moves: Record<string, number> = { ArrowLeft: -step, ArrowDown: -step, ArrowRight: step, ArrowUp: step, PageDown: -max / 10, PageUp: max / 10, Home: -max, End: max };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === " " && onSpace) {
      event.preventDefault();
      onSpace();
      return;
    }
    if (disabled || !(event.key in moves)) return;
    event.preventDefault();
    onChange(Math.min(max, Math.max(0, value + moves[event.key])));
  };
  return (
    <div
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={Math.round(max)}
      aria-valuenow={Math.round(Math.min(value, max))}
      aria-valuetext={text}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-disabled={disabled || undefined}
      onKeyDown={onKeyDown}
      onPointerDown={(event) => {
        if (disabled || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const fraction = fractionAt(event);
        setDrag(fraction);
        if (live) onChange(fraction * max);
      }}
      onPointerMove={(event) => {
        if (drag !== null) {
          const fraction = fractionAt(event);
          setDrag(fraction);
          if (live) onChange(fraction * max);
        } else if (event.pointerType === "mouse" && !disabled) setHover(fractionAt(event));
      }}
      onPointerUp={(event) => {
        if (drag === null) return;
        onChange(fractionAt(event) * max);
        setDrag(null);
      }}
      onLostPointerCapture={() => setDrag(null)}
      onPointerLeave={() => setHover(null)}
      className={cn("touch-none select-none", disabled ? "cursor-default" : "cursor-pointer", ring, className)}
    >
      {children(drag ?? (max > 0 ? value / max : 0), drag === null ? hover : null)}
    </div>
  );
}

/** How far an arrow moves a seek: 5 seconds, less on a short file. */
const seekStep = (length: number) => Math.max(1, Math.min(5, length / 10));

/** The seek bar of an audio file's row and a video's bar: loaded, played (blurple), the mouse's time over it. */
function SeekBar({ player, onVideo }: { player: Player; onVideo?: boolean }) {
  const { t } = useI18n();
  const { time, length, loaded } = player.state;
  return (
    <Slider
      label={t("Seek")}
      value={time}
      max={length ?? 0}
      disabled={!length}
      step={seekStep(length ?? 0)}
      text={length ? t("{value1} of {value2}", { value1: clock(time), value2: clock(length) }) : clock(time)}
      onChange={player.seek}
      onSpace={player.toggle}
      className="group/seek flex h-5 min-w-0 flex-1 items-center rounded-sm pointer-coarse:h-8"
    >
      {(at, hover) => (
        <div className={cn("relative h-1.5 w-full rounded-full", onVideo ? "bg-white/25" : "bg-dc-muted/25")}>
          <div className={cn("absolute inset-y-0 left-0 rounded-full", onVideo ? "bg-white/30" : "bg-dc-muted/30")} style={{ width: percent(loaded) }} />
          {hover !== null && hover > at ? <div className="absolute inset-y-0 left-0 rounded-full bg-[#5865f2]/45" style={{ width: percent(hover) }} /> : null}
          <div className="absolute inset-y-0 left-0 rounded-full bg-[#5865f2]" style={{ width: percent(at) }} />
          {length ? (
            <div
              className="absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white opacity-0 shadow-[0_1px_3px_rgb(0_0_0/45%)] transition-opacity group-hover/seek:opacity-100 group-focus-visible/seek:opacity-100"
              style={{ left: percent(at) }}
            />
          ) : null}
          {hover !== null && length ? (
            <div className="pointer-events-none absolute bottom-full mb-2.5 -translate-x-1/2 rounded-[4px] bg-[#111214] px-1.5 py-0.5 font-mono text-xs whitespace-nowrap text-white shadow-md" style={{ left: percent(hover) }}>
              {clock(hover * length)}
            </div>
          ) : null}
        </div>
      )}
    </Slider>
  );
}

/** The speaker: a click mutes; the mouse over it (or the keyboard) shows Discord's upright volume bar above it. */
function Volume({ player, className }: { player: Player; className?: string }) {
  const { t } = useI18n();
  const { volume, muted } = player.state;
  const level = muted ? 0 : volume;
  return (
    <div className={cn("group/volume relative flex shrink-0", className)}>
      <button type="button" aria-label={level === 0 ? t("Unmute") : t("Mute")} onClick={player.toggleMute} className={iconButton}>
        <SpeakerIcon level={level} />
      </button>
      {/* Hidden by opacity, not display: Tab from the speaker must find the bar to move onto it. */}
      <div className="pointer-events-none absolute bottom-full left-1/2 z-10 -translate-x-1/2 pb-1.5 opacity-0 transition-opacity group-has-[:focus-visible]/volume:pointer-events-auto group-has-[:focus-visible]/volume:opacity-100 pointer-fine:group-hover/volume:pointer-events-auto pointer-fine:group-hover/volume:opacity-100">
        <div className="rounded-md border border-white/10 bg-[#111214] px-2 py-3 shadow-[0_4px_12px_rgb(0_0_0/35%)]">
          <Slider
            vertical
            live
            label={t("Volume")}
            value={level * 100}
            max={100}
            step={10}
            text={`${Math.round(level * 100)}%`}
            onChange={(value) => player.setVolume(Math.round(value) / 100)}
            className="group/level flex h-20 w-5 justify-center rounded-sm"
          >
            {(at) => (
              <div className="relative h-full w-1.5 rounded-full bg-white/25">
                <div className="absolute inset-x-0 bottom-0 rounded-full bg-[#5865f2]" style={{ height: percent(at) }} />
                <div className="absolute left-1/2 size-3 -translate-x-1/2 translate-y-1/2 rounded-full bg-white shadow-[0_1px_3px_rgb(0_0_0/45%)]" style={{ bottom: percent(at) }} />
              </div>
            )}
          </Slider>
        </div>
      </div>
    </div>
  );
}

/** A small icon button on a player's row or bar. */
const iconButton = cn("grid size-7 shrink-0 place-items-center rounded-[4px] opacity-85 transition-opacity hover:opacity-100", ring);

/** Play, pause, or a spinner while it waits for data. */
function PlayState({ playing, waiting, className }: { playing: boolean; waiting: boolean; className?: string }) {
  if (waiting) return <LoaderCircle aria-hidden className={cn("animate-spin", className)} />;
  return playing ? <PauseIcon className={className} /> : <PlayIcon className={className} />;
}

// Discord's icons: filled, rounded.
function PlayIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={className} fill="currentColor">
      <path d="M7 5.05v13.9a1.25 1.25 0 0 0 1.9 1.07l11.3-6.95a1.25 1.25 0 0 0 0-2.14L8.9 3.98A1.25 1.25 0 0 0 7 5.05Z" />
    </svg>
  );
}
function PauseIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={className} fill="currentColor">
      <rect x="5.5" y="4" width="4.5" height="16" rx="1.25" />
      <rect x="14" y="4" width="4.5" height="16" rx="1.25" />
    </svg>
  );
}
function SpeakerIcon({ level }: { level: number }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="size-5" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round">
      <path fill="currentColor" stroke="none" d="M11.38 4.08A1 1 0 0 1 12 5v14a1 1 0 0 1-1.7.7L6.6 16H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h2.6l3.7-3.7a1 1 0 0 1 1.08-.22Z" />
      {level === 0 ? <path d="m16 9.5 5 5m0-5-5 5" /> : <path d="M15.5 9a4.5 4.5 0 0 1 0 6" />}
      {level > 0.5 ? <path d="M18.5 6a8.5 8.5 0 0 1 0 12" /> : null}
    </svg>
  );
}
function FullScreenIcon({ exit }: { exit?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="size-5" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d={exit ? "M9 4v4a1 1 0 0 1-1 1H4M20 9h-4a1 1 0 0 1-1-1V4M15 20v-4a1 1 0 0 1 1-1h4M4 15h4a1 1 0 0 1 1 1v4" : "M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4"} />
    </svg>
  );
}
/** Discord's file icon for audio: a page with a folded corner and two notes. */
function AudioFileIcon() {
  return (
    <svg viewBox="0 0 30 40" aria-hidden className="h-10 w-[30px] shrink-0">
      <path fill="#5865f2" d="M3 0h17l10 10v27a3 3 0 0 1-3 3H3a3 3 0 0 1-3-3V3a3 3 0 0 1 3-3Z" />
      <path fill="#949cf7" d="M20 0v7a3 3 0 0 0 3 3h7Z" />
      <circle fill="#fff" cx="10.2" cy="29.2" r="2.7" />
      <circle fill="#fff" cx="19.2" cy="27.2" r="2.7" />
      <path fill="#fff" d="M11.9 29.2V18.4l9-2.1v10.9h-1.6v-6.9l-5.8 1.36v7.54Z" />
    </svg>
  );
}

/** Waveform bars: 3px wide with about 2px between, as many as fit. */
const BAR = 3;
const GAP = 2;

/**
 * A steady made-up waveform for a voice message that brings none (the server keeps no waveform): 64 levels from 0.1 to
 * 1, the same for the same file every time. Words and pauses: a level every few bars, eased between, with some grain.
 */
function madeUpWaveform(seed: string): number[] {
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index++) hash = Math.imul(hash ^ seed.charCodeAt(index), 16777619);
  const random = () => {
    hash = (hash + 0x6d2b79f5) | 0;
    let value = Math.imul(hash ^ (hash >>> 15), 1 | hash);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const peaks = Array.from({ length: 18 }, () => (random() < 0.15 ? 0.12 : 0.3 + random() * 0.7));
  return Array.from({ length: 64 }, (_, index) => {
    const at = (index / 63) * (peaks.length - 1);
    const low = Math.floor(at);
    const mix = at - low;
    const eased = mix * mix * (3 - 2 * mix);
    const level = peaks[low] + ((peaks[low + 1] ?? peaks[low]) - peaks[low]) * eased;
    return Math.min(1, Math.max(0.1, level * (0.8 + random() * 0.35)));
  });
}

/** `levels` stretched or squeezed to `count` bars. */
function resample(levels: readonly number[], count: number) {
  return Array.from({ length: count }, (_, index) => {
    const at = (index / Math.max(1, count - 1)) * (levels.length - 1);
    const low = Math.floor(at);
    return levels[low] + ((levels[low + 1] ?? levels[low]) - levels[low]) * (at - low);
  });
}

/** The bars: played ones bright, the rest dim, those up to the mouse in between. */
function Waveform({ seed, at, hover }: { seed: string; at: number; hover: number | null }) {
  const box = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(0);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => setCount(Math.max(8, Math.floor((element.clientWidth + GAP) / (BAR + GAP))));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const shape = useMemo(() => madeUpWaveform(seed), [seed]);
  const levels = useMemo(() => resample(shape, count), [shape, count]);
  return (
    <div ref={box} aria-hidden className="flex h-full w-full items-center justify-between">
      {levels.map((level, index) => {
        const middle = (index + 0.5) / count;
        return (
          <span
            key={index}
            className={cn("w-[3px] shrink-0 rounded-full", middle <= at ? "bg-dc-strong" : hover !== null && middle <= hover ? "bg-dc-muted/80" : "bg-dc-muted/40")}
            style={{ height: `${Math.round(level * 100)}%` }}
          />
        );
      })}
    </div>
  );
}

const RATES = [1, 1.5, 2];

/** A voice message: Discord's pill. `seconds` is the length it was sent with; `seed` picks its waveform. */
export function VoicePlayer({ src, seconds, seed }: { src: string; seconds: number; seed: string }) {
  const { t } = useI18n();
  const player = usePlayback<HTMLAudioElement>(seconds);
  const [rate, setRate] = useState(1);
  const { playing, started, time, failed } = player.state;
  const length = player.state.length ?? seconds;
  // Its length until it's played; then the time left.
  const shown = started ? Math.round(Math.max(0, length - time)) : Math.round(length);
  const nextRate = () => {
    const next = RATES[(RATES.indexOf(rate) + 1) % RATES.length];
    const media = player.ref.current;
    if (media) media.playbackRate = media.defaultPlaybackRate = next;
    setRate(next);
  };
  return (
    <div role="group" aria-label={t("Voice message")} aria-busy={player.waiting || undefined} className="flex h-14 w-full max-w-[360px] items-center gap-3 rounded-full bg-dc-embed py-2.5 pr-3.5 pl-2.5">
      <audio ref={player.ref} src={src} preload="none" {...player.events} />
      <button
        type="button"
        aria-label={playing ? t("Pause") : t("Play")}
        onClick={player.toggle}
        className={cn("grid size-9 shrink-0 place-items-center rounded-full bg-[#5865f2] text-white transition-colors hover:bg-[#4752c4] active:bg-[#3c45a5]", ring)}
      >
        <PlayState playing={playing} waiting={player.waiting} className={playing || player.waiting ? "size-[18px]" : "size-[18px] translate-x-px"} />
      </button>
      {failed ? (
        <p role="status" className="min-w-0 flex-1 text-[13px] leading-4 text-dc-muted">{t("This voice message can't be played.")}</p>
      ) : (
        <>
          <Slider
            label={t("Seek")}
            value={time}
            max={length}
            step={seekStep(length)}
            text={t("{value1} of {value2}", { value1: clock(time), value2: clock(length) })}
            onChange={player.seek}
            onSpace={player.toggle}
            className="h-8 min-w-0 flex-1 rounded-sm"
          >
            {(at, hover) => <Waveform seed={seed} at={at} hover={hover} />}
          </Slider>
          <span className="min-w-8 shrink-0 text-right font-mono text-xs text-dc-text tabular-nums">{clock(shown)}</span>
          <button
            type="button"
            onClick={nextRate}
            className={cn("h-6 min-w-10 shrink-0 rounded-full bg-dc-muted/15 px-2 text-xs font-semibold text-dc-text tabular-nums transition-colors hover:bg-dc-muted/25", ring)}
          >
            <span className="sr-only">{t("Playback speed")} </span>
            {rate}×
          </button>
        </>
      )}
    </div>
  );
}

/** An audio file: Discord's attachment card with its player row. `size` is written out ("1.2 MB"). */
export function AudioPlayer({ src, name, size }: { src: string; name: string; size: string }) {
  const { t } = useI18n();
  const player = usePlayback<HTMLAudioElement>();
  const { playing, time, length, failed } = player.state;
  return (
    <div role="group" aria-label={name} aria-busy={player.waiting || undefined} className="w-full max-w-[400px] rounded-lg border border-dc-muted/20 bg-dc-embed p-3">
      <audio ref={player.ref} src={src} preload="metadata" {...player.events} />
      <div className="flex items-center gap-2.5">
        <AudioFileIcon />
        <div className="min-w-0 flex-1">
          <a href={src} target="_blank" rel="noreferrer" className={cn("block truncate rounded-sm text-[15px] leading-5 text-dc-link hover:underline", ring)}>{name}</a>
          <div className="text-xs leading-4 text-dc-muted">{size}</div>
        </div>
        <a href={src} download={name} aria-label={t("Download {value1}", { value1: name })} className={cn("grid size-8 shrink-0 place-items-center rounded-md text-dc-muted transition-colors hover:text-dc-text", ring)}>
          <Download aria-hidden className="size-5" />
        </a>
      </div>
      <div className="mt-2.5 flex h-9 items-center gap-1.5 rounded-md bg-black/[.05] px-1 text-dc-text dark:bg-black/30">
        <button type="button" aria-label={playing ? t("Pause") : t("Play")} onClick={player.toggle} className={iconButton}>
          <PlayState playing={playing} waiting={player.waiting} className="size-5" />
        </button>
        {failed ? (
          <p role="status" className="min-w-0 flex-1 truncate px-1 text-[13px] text-dc-muted">{t("This file can't be played here.")}</p>
        ) : (
          <>
            <span className="shrink-0 px-0.5 font-mono text-xs tabular-nums">{clock(time)}/{length === null ? "-:--" : clock(length)}</span>
            <SeekBar player={player} />
            <Volume player={player} />
          </>
        )}
      </div>
    </div>
  );
}

/**
 * A video. In a gallery it fills the box `className` gives it, cropped as Discord's mosaic is; an attached `file` shows
 * at its own shape (400px wide at most), with its name, size and download along the top on hover.
 */
export function VideoPlayer({ src, label, className, file }: { src: string; label: string; className?: string; file?: { name: string; size: string } }) {
  const { t } = useI18n();
  const player = usePlayback<HTMLVideoElement>();
  const box = useRef<HTMLDivElement>(null);
  const barPlay = useRef<HTMLButtonElement>(null);
  // Started from the keyboard: the big button goes, so the bar's play button takes the focus.
  const focusBar = useRef(false);
  const [full, setFull] = useState(false);
  // A tap on a playing video shows its bars for a few seconds (a touch screen has no hover); the next tap pauses.
  const [peek, setPeek] = useState(false);
  const touched = useRef(false);
  const peekTimer = useRef(0);
  const { playing, started, played, time, length, failed } = player.state;

  useEffect(() => {
    const changed = () => setFull(document.fullscreenElement === box.current);
    document.addEventListener("fullscreenchange", changed);
    return () => document.removeEventListener("fullscreenchange", changed);
  }, []);
  useEffect(() => () => clearTimeout(peekTimer.current), []);
  useEffect(() => {
    if (started && focusBar.current) {
      focusBar.current = false;
      barPlay.current?.focus();
    }
  }, [started]);

  // A phone without full screen for a page (an iPhone) has the video's own.
  const canFull = document.fullscreenEnabled || "webkitEnterFullscreen" in HTMLVideoElement.prototype;
  const toggleFull = () => {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
      return;
    }
    if (document.fullscreenEnabled && box.current) void box.current.requestFullscreen();
    else (player.ref.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null)?.webkitEnterFullscreen?.();
  };
  const onVideoClick = () => {
    if (touched.current && playing && !peek) {
      setPeek(true);
      clearTimeout(peekTimer.current);
      peekTimer.current = window.setTimeout(() => setPeek(false), 3000);
      return;
    }
    player.toggle();
  };
  // While it plays, the bars show for the mouse over it, the keyboard in it, or a tap; otherwise the bottom one stays.
  // The top one (an attached file's name and download) shows for those too, and always on a touch screen until it plays.
  const onHover = "pointer-events-none opacity-0 group-hover/video:pointer-events-auto group-hover/video:opacity-100 group-has-[:focus-visible]/video:pointer-events-auto group-has-[:focus-visible]/video:opacity-100";
  const top = failed || peek ? "" : playing ? onHover : cn(onHover, "pointer-coarse:pointer-events-auto pointer-coarse:opacity-100");

  return (
    <div
      ref={box}
      role="group"
      aria-label={label}
      aria-busy={player.waiting || undefined}
      className={cn("group/video relative overflow-hidden bg-black", file && "w-fit max-w-[400px] rounded-lg", className, full && "rounded-none")}
    >
      <video
        ref={player.ref}
        src={src}
        preload="metadata"
        playsInline
        onPointerDown={(event) => {
          touched.current = event.pointerType !== "mouse";
        }}
        onClick={onVideoClick}
        {...player.events}
        className={cn("block", full ? "size-full object-contain" : file ? "max-h-72 max-w-full" : "size-full max-h-[inherit] object-cover")}
      />
      {failed ? (
        <p role="status" className="absolute inset-0 grid place-items-center bg-black/80 p-3 text-center text-sm text-white/85">{t("This video can't be played.")}</p>
      ) : null}
      {file ? (
        <div className={cn("absolute inset-x-0 top-0 flex items-start gap-2 bg-linear-to-b from-black/75 to-transparent p-2 pb-6 text-white transition-opacity", top)}>
          <div className="min-w-0 flex-1 pt-0.5 pl-1">
            <div className="truncate text-sm leading-[18px] font-semibold">{file.name}</div>
            <div className="text-xs leading-4 text-white/70">{file.size}</div>
          </div>
          <a href={src} download={file.name} aria-label={t("Download {value1}", { value1: file.name })} className={cn("grid size-8 shrink-0 place-items-center rounded-md text-white/85 transition-colors hover:text-white", ring)}>
            <Download aria-hidden className="size-5" />
          </a>
        </div>
      ) : null}
      {player.waiting && started ? (
        <span role="status" aria-label={t("Loading…")} className="pointer-events-none absolute inset-0 grid place-items-center">
          <LoaderCircle aria-hidden className="size-10 animate-spin text-white drop-shadow-[0_1px_4px_rgb(0_0_0/60%)]" />
        </span>
      ) : null}
      {!started && !failed ? (
        <div className="pointer-events-none absolute inset-0 grid place-items-center @container">
          <button
            type="button"
            aria-label={t("Play")}
            onClick={(event) => {
              focusBar.current = event.detail === 0;
              player.toggle();
            }}
            className={cn("pointer-events-auto grid size-12 place-items-center rounded-full bg-black/60 text-white transition-colors hover:bg-black/80 @max-[140px]:size-9", ring)}
          >
            <PlayState playing={false} waiting={player.waiting} className={player.waiting ? "size-6" : "size-6 translate-x-px @max-[140px]:size-5"} />
          </button>
        </div>
      ) : null}
      {played && !failed ? (
        <div className={cn("absolute inset-x-0 bottom-0 flex h-10 items-center gap-1 bg-black/60 px-2 text-white transition-opacity @container", playing && !peek && onHover)}>
          <button ref={barPlay} type="button" aria-label={playing ? t("Pause") : t("Play")} onClick={player.toggle} className={iconButton}>
            <PlayState playing={playing} waiting={false} className="size-5" />
          </button>
          <span className="shrink-0 px-0.5 font-mono text-xs tabular-nums @max-[260px]:hidden">{clock(time)}/{length === null ? "-:--" : clock(length)}</span>
          <div className="flex min-w-0 flex-1 px-1">
            <SeekBar player={player} onVideo />
          </div>
          <Volume player={player} className="@max-[200px]:hidden" />
          {canFull ? (
            <button type="button" aria-label={full ? t("Exit full screen") : t("Full screen")} onClick={toggleFull} className={cn(iconButton, "@max-[120px]:hidden")}>
              <FullScreenIcon exit={full} />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
