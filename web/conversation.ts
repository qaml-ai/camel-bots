import type { Bot } from "../server/domain.ts";

// Withhold consent conservatively, including quoted draft instructions.
// Server/MCP authorization remains independent of this UI choice.
export function draftOnly(text: string) {
  return /\b(?:(?:keep|leave|remain|stay)\s+(?:[^.!?\n]{0,40}\s+)?offline|(?:hold\s+off|wait)\s+(?:on|before|for)\s+(?:deploy(?:ing|ment)?|publish(?:ing)?|going\s+live)|(?:do\s+not|don['’]?t|never)\s+(?:[^.!?\n]{0,60}\s+)?(?:make|push|put|take|go|send)(?:\s+[^.!?\n]{0,40})?\s+live|keep\s+(?:[^.!?\n]{0,40}\s+)?(?:a\s+)?draft|(?:do\s+not|don['’]?t)\s+(?:[^.!?\n]{0,40}\s+)?(?:go|put|make)(?:\s+it)?\s+live|not\s+(?:deploy|publish)|draft\s*(?:only|first)|(?:code|edit|build|test)\s+only|(?:do\s+not|don['’]?t|never|no)\s+(?:deploy(?:ment)?|publish(?:ing)?|release)|(?:without|before)\s+(?:deploy(?:ing|ment)?|publish(?:ing)?|releas(?:e|ing))|(?:do\s+not|don['’]?t)\s+(?:[^.!?\n]{0,60}\s+)?(?:deploy|publish))\b/i.test(
    text,
  );
}

export function commandState(bot: Bot) {
  const commands = bot.deployment?.commands;
  const release = bot.versions.find((v) => v.id === bot.deployment?.version);
  if (commands)
    return commands.releaseHash === release?.hash
      ? commands.state
      : "uncertain";
  try {
    const manifest = JSON.parse(
      (release?.files || bot.files)["bot.json"] || "{}",
    );
    if (manifest.commands?.commands?.length) return "unconfirmed";
  } catch {
    return "unconfirmed";
  }
  return "not-required";
}

export function commandOutcome(bot: Bot) {
  if (bot.deployment?.state !== "started") return "";
  const code =
    bot.deployment.mode === "mock"
      ? "Simulated code is running."
      : "Code is running.";
  switch (commandState(bot)) {
    case "pending":
      return code + " Discord commands are still syncing.";
    case "uncertain":
      return (
        code +
        " Discord commands need review. Check status in Details before retrying."
      );
    case "blocked":
      return (
        code +
        " Discord commands are blocked. Check the Discord connection in Details."
      );
    case "disabled":
      return code + " Discord command registration is disabled.";
    case "unconfirmed":
      return (
        code +
        " Discord command readiness has not been confirmed. Check status in Details."
      );
    default:
      return "";
  }
}

export function deploymentLabel(bot: Bot) {
  if (bot.deploymentAttempt) return "Checking deployment";
  if (bot.deployment?.state === "started") {
    const state = commandState(bot);
    const code = bot.deployment.mode === "mock" ? "Simulated" : "Code running";
    if (state === "pending") return code + " · commands pending";
    if (["uncertain", "unconfirmed"].includes(state))
      return code + " · commands need review";
    if (state === "disabled" || state === "blocked")
      return code + " · commands " + state;
    return bot.deployment.mode === "live" ? "Live" : "Simulated";
  }
  if (bot.deployment?.state === "stopped") return "Stopped";
  return "Draft";
}

export function confirmedRelease(bot: Bot) {
  if (bot.deploymentAttempt || bot.deployment?.state !== "started")
    return false;
  const release = bot.versions.find((v) => v.id === bot.deployment?.version);
  return Boolean(
    release &&
    bot.test?.passed &&
    release.hash === bot.test.hash &&
    (!bot.sourceRelease ||
      release.sourceRelease?.packageHash === bot.sourceRelease.packageHash) &&
    ["ready", "not-required"].includes(commandState(bot)),
  );
}
