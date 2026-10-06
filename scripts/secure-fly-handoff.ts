// User-operated only. Never invoke this script through an assistant tool to
// create credentials or import Discord secrets without separate authorization.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { createInterface } from "node:readline/promises";

export const target = {
  app: "camel-bots-test-20261006-c28b240c",
  org: "personal",
  apiOrg: "miguel-salinas-549",
  network: "bot-camel-test-20261006-c28b240c",
  login: "miguel@camelai.com",
  guild: "1556799757756661770",
  flyctl: "/Users/miguelsalinas/.fly/bin/flyctl",
};
type CallOptions = { input?: string; token?: string };
type FlyCall = (args: string[], options?: CallOptions) => string;
class HandoffError extends Error {}
function callFly(args: string[], options: CallOptions = {}) {
  const env = { ...process.env };
  delete env.FLY_API_TOKEN;
  delete env.FLY_ACCESS_TOKEN;
  if (options.token) env.FLY_API_TOKEN = options.token;
  const result = spawnSync(target.flyctl, args, {
    env,
    input: options.input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 60000,
    maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0)
    throw new HandoffError("Fly command failed; its output was withheld.");
  return result.stdout;
}
function secureFile(path: string) {
  const metadata = lstatSync(path);
  if (!metadata.isFile() || (metadata.mode & 0o777) !== 0o600)
    throw new HandoffError(
      "Credential files must be regular files with mode 600.",
    );
  const content = readFileSync(path, "utf8");
  try {
    return { content, env: parseEnv(content) };
  } catch {
    throw new HandoffError(
      "Credential file could not be parsed; contents were withheld.",
    );
  }
}
async function confirmUser(importOnly: boolean) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new HandoffError("Run this yourself in an interactive Terminal.");
  const phrase = importOnly ? "IMPORT ONLY" : "CREATE AND IMPORT";
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return (
      (await prompt.question(
        `Type ${phrase} to perform these credential actions: `,
      )) === phrase
    );
  } finally {
    prompt.close();
  }
}
export async function runHandoff({
  root = resolve(dirname(fileURLToPath(import.meta.url)), ".."),
  importOnly = false,
  fly = callFly,
  confirm = () => confirmUser(importOnly),
  log = console.log,
}: {
  root?: string;
  importOnly?: boolean;
  fly?: FlyCall;
  confirm?: () => Promise<boolean>;
  log?: (message: string) => void;
} = {}) {
  log(`Target: ${target.app}, org ${target.org}, network ${target.network}.`);
  log(
    importOnly
      ? "Stage Discord secrets using the Fly token already in .env.local."
      : "Create a two-hour app-scoped Fly token, save it in .env.local, and stage Discord secrets.",
  );
  log(
    "Secrets stay in private files, process memory/environment and CLI stdin; values and CLI output are never displayed. No Machine, volume or live mode is enabled.",
  );
  if (!(await confirm())) {
    log("Cancelled; no credential files read and no Fly commands run.");
    return;
  }
  const envPath = join(root, ".env.local");
  const local = secureFile(envPath);
  const discord = secureFile(join(root, ".data", "discord-secrets.env")).env;
  if (
    !discord.DISCORD_TOKEN ||
    !/^[A-Za-z0-9._-]+$/.test(discord.DISCORD_TOKEN) ||
    discord.DISCORD_GUILD_ID !== target.guild
  )
    throw new HandoffError(
      "Discord entry is missing, malformed or has the wrong guild; values withheld.",
    );
  let token = local.env.FLY_API_TOKEN?.trim();
  if (!importOnly && token)
    throw new HandoffError(
      "A Fly token is already present. Do not create another; use --import-only to resume staging.",
    );
  if (importOnly && !token)
    throw new HandoffError("Import-only needs the previously saved Fly token.");
  function safeCall(args: string[], options?: CallOptions) {
    try {
      return fly(args, options);
    } catch {
      throw new HandoffError("Fly command failed; its output was withheld.");
    }
  }
  if (safeCall(["auth", "whoami"]).trim() !== target.login)
    throw new HandoffError(
      "CLI account does not match Miguel; no credential action performed.",
    );
  let apps;
  try {
    apps = JSON.parse(
      safeCall(["apps", "list", "--org", target.org, "--json"]),
    );
  } catch {
    throw new HandoffError(
      "Could not verify target app metadata; output withheld.",
    );
  }
  const app = Array.isArray(apps)
    ? apps.find((a) => a.Name === target.app)
    : undefined;
  if (app?.Network !== target.network || app?.Organization?.Slug !== target.org)
    throw new HandoffError(
      "Target app organization/private network mismatch; no credential action performed.",
    );
  if (!importOnly) {
    const raw = safeCall([
      "tokens",
      "create",
      "deploy",
      "--app",
      target.app,
      "--name",
      "camel-bots-test",
      "--expiry",
      "2h",
      "--json",
    ]);
    try {
      token = JSON.parse(raw).token;
    } catch {
      throw new HandoffError(
        "Token creation returned unexpected JSON; output withheld. Reconcile app tokens before retrying.",
      );
    }
    if (typeof token !== "string" || !token.trim() || /[\r\n"\\]/.test(token))
      throw new HandoffError(
        "Token output was unexpected; withheld. Reconcile app tokens before retrying.",
      );
    const revised =
      local.content
        .replace(
          /^(?:export\s+)?(?:FLY_API_TOKEN|FLY_ORG)\s*=.*(?:\r?\n|$)/gm,
          "",
        )
        .trimEnd() + `\nFLY_API_TOKEN="${token}"\nFLY_ORG=${target.apiOrg}\n`;
    const temporary = join(root, `.env.local.secure-tmp-${randomUUID()}`);
    try {
      if (readFileSync(envPath, "utf8") !== local.content)
        throw new Error("Concurrent env edit");
      writeFileSync(temporary, revised, { flag: "wx", mode: 0o600 });
      renameSync(temporary, envPath);
    } catch {
      throw new HandoffError(
        "Token was created but could not be saved. Reconcile app tokens before retrying; output withheld.",
      );
    } finally {
      rmSync(temporary, { force: true });
    }
    log(
      "Two-hour app-scoped Fly token saved privately; live Fly remains disabled.",
    );
  }
  try {
    safeCall(["secrets", "import", "--app", target.app, "--stage"], {
      token,
      input: `DISCORD_TOKEN=${discord.DISCORD_TOKEN}\nDISCORD_GUILD_ID=${target.guild}\n`,
    });
  } catch {
    throw new HandoffError(
      "Fly token is saved, but Discord staging failed. Use --import-only to resume; CLI output withheld.",
    );
  }
  log(
    "Discord secrets staged on the exact test app. No deployment or live message occurred. Tell Codex done; never paste keys.",
  );
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log(
      "User-run handoff: node --import tsx scripts/secure-fly-handoff.ts [--import-only]. Creates/saves a two-hour app token and stages Discord secrets after typed confirmation. --import-only resumes staging without creating a token. Help reads no secrets and makes no requests.",
    );
  } else if (args.some((arg) => arg !== "--import-only")) {
    console.error("Unsupported arguments; no action performed.");
    process.exitCode = 1;
  } else {
    runHandoff({ importOnly: args.includes("--import-only") }).catch(
      (error) => {
        console.error(
          error instanceof HandoffError
            ? error.message
            : "Secure handoff stopped; sensitive output withheld.",
        );
        process.exitCode = 1;
      },
    );
  }
}
