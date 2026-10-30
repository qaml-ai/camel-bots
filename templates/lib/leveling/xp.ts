// Levels from XP, as MEE6 counts them (what most servers know): going from level n to n + 1 takes 5n² + 50n + 100 XP,
// so level 1 is 100 XP, level 5 is 1,150 and level 10 is 4,675. Change `xpToNext` to change the curve; levels already
// stored follow on each member's next XP. Roles already held stay as hand-given roles do.

/** XP from `level` to the next. */
export function xpToNext(level: number): number {
  return 5 * level * level + 50 * level + 100;
}

/** XP in all to reach `level`. */
export function xpForLevel(level: number): number {
  let total = 0;
  for (let at = 0; at < level; at++) total += xpToNext(at);
  return total;
}

/** Where `xp` stands: its level, the XP into that level, and what the next one takes. */
export function progress(xp: number): { level: number; into: number; needed: number } {
  let level = 0;
  let left = Math.max(0, xp);
  while (left >= xpToNext(level) && level < 10_000) {
    left -= xpToNext(level);
    level++;
  }
  return { level, into: left, needed: xpToNext(level) };
}

export function levelFor(xp: number): number {
  return progress(xp).level;
}

/** XP for one message: a whole number from `min` to `max`, times `multiplier`. */
export function rollXp(min: number, max: number, multiplier = 1): number {
  const low = Math.min(min, max), high = Math.max(min, max);
  return Math.round((low + Math.floor(Math.random() * (high - low + 1))) * multiplier);
}
