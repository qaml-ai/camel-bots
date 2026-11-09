/** Defaults used by ctx.crypto.hmac and the platform's Roblox/ER:LC clients, without ctx.fetch. */
export const NON_FETCH_SECRETS = ["GITHUB_WEBHOOK_SECRET", "STRIPE_WEBHOOK_SECRET", "ROBLOX_GAME_SECRET", "ROBLOX_API_KEY", "ERLC_SERVER_KEY"];

/** Empty hosts mean HMAC/platform use only. NULL is reserved for legacy secrets. */
export const unboundSecret = (secret: { name: string; hosts: string[] | null }) => secret.hosts === null && !NON_FETCH_SECRETS.includes(secret.name);

// Common multi-label public suffixes. Single-label suffixes are rejected by the two-label minimum.
const PUBLIC_SUFFIXES = new Set(["co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp", "co.in", "com.br", "com.cn", "com.mx", "co.za", "github.io", "appspot.com", "pages.dev", "workers.dev"]);
const HOST_ERROR = "Use a public hostname like api.stripe.com or *.example.com, not a public suffix or private address";

export function normalizeSecretHosts(hosts: readonly string[] = []): string[] {
  return [...new Set(hosts.map(value => {
    const host = value.trim().toLowerCase().replace(/\.$/, "");
    const name = host.startsWith("*.") ? host.slice(2) : host;
    const labels = name.split(".");
    if (name.length > 253 || labels.length < 2 || PUBLIC_SUFFIXES.has(name) ||
        name.endsWith(".localhost") || name.endsWith(".local") ||
        !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        /^[0-9.]+$/.test(name) || /^0x[0-9a-f]+$/i.test(labels.at(-1)!)) throw new Error(HOST_ERROR);
    const canonical = new URL(`https://${name}`).hostname;
    if (/^[0-9.]+$/.test(canonical) || canonical.startsWith("[")) throw new Error(HOST_ERROR);
    return host;
  }))];
}

export function secretHostMatches(hostname: string, rule: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return rule.startsWith("*.") ? host.endsWith(rule.slice(1)) && host !== rule.slice(2) : host === rule;
}
