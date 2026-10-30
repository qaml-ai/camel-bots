// /help: every module's commands, from their manifests, so it stays right as modules come and go.
import type { Command, LayoutMessage } from "camel-bots";
import type { AnyModule } from "./module.ts";
import { card } from "./ui.ts";
import { fitText } from "./text.ts";

/** How a command is typed after the bot's own command (shared app) or `/` (own app): "level rank". */
export function commandPath(command: Command): string {
  return command.group ? `${command.group} ${command.name}` : command.name;
}

/** /help, from the commands as the bot registers them (`registered`: with or without their groups, compose.ts). */
export function helpCard(modules: readonly AnyModule[], registered: ReadonlyArray<{ module: AnyModule; registered: Command }>): LayoutMessage {
  const sections: string[] = [];
  for (const module of modules) {
    const commands = registered.filter(route => route.module === module).map(route => route.registered);
    if (!commands.length) continue;
    const lines = commands.map(command => `\`${commandPath(command)}\` ${command.description}${command.requires ? " *(staff)*" : ""}`);
    sections.push(fitText(`### ${module.title}\n${lines.join("\n")}`, 900));
  }
  return card({
    title: "What I can do",
    text: sections.length ? sections : ["I have no commands yet."],
    footer: "Type / and pick this bot's command to use these.",
    ephemeral: true,
  });
}
