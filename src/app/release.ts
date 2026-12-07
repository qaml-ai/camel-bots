/** A container runtime may report an image by tag or digest. Keep a commit label when available, else identify the digest honestly. */
export function releaseSha(gitSha?: string, metadata?: { Image?: string; ImageID?: string; Labels?: Record<string, string> }): string | null {
  if (gitSha) return gitSha;
  const tag = (image?: string) => {
    const name = image?.split("@")[0];
    return name && name.lastIndexOf(":") > name.lastIndexOf("/") && !name.startsWith("sha256:")
      ? name.slice(name.lastIndexOf(":") + 1) || undefined : undefined;
  };
  const revision = tag(metadata?.Image) || tag(metadata?.ImageID)
    || metadata?.Labels?.["org.opencontainers.image.revision"] || metadata?.Labels?.["org.label-schema.vcs-ref"];
  if (revision) return revision;
  const digest = /(?:^|@)sha256:([a-f\d]+)/i.exec(metadata?.Image ?? "")
    ?? /(?:^|@)sha256:([a-f\d]+)/i.exec(metadata?.ImageID ?? "");
  return digest ? `sha256:${digest[1].slice(0, 12)}` : null;
}
