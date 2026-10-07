import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  chmodSync,
  lstatSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approvedSystemdCredentialMetadata,
  privateFilePermissions,
} from "../server/private-file.ts";

test("systemd ACL-backed credentials require exact root-owned immutable service mount", () => {
  const directory = "/run/credentials/camel-bots-source.service";
  const input = {
    directory,
    path: directory + "/launch.json",
    canonicalDirectory: directory,
    file: { uid: 0, gid: 0, mode: 0o100440 },
    parent: { uid: 0, gid: 0, mode: 0o40550 },
    credentialRoot: { uid: 0, gid: 0, mode: 0o40755 },
    mountInfo: `123 11 0:45 / ${directory} ro,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw,mode=700\n`,
  };
  assert.equal(approvedSystemdCredentialMetadata(input), true);
  for (const change of [
    { directory: "/tmp/camel-bots-source.service" },
    { path: directory + "/unapproved.secret" },
    { canonicalDirectory: "/tmp/redirected" },
    {
      directory: "/run/credentials/unrelated.service",
      path: "/run/credentials/unrelated.service/launch.json",
    },
    { path: directory + "/../launch.json" },
    { file: { ...input.file, mode: 0o100444 } },
    { file: { ...input.file, mode: 0o100660 } },
    { file: { ...input.file, uid: 997 } },
    { file: { ...input.file, gid: 997 } },
    { parent: { ...input.parent, mode: 0o40770 } },
    { parent: { ...input.parent, uid: 997 } },
    { credentialRoot: { ...input.credentialRoot, mode: 0o40777 } },
    { mountInfo: input.mountInfo.replace(" ro,", " rw,") },
    { mountInfo: input.mountInfo.replace("nosuid,", "") },
    { mountInfo: input.mountInfo.replace("nodev,", "") },
    { mountInfo: input.mountInfo.replace("noexec,", "") },
    { mountInfo: input.mountInfo.replace("- tmpfs", "- ext4") },
    { mountInfo: "" },
  ])
    assert.equal(
      approvedSystemdCredentialMetadata({ ...input, ...change }),
      false,
    );
});
test("ordinary files still reject group/world access and symlinks", () => {
  const directory = mkdtempSync(join(tmpdir(), "camel-private-file-"));
  try {
    const path = join(directory, "fixture.secret");
    writeFileSync(path, "synthetic", { mode: 0o600 });
    assert.equal(privateFilePermissions(path, lstatSync(path)), true);
    chmodSync(path, 0o440);
    assert.equal(privateFilePermissions(path, lstatSync(path)), false);
    chmodSync(path, 0o644);
    assert.equal(privateFilePermissions(path, lstatSync(path)), false);
    chmodSync(path, 0o600);
    const link = join(directory, "link.secret");
    symlinkSync(path, link);
    assert.equal(privateFilePermissions(link, lstatSync(link)), false);
    assert.equal(
      privateFilePermissions(directory, lstatSync(directory)),
      false,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
