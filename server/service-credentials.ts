import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Only the service's explicitly named systemd credentials; never enumerate or
// import a general environment file. Callers supply trusted configuration.
export function serviceCredential(
  name:
    | "oidc.secret"
    | "discord-oauth.secret"
    | "camelrun.key"
    | "discord.token"
    | "discord-vault.key",
  directory = process.env.CREDENTIALS_DIRECTORY,
) {
  if (
    ![
      "oidc.secret",
      "discord-oauth.secret",
      "camelrun.key",
      "discord.token",
      "discord-vault.key",
    ].includes(name)
  )
    throw Error("Unknown service credential");
  if (
    !directory ||
    !directory.startsWith("/") ||
    resolve(directory) !== directory
  )
    throw Error("Private systemd credential directory required");
  const path = join(directory, name),
    info = lstatSync(path);
  if (
    !info.isFile() ||
    info.size < 1 ||
    info.size > 4096 ||
    (info.mode & 0o077) !== 0
  )
    throw Error("Invalid private service credential");
  const value = readFileSync(path, "utf8").trim();
  if (!value || /[\r\n\0]/.test(value))
    throw Error("Invalid private service credential");
  return value;
}
