import type { Mount } from "@camelai/run";

// Provider mount records use rooted volume subpaths. Compare directory meaning,
// retaining exact volume, workspace destination, mode and complete mount count.
// Never resolve traversal, encoded paths, or a different directory into a match.
const subpath = (value: unknown) =>
  value === undefined || value === ""
    ? ""
    : typeof value === "string" &&
        /^\/?[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?$/.test(value)
      ? value.replace(/^\//, "").replace(/\/$/, "")
      : undefined;
export function sameSourceMounts(actual: unknown, expected: Mount[]) {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every(
      (m, i) =>
        m &&
        m.volumeId === expected[i].volumeId &&
        m.path === expected[i].path &&
        subpath(m.subpath) !== undefined &&
        subpath(m.subpath) === subpath(expected[i].subpath) &&
        m.mode === expected[i].mode,
    )
  );
}
export async function verifyBuilderSourceMounts(
  runtime: {
    mounts: (id: string) => Promise<Mount[]>;
    setMounts: (id: string, mounts: Mount[]) => Promise<Mount[]>;
  },
  id: string,
  expected: Mount[],
) {
  if (sameSourceMounts(await runtime.mounts(id), expected))
    return { verified: true, replaced: false };
  await runtime.setMounts(id, expected);
  if (!sameSourceMounts(await runtime.mounts(id), expected))
    throw Error("Builder source mounts do not match");
  return { verified: true, replaced: true };
}
