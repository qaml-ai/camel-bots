import type { Bot } from "@/api/types";
import type { InputOutcome } from "./inputs";
import { toolName } from "./steps";

/**
 * An approval card's words (docs/discord-ui.md), written from the call itself, its tool and arguments (camelRun's
 * `detail.tool` and `detail.arguments`), never from the input's message ("Allow bot__publish_bot to run?") or the
 * model's: "Publish mochi's changes?", with what it does in plain words and the button that does it.
 */
export interface ApprovalWords {
  title: string;
  detail: string;
  /** The button that lets it run, and its colour. */
  confirm: string;
  tone: "green" | "blurple" | "danger";
  /** While it runs. */
  busy: string;
  /** Once it ran. */
  done: string;
  /** Not now, or the person said no. */
  declined: string;
  /** It ran and failed. */
  failed: string;
}

type CardBot = Pick<Bot, "name" | "status" | "bindings" | "releasedVersion">;

export function approvalWords(tool: string, args: Record<string, unknown>, bot: CardBot | null, result?: Record<string, unknown>): ApprovalWords {
  const name = bot?.name ?? (typeof (result?.bot as { name?: unknown } | undefined)?.name === "string" ? (result!.bot as { name: string }).name : "this bot");
  const version = typeof args.version === "number" ? args.version : typeof result?.version === "number" ? result.version : null;
  const v = version === null ? "" : ` v${version}`;
  switch (toolName(tool)) {
    case "rollback_bot":
      return {
        title: version === null ? `Go back to an earlier version of ${name}?` : `Go back to v${version}?`,
        detail: `${name} uses ${version === null ? "it" : `v${version}`} in Discord right away. Saved data stays as it is; only the code goes back.`,
        confirm: version === null ? "Go back" : `Go back to v${version}`,
        tone: "blurple",
        busy: "Going back…",
        done: `You went back to${v || " it"}`,
        declined: "Kept the current version",
        failed: "Didn't go back",
      };
    case "delete_bot":
      return {
        title: `Delete ${name}?`,
        detail: `This erases ${name} for good: its code, its versions and what it saved. It stops answering in Discord.`,
        confirm: `Delete ${name}`,
        tone: "danger",
        busy: "Deleting…",
        done: `You deleted ${name}`,
        declined: `Kept ${name}`,
        failed: "Didn't delete",
      };
    default: {
      const [first, ...rest] = bot?.bindings ?? [];
      const detail =
        bot?.status === "paused"
          ? `Saves the changes as a new version. ${name} stays paused until you resume it.`
          : first
            ? `${name} in #${first.channelName}${rest.length ? ` and ${rest.length} more ${rest.length === 1 ? "channel" : "channels"}` : ""} switches to the changes you just tried.`
            : "Saves the changes as a new version, ready to add to Discord.";
      return {
        title: `Publish ${name}'s changes?`,
        detail,
        confirm: "Publish",
        tone: "green",
        busy: "Publishing…",
        done: version === null ? "You published it" : `You published v${version}`,
        declined: "Not published",
        failed: "Didn't publish",
      };
    }
  }
}

/** A card's call that closed without an answer, in plain words; null when it was answered (or still waits). */
export function closedWords(outcome: InputOutcome): string | null {
  if (outcome === "superseded") return "Not answered: you sent a new message";
  if (outcome === "expired") return "Not answered in time";
  if (outcome === "cancelled") return "Stopped before you answered";
  return null;
}
