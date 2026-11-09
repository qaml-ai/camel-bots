/** Defaults used by ctx.crypto.hmac and the platform's Roblox/ER:LC clients, without ctx.fetch. */
export const NON_FETCH_SECRETS = ["GITHUB_WEBHOOK_SECRET", "STRIPE_WEBHOOK_SECRET", "ROBLOX_GAME_SECRET", "ROBLOX_API_KEY", "ERLC_SERVER_KEY"];

/** Empty hosts mean HMAC/platform use only. NULL is reserved for legacy secrets. */
export const unboundSecret = (secret: { name: string; hosts: string[] | null }) => secret.hosts === null && !NON_FETCH_SECRETS.includes(secret.name);

// Common multi-label public suffixes. Single-label suffixes are rejected by the two-label minimum.
const PUBLIC_SUFFIXES = new Set(["co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp", "co.in", "com.br", "com.cn", "com.mx", "co.za", "github.io", "appspot.com", "pages.dev", "workers.dev"]);
const HOST_ERROR = "Use a public hostname like api.stripe.com or *.example.com, not a public suffix or private address";

/** URL has already canonicalized alternate IPv4 spellings and compressed IPv6. */
function publicIp(host: string): boolean | null {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b, c] = host.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a! >= 224 || a === 100 && b! >= 64 && b! <= 127 ||
      a === 169 && b === 254 || a === 172 && b! >= 16 && b! <= 31 ||
      a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2) || b === 88 && c === 99) ||
      a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) || a === 203 && b === 0 && c === 113);
  }
  if (!host.startsWith("[")) return null;
  const [left, right] = host.slice(1, -1).split("::");
  const groups = (text = "") => text ? text.split(":") : [];
  const start = groups(left), end = groups(right);
  const all = right === undefined ? start : [...start, ...Array(8 - start.length - end.length).fill("0"), ...end];
  const n = BigInt(`0x${all.map(group => group.padStart(4, "0")).join("")}`);
  const within = (prefix: bigint, bits: number) => n >> BigInt(128 - bits) === prefix >> BigInt(128 - bits);
  if (within(0n, 96) || within(0xfc00n << 112n, 7) || within(0xfe80n << 112n, 10) ||
      within(0xfec0n << 112n, 10) || within(0xff00n << 112n, 8) ||
      within(0x20010db8n << 96n, 32) || within(0x20010000n << 96n, 32) ||
      within(0x0064ff9b0001n << 80n, 48) || within(0x0100n << 112n, 64)) return false;
  // IPv4-mapped, NAT64 and 6to4 addresses must also have a public embedded IPv4 address.
  const v4 = within(0xffffn << 32n, 96) || within(0x0064ff9bn << 96n, 96) ? Number(n & 0xffffffffn)
    : within(0x2002n << 112n, 16) ? Number((n >> 80n) & 0xffffffffn) : null;
  return v4 === null || publicIp([v4 >>> 24, (v4 >>> 16) & 255, (v4 >>> 8) & 255, v4 & 255].join(".")) === true;
}

export function normalizeSecretHosts(hosts: readonly string[] = []): string[] {
  return [...new Set(hosts.map(value => {
    const host = value.trim().toLowerCase().replace(/\.$/, "");
    const name = host.startsWith("*.") ? host.slice(2) : host;
    if (/[/@?#\\\s]/.test(name) || name.includes(":") && !/^\[[0-9a-f:]+\]$/.test(name)) throw new Error(HOST_ERROR);
    let canonical: string;
    try { canonical = new URL(`https://${name}`).hostname; } catch { throw new Error(HOST_ERROR); }
    const ip = publicIp(canonical);
    if (ip !== null) {
      if (!ip || host.startsWith("*.")) throw new Error(HOST_ERROR);
      return canonical;
    }
    const labels = name.split(".");
    if (name.length > 253 || labels.length < 2 || PUBLIC_SUFFIXES.has(name) ||
        name.endsWith(".localhost") || name.endsWith(".local") ||
        !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw new Error(HOST_ERROR);
    return host;
  }))];
}

export function secretHostMatches(hostname: string, rule: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return rule.startsWith("*.") ? host.endsWith(rule.slice(1)) && host !== rule.slice(2) : host === rule;
}
