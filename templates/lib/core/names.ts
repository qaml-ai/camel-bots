// How commands are named, shared by compose (which registers them) and core.command (which names them in copy).
import type { AnyModule } from "./module.ts";

/**
 * How commands are named. "grouped": each module's in its own group (`/<bot> level rank`), always. "single-flat": a bot
 * of one template module (core and `custom` aside) has its commands without the group (`/<bot> rank`); with two or
 * more, grouped. Modules see their own group on `event.group` either way. "single-flat" is the founder's call
 * (docs/templates/decisions.md #6).
 */
export const COMMAND_NAMES: "grouped" | "single-flat" = "single-flat";

/** Whether these modules' commands are registered without their groups. The bot's own code (`custom`) doesn't count. */
export function flatNames(modules: readonly AnyModule[]): boolean {
  return COMMAND_NAMES === "single-flat" && modules.filter(module => module.id !== "custom" && module.id !== "core").length === 1;
}

/** A module's own command as people type it after `/`, including the shared app's bot name when given. */
export function commandText(modules: readonly AnyModule[], module: AnyModule, name: string, group?: string, prefix = ""): string {
  const declared = (module.manifest?.commands ?? []).find(command => command.name === name && (group === undefined || command.group === group));
  if (!declared) throw new Error(`${module.id} has no command "${group ? `${group} ` : ""}${name}"`);
  const path = declared.group && !flatNames(modules) ? `${declared.group} ${declared.name}` : declared.name;
  return prefix ? `${prefix} ${path}` : path;
}
