// Nicknames from a template (the Nickname setting): "{rank} | {roblox}" is "Sergeant | builderman". Placeholders:
// {roblox} the Roblox username, {display} the display name, {rank} the rank in the server's group, {callsign} the
// roster's callsign, {discord} their Discord name. An empty one drops out with the separator next to it, so
// "{rank} | {roblox}" is "builderman" outside the group. Discord allows 32 characters: past that {rank} becomes its short
// form, then {display} is cut (never {roblox}), then the end.

export const NICK_MAX = 32;
export type NickValues = { roblox: string; display: string; rank: string; callsign: string; discord: string };

/** A rank's short form: a bracketed tag in its name ("[SGT] Sergeant" → "SGT"), else its initials ("Staff Sergeant" → "SS"). */
export function shortRank(rank: string): string {
  const tag = /[[(]([^\])]{1,8})[\])]/.exec(rank);
  if (tag) return tag[1]!.trim();
  return rank.split(/\s+/).filter(Boolean).map(word => word[0]!.toUpperCase()).join("");
}

/** The template filled in, empty placeholders dropped with their separators (and brackets around them). */
export function fill(template: string, values: NickValues): string {
  let text = template;
  for (const [key, value] of Object.entries(values)) {
    if (value.trim()) continue;
    const name = `\\{${key}\\}`;
    text = text.replace(new RegExp(`[[(]\\s*${name}\\s*[\\])]\\s*`, "g"), "")
      .replace(new RegExp(`${name}\\s*(\\||-|·|:)\\s*`, "g"), "")
      .replace(new RegExp(`\\s*(\\||-|·|:)\\s*${name}`, "g"), "")
      .replace(new RegExp(name, "g"), "");
  }
  return text.replace(/\{(\w+)\}/g, (whole, key: string) => (Object.hasOwn(values, key) ? values[key as keyof NickValues] : whole)).replace(/\s+/g, " ").trim();
}

/** The nickname, at most 32 characters, shortened as the file's header says. */
export function nicknameFor(template: string, values: NickValues): string {
  let nick = fill(template, values);
  if (nick.length <= NICK_MAX) return nick;
  const short = { ...values, rank: values.rank ? shortRank(values.rank) : "" };
  nick = fill(template, short);
  if (nick.length <= NICK_MAX || !short.display || !template.includes("{display}")) return nick.slice(0, NICK_MAX).trim();
  const over = nick.length - NICK_MAX;
  const display = short.display.slice(0, Math.max(1, short.display.length - over)).trim();
  return fill(template, { ...short, display }).slice(0, NICK_MAX).trim();
}
