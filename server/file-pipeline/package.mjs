import { createHash } from "node:crypto";

export const LIMITS = Object.freeze({
  maxFiles: 64,
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
  maxPackageBytes: 3 * 1024 * 1024,
  maxPathBytes: 240,
  maxDepth: 16,
  maxMs: 20_000,
  pageSize: 32,
});
export const hash = (data) => createHash("sha256").update(data).digest("hex");
export const json = (value) => Buffer.from(JSON.stringify(value));
export function fail(code) {
  throw Object.assign(new Error(code), { code });
}
export function guard(limits = LIMITS, signal) {
  const until = performance.now() + limits.maxMs;
  return () => {
    if (signal?.aborted) fail("ABORTED");
    if (performance.now() >= until) fail("TIME_LIMIT");
  };
}
export async function bounded(action, check, remainingMs = LIMITS.maxMs) {
  check();
  let timer;
  try {
    const result = await Promise.race([
      Promise.resolve().then(action),
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              Object.assign(new Error("TIME_LIMIT"), { code: "TIME_LIMIT" }),
            ),
          remainingMs,
        );
      }),
    ]);
    check();
    return result;
  } finally {
    clearTimeout(timer);
  }
}
export function pathKey(value, limits = LIMITS) {
  if (
    typeof value !== "string" ||
    !value ||
    Buffer.byteLength(value) > limits.maxPathBytes ||
    value !== value.normalize("NFC") ||
    /[\\%:\x00-\x1f\x7f]/.test(value) ||
    value.startsWith("/")
  )
    fail("UNSAFE_PATH");
  const parts = value.split("/");
  if (
    parts.length > limits.maxDepth ||
    parts.some(
      (p) =>
        !p ||
        p === "." ||
        p === ".." ||
        /[. ]$/.test(p) ||
        /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p),
    )
  )
    fail("UNSAFE_PATH");
  return value;
}
function contentType(value) {
  if (
    typeof value !== "string" ||
    value.length > 120 ||
    !/^[\w.+-]+\/[\w.+-]+(?:; ?charset=[\w-]+)?$/.test(value)
  )
    fail("UNSAFE_CONTENT_TYPE");
  return value;
}
function exactKeys(value, keys) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== [...keys].sort().join(",")
  )
    fail("INVALID_PACKAGE");
}

