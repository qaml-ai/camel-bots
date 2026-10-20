/**
 * The timing of step 2's preview (docs/discord-ui.md): four scenes at a human pace (about 60 ms a character, holds on
 * each moment, about 2.8 s on the end, then a short crossfade). They play once, in order, then it rests on the first
 * with its line full. A clicked tab plays its scene once and rests on it. Pure, so it's tested without a browser.
 */

export type SceneId = "commands" | "chatting" | "profile" | "dms";
export const SCENES: Array<{ id: SceneId; label: string }> = [
  { id: "commands", label: "Commands" },
  { id: "chatting", label: "Chatting" },
  { id: "profile", label: "Profile" },
  { id: "dms", label: "DMs" },
];

export const TYPE_MS = 60;
export const FADE_MS = 350;
export const TICK_MS = 50;
/** How long the end of a scene stays before the next. */
export const END_HOLD_MS = 2800;
/** A time past every scene's end: its last frame. */
export const END = 1e9;

/** What's typed of `text` by `t`, starting at `start`. */
export const typed = (text: string, t: number, start: number) => (t < start ? "" : text.slice(0, Math.min(text.length, Math.floor((t - start) / TYPE_MS) + 1)));

/** What a scene's timing depends on: the bot's command name (`mochi`), its app's name (`Mochi`) and first command. */
export interface SceneText {
  name: string;
  appName: string;
  command: string;
}

/*
 * The moments of each scene, in ms from its start. Both options send at the same moment, so switching between them
 * keeps the scene where it is.
 */
const START = 400;

/** Commands: "/" and the command typed, sent, then the reply. */
export function commandsTimes({ name, command }: SceneText) {
  const sent = START + `/${name} ${command}`.length * TYPE_MS + 800;
  return { start: START, sent, done: sent + 600, len: sent + 600 + END_HOLD_MS };
}

/** Chatting: on your own app "@Mo" then picking the mention; on Camel's app "mochi, roll". Both send after the slower. */
export function chattingTimes({ name, appName, command }: SceneText) {
  const mention = `@${appName.slice(0, 2)}`;
  const pick = START + mention.length * TYPE_MS + 800;
  const rest = pick + 250;
  const sent = Math.max(rest + (command.length + 1) * TYPE_MS, START + (name.length + 2 + command.length) * TYPE_MS) + 600;
  const reply = sent + 900;
  return { start: START, mention, pick, rest, sent, reply, len: reply + 500 + END_HOLD_MS };
}

/** Profile: the name is pointed at, then its profile opens. */
export function profileTimes() {
  const open = 900;
  return { start: 500, open, len: open + 3600 };
}

/** DMs: a message to it, then the reply (on Camel's app, camel-builder's). */
export function dmsTimes({ command }: SceneText) {
  const sent = START + command.length * TYPE_MS + 700;
  const reply = sent + 900;
  return { start: START, sent, reply, len: reply + 500 + END_HOLD_MS };
}

/** How long each scene is, in order. */
export const sceneLengths = (text: SceneText) => [commandsTimes(text).len, chattingTimes(text).len, profileTimes().len, dmsTimes(text).len];

/** Where the preview is: which scene, how far into it, and whether it's on the tour, playing one scene, or resting. */
export interface Tour {
  index: number;
  t: number;
  mode: "tour" | "one" | "rest";
}

/** The start: the tour, or with reduced motion no autoplay, resting on the first scene's last frame. */
export const startTour = (reduce: boolean): Tour => (reduce ? { index: 0, t: END, mode: "rest" } : { index: 0, t: 0, mode: "tour" });

/** A tab was picked: its scene plays once (with reduced motion, its last frame). */
export const playScene = (index: number, reduce: boolean): Tour => (reduce ? { index, t: END, mode: "rest" } : { index, t: 0, mode: "one" });

/**
 * One tick of `dt` ms. `lens` are the scenes' lengths. `hold`: the pointer or focus is on the preview, which during the
 * tour holds on the current scene (it plays to its end and waits there, its line full).
 */
export function advance(tour: Tour, dt: number, lens: readonly number[], hold: boolean): Tour {
  if (tour.mode === "rest") return tour;
  const len = lens[tour.index];
  const t = hold && tour.mode === "tour" ? Math.min(tour.t + dt, len) : tour.t + dt;
  // Held at its end: nothing changes, and nothing needs drawing again.
  if (t === tour.t) return tour;
  if (tour.mode === "one") return t >= len ? { index: tour.index, t: END, mode: "rest" } : { ...tour, t };
  if (t < len + FADE_MS) return { ...tour, t };
  // The tour ends resting on the first scene.
  return tour.index < lens.length - 1 ? { index: tour.index + 1, t: 0, mode: "tour" } : { index: 0, t: END, mode: "rest" };
}

/** How full the active tab's line is: the scene's progress, or full once it's resting. */
export const progress = (tour: Tour, len: number) => Math.min(1, tour.t / len);
