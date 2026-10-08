/**
 * A name and emoji for a new bot, from what it should do. The name is also its slash command in Discord (`/mochi`), so
 * it is lowercase. People rename it later if they like.
 */

const THEMES: Array<{ match: RegExp; names: string[]; emoji: string }> = [
  { match: /\b(dice|roll|d20|rpg|d&d|dnd)\b/i, names: ["mochi", "clatter", "nat"], emoji: "🎲" },
  { match: /\b(trivia|quiz|question|riddle)\b/i, names: ["quizzy", "brainy", "pop"], emoji: "🧠" },
  { match: /\b(welcome|greet|onboard|new member|hello)\b/i, names: ["penny", "hiya", "doorbell"], emoji: "👋" },
  { match: /\b(poll|vote|survey)\b/i, names: ["ballot", "tally", "ayes"], emoji: "🗳️" },
  { match: /\b(remind|reminder|timer|schedule)\b/i, names: ["tock", "nudge", "pip"], emoji: "⏰" },
  { match: /\b(standup|stand-up|check-in|daily)\b/i, names: ["sunny", "huddle", "morning"], emoji: "☀️" },
  { match: /\b(music|song|playlist|spotify)\b/i, names: ["vinyl", "hum", "echo"], emoji: "🎵" },
  { match: /\b(game|points|leaderboard|xp|level)\b/i, names: ["scorekeeper", "arcade", "combo"], emoji: "🏆" },
  { match: /\b(food|lunch|recipe|pizza)\b/i, names: ["snack", "crumb", "nibble"], emoji: "🍕" },
];

const FALLBACK = { names: ["pip", "biscuit", "sprout", "juniper", "pebble"], emoji: "🤖" };

function pick<T>(items: T[], seed: string): T {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return items[Math.abs(hash) % items.length];
}

export function suggestIdentity(description: string): { name: string; emoji: string; alternatives: string[] } {
  const theme = THEMES.find((entry) => entry.match.test(description)) ?? FALLBACK;
  const name = pick(theme.names, description);
  return { name, emoji: theme.emoji, alternatives: [...theme.names.filter((other) => other !== name), `${name}-${2 + (description.length % 7)}`] };
}

/** What a typed name becomes: lowercase, spaces as dashes, only letters, digits, - and _ (as the server takes it). */
export function slugName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9_-]/g, "").slice(0, 32);
}

/** A bot's description is short (100 characters); the full ask goes to the builder. */
export function shortDescription(text: string, max = 100): string {
  const clean = text.trim().replace(/\s+/g, " ");
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 40 ? cut.lastIndexOf(" ") : cut.length).replace(/[,.;:]$/, "")}…`;
}

export const EMOJI_CHOICES = ["🤖", "🎲", "🧠", "👋", "🗳️", "⏰", "☀️", "🎵", "🏆", "🍕", "🐱", "🐸", "🦊", "🐙", "🌵", "🍄", "🚀", "✨", "🔥", "💜", "📚", "🎮", "🛡️", "🌙"];
