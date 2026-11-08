/** Host rules shared by the secret form, API and runtime. No URLs, ports or bare wildcards. */
export function normalizeSecretHosts(hosts: readonly string[]): string[] {
  if (!hosts.length) throw new Error("Add the hosts this secret is for");
  return [...new Set(hosts.map(value => {
    const host = value.trim().toLowerCase().replace(/\.$/, "");
    const name = host.startsWith("*.") ? host.slice(2) : host;
    if (name.length > 253 || !name.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
      throw new Error("Use hostnames like api.stripe.com or *.example.com");
    }
    return host;
  }))];
}

export function secretHostMatches(hostname: string, rule: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return rule.startsWith("*.") ? host.endsWith(rule.slice(1)) && host !== rule.slice(2) : host === rule;
}
