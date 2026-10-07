import { lstatSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname } from "node:path";

const names: Record<string, readonly string[]> = {
  "camel-bots-source.service": ["launch.json"],
  "camel-bots-runner.service": [
    "launch.json",
    "allowances.json",
    "discord-platform.json",
    "discord.token",
    "discord-vault.key",
  ],
  "camel-bots-web.service": [
    "launch.json",
    "discord-platform.json",
    "oidc.secret",
    "discord-oauth.secret",
    "camelrun.key",
    "web.key",
  ],
};
type Metadata = Pick<Stats, "mode" | "uid" | "gid">;
export function approvedSystemdCredentialMetadata(input: {
  path: string;
  directory: string;
  file: Metadata;
  parent: Metadata;
  canonicalDirectory: string;
  credentialRoot: Metadata;
  mountInfo: string;
}) {
  const { path, directory, file, parent, credentialRoot } = input;
  const unit = basename(directory);
  if (
    directory !== "/run/credentials/" + unit ||
    input.canonicalDirectory !== directory ||
    dirname(path) !== directory ||
    !names[unit]?.includes(basename(path))
  )
    return false;
  // systemd >=254 uses ACLs: the group mode bits describe the ACL mask,
  // not access for the owning group. Accept only its immutable private mount.
  if (
    file.uid !== 0 ||
    file.gid !== 0 ||
    (file.mode & 0o7777) !== 0o440 ||
    parent.uid !== 0 ||
    parent.gid !== 0 ||
    (parent.mode & 0o7777) !== 0o550 ||
    credentialRoot.uid !== 0 ||
    credentialRoot.gid !== 0 ||
    (credentialRoot.mode & 0o022) !== 0
  )
    return false;
  return input.mountInfo.split("\n").some((line) => {
    const [mount, filesystem] = line.split(" - ");
    const fields = mount?.split(" ");
    const options = fields?.[5]?.split(",") || [];
    return (
      fields?.[4] === directory &&
      ["tmpfs", "ramfs"].includes(filesystem?.split(" ")[0]) &&
      ["ro", "nosuid", "nodev", "noexec"].every((flag) =>
        options.includes(flag),
      )
    );
  });
}
export function privateFilePermissions(path: string, info: Stats) {
  if (!info.isFile()) return false;
  if ((info.mode & 0o077) === 0) return true;
  const directory = process.env.CREDENTIALS_DIRECTORY;
  if (process.platform !== "linux" || !directory || dirname(path) !== directory)
    return false;
  try {
    const parent = lstatSync(directory),
      root = lstatSync("/run/credentials");
    if (!parent.isDirectory() || !root.isDirectory()) return false;
    return approvedSystemdCredentialMetadata({
      path,
      directory,
      file: info,
      parent,
      credentialRoot: root,
      canonicalDirectory: realpathSync(directory),
      mountInfo: readFileSync("/proc/self/mountinfo", "utf8"),
    });
  } catch {
    return false;
  }
}