// Deterministic, uncompressed JSON/base64 container: no archive extraction at all.
export function makePackage(entries, limits = LIMITS, check = guard(limits)) {
  if (!Array.isArray(entries) || entries.length > limits.maxFiles)
    fail("FILE_COUNT_LIMIT");
  const seen = new Set();
  let total = 0;
  const ordered = entries
    .map((entry) => {
      check();
      const path = pathKey(entry.path, limits);
      const folded = path.toLowerCase();
      if (seen.has(folded)) fail("DUPLICATE_PATH");
      seen.add(folded);
      if (entry.type !== "file") fail("UNSAFE_FILE_TYPE");
      const data = Buffer.from(entry.data);
      if (data.length > limits.maxFileBytes) fail("FILE_SIZE_LIMIT");
      total += data.length;
      if (total > limits.maxTotalBytes) fail("TOTAL_SIZE_LIMIT");
      return {
        path,
        type: "file",
        size: data.length,
        contentType: contentType(entry.contentType),
        sha256: hash(data),
        data,
      };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifest = {
    schema: 1,
    files: ordered.map(({ data, ...meta }) => meta),
    totalBytes: total,
  };
  const manifestHash = hash(json(manifest));
  const bytes = json({
    format: "camel-project-v1",
    manifest,
    files: ordered.map((e) => ({
      path: e.path,
      base64: e.data.toString("base64"),
    })),
  });
  if (bytes.length > limits.maxPackageBytes) fail("PACKAGE_SIZE_LIMIT");
  check();
  return {
    bytes,
    manifest,
    manifestHash,
    packageHash: hash(bytes),
    release: `release:sha256:${manifestHash}`,
  };
}

export function validatePackage(bytes, limits = LIMITS, check = guard(limits)) {
  check();
  if (!(bytes instanceof Uint8Array) || bytes.length > limits.maxPackageBytes)
    fail("PACKAGE_SIZE_LIMIT");
  let value;
  try {
    value = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    fail("INVALID_PACKAGE");
  }
  exactKeys(value, ["format", "manifest", "files"]);
  if (value.format !== "camel-project-v1") fail("UNSUPPORTED_ARCHIVE");
  exactKeys(value.manifest, ["schema", "files", "totalBytes"]);
  if (
    value.manifest.schema !== 1 ||
    !Array.isArray(value.files) ||
    !Array.isArray(value.manifest.files) ||
    value.files.length !== value.manifest.files.length ||
    value.files.length > limits.maxFiles
  )
    fail("INVALID_PACKAGE");
  const entries = value.files.map((file, i) => {
    check();
    exactKeys(file, ["path", "base64"]);
    const meta = value.manifest.files[i];
    exactKeys(meta, ["path", "type", "size", "contentType", "sha256"]);
    if (
      typeof file.base64 !== "string" ||
      file.base64.length > Math.ceil(limits.maxFileBytes / 3) * 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        file.base64,
      )
    )
      fail("INVALID_BASE64");
    const data = Buffer.from(file.base64, "base64");
    if (
      file.path !== meta.path ||
      data.toString("base64") !== file.base64 ||
      data.length !== meta.size ||
      hash(data) !== meta.sha256
    )
      fail("HASH_MISMATCH");
    return {
      path: file.path,
      type: meta.type,
      contentType: meta.contentType,
      data,
    };
  });
  const canonical = makePackage(entries, limits, check);
  // Reject alternate encodings, duplicate JSON keys, unknown fields, unsorted entries.
  if (!canonical.bytes.equals(Buffer.from(bytes)))
    fail("NON_CANONICAL_PACKAGE");
  return { ...canonical, entries };
}

export async function exportVolume(volume, prefix, limits = LIMITS, signal) {
  pathKey(prefix, limits);
  const check = guard(limits, signal);
  const until = performance.now() + limits.maxMs;
  const call = (action) =>
    bounded(action, check, Math.max(1, until - performance.now()));
  async function listing() {
    const rows = [];
    let after;
    const cursors = new Set();
    let total = 0;
    do {
      const page = await call(() =>
        volume.list({ prefix: prefix + "/", after, limit: limits.pageSize }),
      );
      if (!Array.isArray(page.files) || page.files.length > limits.pageSize)
        fail("INVALID_LISTING");
      for (const row of page.files) {
        check();
        // Live 0.15.0 returns volume-rooted /project/file paths even when the
        // prefix argument is relative. Strip exactly that one API root slash;
        // package paths remain strictly relative and are never normalized.
        const path =
          typeof row.path === "string" && row.path.startsWith("/")
            ? row.path.slice(1)
            : row.path;
        if (typeof path !== "string" || !path.startsWith(prefix + "/"))
          fail("OUTSIDE_PREFIX");
        pathKey(path, limits);
        pathKey(path.slice(prefix.length + 1), limits);
        if (row.type !== undefined && row.type !== "file")
          fail("UNSAFE_FILE_TYPE");
        if (
          !Number.isSafeInteger(row.size) ||
          row.size < 0 ||
          row.size > limits.maxFileBytes
        )
          fail("FILE_SIZE_LIMIT");
        if (!Number.isSafeInteger(row.version) || row.version < 1)
          fail("INVALID_VERSION");
        total += row.size;
        if (total > limits.maxTotalBytes) fail("TOTAL_SIZE_LIMIT");
        rows.push({
          path,
          size: row.size,
          version: row.version,
          contentType: row.contentType,
        });
        if (rows.length > limits.maxFiles) fail("FILE_COUNT_LIMIT");
      }
      after = page.next;
      if (after && (typeof after !== "string" || cursors.has(after)))
        fail("INVALID_CURSOR");
      if (after) cursors.add(after);
      if (!page.files.length && after) fail("INVALID_CURSOR");
    } while (after);
    return rows.sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
  }
  const before = await listing();
  const entries = [];
  for (const row of before) {
    // A bounded range caps the response even if the file grows after listing.
    const read = await call(() =>
      volume.read(row.path, { range: [0, limits.maxFileBytes + 1] }),
    );
    if (
      read.version !== row.version ||
      read.data.length !== row.size ||
      read.contentType !== row.contentType
    )
      fail("SOURCE_CHANGED");
    entries.push({
      path: row.path.slice(prefix.length + 1),
      type: "file",
      contentType: row.contentType,
      data: read.data,
    });
  }
  if (!json(before).equals(json(await listing()))) fail("SOURCE_CHANGED");
  return makePackage(entries, limits, check);
}
