import { createHash, createHmac, createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../db.ts";
import { escapeHtml } from "./http.ts";
import { page } from "./page.ts";
import type { Auth } from "./auth.ts";
import { localPath } from "./auth.ts";
import { PRIVACY_URL, TERMS_URL, TERMS_VERSION } from "../shared/legal.ts";
import { opsEvent } from "../ops/events.ts";
import { TOKEN_IN_MESSAGE, containsToken } from "../discord/apps.ts";
import { clientOfAgent, type OAuthClient, type OAuthCounts, type OAuthStep } from "./oauth-counts.ts";
import { clientIp } from "./client-limit.ts";
import { ACCOUNT_BANNED } from "../app/bans.ts";

/** Kept here for the modules that import it from here (it moved to client-limit.ts, which sign-in can import). */
export { clientIp };

/**
 * camel bots as an OAuth 2.1 authorization server for its MCP endpoint (/mcp, src/api/mcp.ts), as MCP's authorization
 * spec asks (ported from camelRun's src/oauth.ts): protected-resource metadata (RFC 9728), authorization server metadata
 * (RFC 8414), dynamic client registration (RFC 7591), the authorization code flow with PKCE (S256 only), refresh tokens
 * that rotate (a reused one ends its grant, but within REFRESH_GRACE_MS of its rotation gets the same successor), and
 * revocation (RFC 7009). People sign in with the web app's session (Discord), or with an email and password where an
 * operator gave their account one (src/api/passwords.ts), and consent on a page of ours. Access tokens are opaque and
 * act for that person at one resource only, until they expire or the grant is revoked: /mcp (scope bots), or the
 * team's operations endpoint /ops/mcp (scope ops, src/ops/mcp.ts), which only `opsUsers` may consent to.
 * The authorization request's `resource` (RFC 8707) picks it, or else its scope; a token of one is refused at the other.
 *
 * Clients have no rows: a client_id is its registration, signed, and a confidential client's secret is an HMAC of its id
 * (keys derived from SESSION_SECRET). Each registration's id carries a random nonce, so registering the same metadata
 * again makes another client, never one whose secret is someone else's.
 *
 * Each step a client takes is counted by hour (`counts`, src/api/oauth-counts.ts): the metadata, registration, the
 * authorization page, the consent form and the token endpoint, by client and how it went. Not the team's operations
 * (resource ops) where the request says it is for them, but someone off the team refused it (not_team). A request
 * that doesn't say (a registration, the server's metadata, another site's consent form, a token request refused
 * before its grant is read that names no resource) is counted whoever sent it.
 */
export interface OAuthConfig {
  db: Db;
  auth: Auth;
  /** Where browsers reach the app (the issuer), and the other URLs it answers at, where /mcp is too. */
  publicUrl: string;
  publicAliases?: string[];
  /** SESSION_SECRET: client ids are signed, and client secrets derived, with keys made from it. */
  secret: string;
  /** The users who may connect to /ops/mcp (OPS_MCP_USERS); nobody without it. */
  opsUsers?: ReadonlySet<string>;
  /** Where the steps are counted: the node's, which its minute tick flushes. */
  counts: OAuthCounts;
}

/**
 * The consent page's "What should your first bot do?" for /mcp (src/api/mcp.ts sets it): offered to someone with no
 * bots who never had one started there; Allow starts camel-builder on their idea, a starter or their own words.
 */
export interface FirstBuild {
  starters: ReadonlyArray<{ label: string; description: string }>;
  offered(owner: string): Promise<boolean>;
  start(owner: { id: string; name: string }, idea: string): Promise<void>;
}

export const SCOPE = "bots";
/** What a grant's tokens act on, its scope, and where. */
export type Resource = "bots" | "ops";
export const RESOURCES: Record<Resource, { scope: string; path: string }> = { bots: { scope: SCOPE, path: "/mcp" }, ops: { scope: "ops", path: "/ops/mcp" } };
export const ACCESS_TOKEN_MS = 3600_000;
export const REFRESH_TOKEN_MS = 30 * 86_400_000;
export const REFRESH_GRACE_MS = 10_000;
const CODE_MS = 600_000;
const ACCESS = "cbo_", REFRESH = "cbr_", CODE = "cbc_";
const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"] as const;
type AuthMethod = typeof AUTH_METHODS[number];
interface Client { name: string; redirectUris: string[]; method: AuthMethod; nonce: string; scopes?: Resource[] }
interface AuthorizationRequest { client: Client; clientId: string; redirectUri: string; state?: string; challenge: string; resource: Resource; scopes: Resource[] }
/** What a token request turned out to be, as far as it got: for counting it. */
interface TokenSeen { grant?: "code" | "refresh" | "other"; client?: Client; resource?: Resource }
/** Who an access token acts for. */
export interface McpPrincipal { owner: string; grantId: string; /** The client's registered name (ChatGPT's, say): for logs. */ client: string }

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const b64 = (value: string | Buffer) => Buffer.from(value).toString("base64url");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/**
 * The sign-up source of an account made signing in for MCP client `name` (the name it registered with): chatgpt, codex
 * or mcp. The same rule as src/ops/queries.ts SIGNUP_SOURCE_SQL's fallback for older accounts.
 */
export function mcpSignupRef(name: string): "chatgpt" | "codex" | "mcp" {
  const lower = name.toLowerCase();
  return lower.includes("chatgpt") ? "chatgpt" : lower.includes("codex") ? "codex" : "mcp";
}
/** The consent form's field with the Terms' version it showed (TERMS_VERSION), when it asked them to agree. */
const TERMS_FIELD = "terms_version";
/** The consent form's first-bot fields (FirstBuild): the person's words, and the starter picked (its index). */
const IDEA_FIELD = "idea", STARTER_FIELD = "starter";
const IDEA_CHARS = 1_000;
/**
 * The authorization request's parameters (what `authorization()` reads): the consent form carries these, once each,
 * and nothing else of the address. Anything else there (a `decision=allow` someone put in a link, say) would be sent
 * with the form ahead of the button pressed.
 */
const AUTHORIZATION_PARAMS = ["response_type", "client_id", "redirect_uri", "scope", "state", "code_challenge", "code_challenge_method", "resource"];

/** A rotated refresh token's successor, sealed with a key only that refresh token derives. */
const sealKey = (refreshToken: string) => createHash("sha256").update(`mcp-successor:${refreshToken}`).digest();
function seal(refreshToken: string, value: object) {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", sealKey(refreshToken), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map(part => part.toString("base64url")).join(".");
}
function unseal(refreshToken: string, sealed: string) {
  const [iv, tag, body] = sealed.split(".").map(part => Buffer.from(part, "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", sealKey(refreshToken), iv);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8"));
}

/** An OAuth error, answered as RFC 6749 says: JSON at the token endpoint, a redirect from the authorization endpoint. */
class OAuthError extends Error {
  readonly code: string; readonly status: 400 | 401;
  redirect?: { redirectUri: string; state?: string };
  constructor(code: string, description: string, status: 400 | 401 = 400) { super(description); this.code = code; this.status = status; }
}
/** An error as counted: its OAuth code (one of ours, written in this file), or failed for anything else (a 500). */
const codeOf = (error: unknown) => error instanceof OAuthError ? error.code : "failed";
/** How the authorization endpoint answered an error (`shown`): the "Can't connect" page, or back to the client. */
const shownAs = (error: unknown) => error instanceof OAuthError ? `${error.redirect ? "error_redirected" : "error_shown"}:${error.code}` : "failed";

/** Clients in browsers call the metadata, registration, token and revocation endpoints directly: they take no cookies. */
const OPEN = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "Authorization, Content-Type, MCP-Protocol-Version", "cache-control": "no-store" };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...OPEN, ...headers } });

export class OAuth {
  private readonly config: OAuthConfig;
  private readonly origins: string[];
  private swept = 0;
  readonly issuer: string;
  /** The first bot the consent page may start (src/api/mcp.ts sets it); without it, the page doesn't ask. */
  firstBuild?: FirstBuild;
  /** Each step's count this hour (src/api/mcp.ts counts /mcp's 401s here too). */
  readonly counts: OAuthCounts;

  constructor(config: OAuthConfig) {
    this.config = config;
    this.counts = config.counts;
    this.issuer = new URL(config.publicUrl).origin;
    this.origins = [this.issuer, ...(config.publicAliases ?? []).map(alias => new URL(alias).origin)];
  }

  /** The origin the request reached (one of the app's), by its Host: behind the load balancer, its URL says http. */
  reached(request: Request): string {
    const host = request.headers.get("host");
    return this.origins.find(origin => new URL(origin).host === host) ?? this.issuer;
  }

  metadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/oauth/authorize`, token_endpoint: `${this.issuer}/oauth/token`,
      registration_endpoint: `${this.issuer}/oauth/register`, revocation_endpoint: `${this.issuer}/oauth/revoke`,
      scopes_supported: [SCOPE, RESOURCES.ops.scope], response_types_supported: ["code"], response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: [...AUTH_METHODS], revocation_endpoint_auth_methods_supported: [...AUTH_METHODS],
      authorization_response_iss_parameter_supported: true,
      service_documentation: `${this.issuer}/`,
    };
  }

  protectedResource(origin: string, resource: Resource = "bots") {
    const { scope, path } = RESOURCES[resource];
    return { resource: `${origin}${path}`, authorization_servers: [this.issuer], scopes_supported: [scope], bearer_methods_supported: ["header"], resource_name: resource === "ops" ? "camelBots operations" : "camelBots" };
  }

  /** Whether `user` may connect to /ops/mcp. */
  opsUser(user: string) { return this.config.opsUsers?.has(user) ?? false; }

  /**
   * Who an OAuth access token acts for at `resource`, while it is unexpired, its grant stands and its account isn't
   * banned (src/app/bans.ts). Read from the database each time: a grant deleted stops its tokens at once.
   */
  async authenticate(authorization: string | null, resource: Resource = "bots"): Promise<McpPrincipal | undefined> {
    if (!authorization?.startsWith(`Bearer ${ACCESS}`)) return undefined;
    const { rows: [row] } = await this.config.db.query(`
      select g.id, g.owner, g.client_name from mcp_tokens t join mcp_grants g on g.id = t.grant_id join users u on u.id = g.owner
      where t.sha256 = $1 and t.kind = 'access' and t.expires_at > now() and g.resource = $2 and u.banned_at is null`, [sha(authorization.slice(7)), resource]);
    return row ? { owner: row.owner, grantId: row.id, client: row.client_name } : undefined;
  }

  /** The resource an authorization request asks for: the one named, else by its scope (undefined: one not ours named). */
  private resourceAsked(params: URLSearchParams): Resource | undefined {
    // The resource named, else the scope: ops only when asked for (a client that names neither gets /mcp, as before).
    const named = this.resourceNamed(params.get("resource"));
    if (named === undefined) return undefined;
    return named ?? ((params.get("scope") ?? "").split(" ").includes(RESOURCES.ops.scope) ? "ops" : "bots");
  }

  /** The resource a `resource` parameter names (null: none named; undefined: not one of ours). */
  private resourceNamed(value: string | null): Resource | null | undefined {
    if (value === null) return null;
    const url = /^(https?:\/\/[^/]+)(\/.*)?$/.exec(value);
    if (!url || !this.origins.includes(url[1])) return undefined;
    const path = (url[2] ?? "/").replace(/\/$/, "");
    return path === RESOURCES.ops.path ? "ops" : path === RESOURCES.bots.path || path === "" ? "bots" : undefined;
  }

  // Clients: the registration is the id.
  private sign(payload: string, purpose: string) { return createHmac("sha256", this.config.secret).update(`mcp-oauth-${purpose}:${payload}`).digest("base64url"); }
  private clientId(client: Client) {
    const payload = b64(JSON.stringify({ n: client.name, r: client.redirectUris, m: client.method, i: client.nonce, ...(client.scopes ? { s: client.scopes } : {}) }));
    return `mcp_${payload}.${this.sign(payload, "client").slice(0, 32)}`;
  }
  private clientSecret(clientId: string) { return this.sign(clientId, "client-secret"); }
  private client(clientId: string | null | undefined): Client | undefined {
    const [, payload, signature] = /^mcp_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{32})$/.exec(clientId ?? "") ?? [];
    if (!payload || !same(signature, this.sign(payload, "client").slice(0, 32))) return undefined;
    const { n, r, m, i, s } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return { name: n, redirectUris: r, method: m, nonce: i, ...(s ? { scopes: s } : {}) };
  }

  /** The only scopes this server grants. Empty scope is the existing client's omitted-scope default. */
  private scopes(value: unknown): Resource[] | undefined {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string" || !/^[\x21\x23-\x5b\x5d-\x7e]+(?: +[\x21\x23-\x5b\x5d-\x7e]+)*$/.test(value)) throw new OAuthError("invalid_scope", "scope is a space-separated list of bots and ops");
    const scopes = [...new Set(value.split(/ +/))];
    if (scopes.some(scope => scope !== "bots" && scope !== "ops")) throw new OAuthError("invalid_scope", "The supported scopes are bots and ops");
    return scopes as Resource[];
  }

  /** Registrations that omitted scope (including existing signed ids) support either documented resource. */
  private registeredScopes(client: Client, scopes: Resource[]) {
    if (client.scopes && scopes.some(scope => !client.scopes!.includes(scope))) throw new OAuthError("invalid_scope", "The requested scope is not registered for this application");
  }

  /** A token stays within its single-resource grant, the client's registration and the subject's current access. */
  private tokenScope(client: Client, resource: Resource, owner: string, form: URLSearchParams) {
    this.registeredScopes(client, [resource]);
    const scopes = this.scopes(form.get("scope"));
    if (scopes?.some(scope => scope !== resource)) throw new OAuthError("invalid_scope", "The requested scope exceeds this grant");
    if (resource === "ops" && !this.opsUser(owner)) throw new OAuthError("invalid_scope", "camelBots operations is for the camelBots team only");
  }

  /** Register a client (RFC 7591): anyone may, and nothing is stored. */
  register(body: any) {
    if (!body || typeof body !== "object") throw new OAuthError("invalid_client_metadata", "Send the client's metadata as JSON");
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10) throw new OAuthError("invalid_redirect_uri", "redirect_uris is a list of 1 to 10 URIs");
    for (const uri of uris) if (!validRedirect(uri)) throw new OAuthError("invalid_redirect_uri", `Not a redirect URI this server accepts: ${String(uri).slice(0, 200)} (https, http on a loopback address, or an app's own scheme; no fragment)`);
    const method: AuthMethod = body.token_endpoint_auth_method ?? "client_secret_basic";
    if (!AUTH_METHODS.includes(method)) throw new OAuthError("invalid_client_metadata", `token_endpoint_auth_method is one of ${AUTH_METHODS.join(", ")}`);
    const grantTypes: string[] = body.grant_types ?? ["authorization_code", "refresh_token"];
    if (!Array.isArray(grantTypes) || grantTypes.some(type => type !== "authorization_code" && type !== "refresh_token")) throw new OAuthError("invalid_client_metadata", "grant_types are authorization_code and refresh_token");
    if (body.response_types !== undefined && (!Array.isArray(body.response_types) || body.response_types.some((type: unknown) => type !== "code"))) throw new OAuthError("invalid_client_metadata", "response_types is [\"code\"]");
    const name = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 100) : "An MCP client";
    const scopes = this.scopes(body.scope);
    const client: Client = { name, redirectUris: uris, method, nonce: randomBytes(12).toString("base64url"), ...(scopes ? { scopes } : {}) };
    const clientId = this.clientId(client);
    if (clientId.length > 4000) throw new OAuthError("invalid_client_metadata", "The registration is too large");
    return {
      client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: uris,
      grant_types: grantTypes, response_types: ["code"], token_endpoint_auth_method: method, scope: scopes?.join(" ") ?? SCOPE,
      ...(method === "none" ? {} : { client_secret: this.clientSecret(clientId), client_secret_expires_at: 0 }),
    };
  }

  /** Check an authorization request. Errors before the redirect URI is known are shown, not redirected. */
  private authorization(params: URLSearchParams): AuthorizationRequest {
    const client = this.client(params.get("client_id"));
    if (!client) throw new OAuthError("invalid_client", "This application is not registered here (unknown client_id). Try connecting it again.");
    const redirectUri = params.get("redirect_uri") ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : "");
    if (!client.redirectUris.some(registered => redirectMatches(registered, redirectUri))) throw new OAuthError("invalid_request", "The redirect URI is not one this application registered.");
    const request = { client, clientId: params.get("client_id")!, redirectUri, ...(params.get("state") !== null ? { state: params.get("state")! } : {}) };
    const fail = (code: string, description: string) => Object.assign(new OAuthError(code, description), { redirect: request });
    if (params.get("response_type") !== "code") throw fail("unsupported_response_type", "response_type must be code");
    const challenge = params.get("code_challenge") ?? "";
    if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9._~-]{43,128}$/.test(challenge)) throw fail("invalid_request", "PKCE is required: code_challenge with code_challenge_method S256");
    const resource = this.resourceAsked(params);
    if (!resource) throw fail("invalid_target", `The resource is ${this.issuer}/mcp or ${this.issuer}/ops/mcp`);
    let scopes: Resource[];
    try {
      scopes = this.scopes(params.get("scope")) ?? [resource];
      this.registeredScopes(client, scopes);
      if (!scopes.includes(resource)) throw new OAuthError("invalid_scope", "The requested scope does not include this resource");
    } catch (error) {
      if (error instanceof OAuthError) throw fail(error.code, error.message);
      throw error;
    }
    if ((request.state?.length ?? 0) > 2000) throw fail("invalid_request", "state is too long");
    return { ...request, challenge, resource, scopes };
  }

  private redirectTo(to: { redirectUri: string; state?: string }, params: Record<string, string>) {
    const url = new URL(to.redirectUri);
    for (const [key, value] of Object.entries({ ...params, ...(to.state !== undefined ? { state: to.state } : {}), iss: this.issuer })) url.searchParams.set(key, value);
    return new Response(null, { status: 302, headers: { location: url.href, "cache-control": "no-store", "referrer-policy": "same-origin" } });
  }

  private async code(owner: string, request: AuthorizationRequest) {
    const code = `${CODE}${randomBytes(32).toString("base64url")}`;
    await this.config.db.query("insert into mcp_tokens (sha256, kind, expires_at, data) values ($1, 'code', now() + make_interval(secs => $2), $3)", [sha(code), CODE_MS / 1000, JSON.stringify({
      owner, clientId: request.clientId, clientName: request.client.name, redirectUri: request.redirectUri, challenge: request.challenge, resource: request.resource,
    })]);
    return code;
  }

  /** The client's credentials from HTTP Basic or the body, checked as it registered. */
  private authenticateClient(request: Request, form: URLSearchParams): { clientId: string; client: Client } {
    let clientId = form.get("client_id") ?? undefined, secret = form.get("client_secret") ?? undefined;
    const basic = /^Basic\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (basic) {
      const decoded = Buffer.from(basic, "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      if (colon < 0) throw new OAuthError("invalid_client", "Malformed Basic credentials", 401);
      try {
        clientId = decodeURIComponent(decoded.slice(0, colon));
        secret = decodeURIComponent(decoded.slice(colon + 1));
      } catch {
        throw new OAuthError("invalid_client", "Malformed Basic credentials", 401);
      }
    }
    const client = this.client(clientId);
    if (!client) throw new OAuthError("invalid_client", "Unknown client", 401);
    if (client.method !== "none" && (!secret || !same(secret, this.clientSecret(clientId!)))) throw new OAuthError("invalid_client", "Wrong or missing client secret", 401);
    return { clientId: clientId!, client };
  }

  private async issue(grantId: string, resource: Resource) {
    const access = `${ACCESS}${randomBytes(32).toString("base64url")}`, refresh = `${REFRESH}${randomBytes(32).toString("base64url")}`;
    await this.config.db.query(`
      insert into mcp_tokens (sha256, kind, grant_id, expires_at) values
        ($1, 'access', $3, now() + make_interval(secs => $4)), ($2, 'refresh', $3, now() + make_interval(secs => $5))`,
    [sha(access), sha(refresh), grantId, ACCESS_TOKEN_MS / 1000, REFRESH_TOKEN_MS / 1000]);
    await this.config.db.query("update mcp_grants set used_at = now() where id = $1", [grantId]);
    // Expired tokens go now and then; used refresh tokens stay until they expire, to catch their reuse.
    if (Date.now() - this.swept > 60_000) {
      this.swept = Date.now();
      await this.config.db.query("delete from mcp_tokens where expires_at < now() - interval '1 day'").catch(() => {});
    }
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TOKEN_MS / 1000, refresh_token: refresh, scope: RESOURCES[resource].scope };
  }

  /** A token request answered. `seen` gets what it turned out to be as it goes: its grant, client and resource. */
  private async exchange(request: Request, form: URLSearchParams, seen: TokenSeen = {}) {
    const grant = form.get("grant_type");
    seen.grant = grant === "authorization_code" ? "code" : grant === "refresh_token" ? "refresh" : "other";
    seen.resource = this.resourceNamed(form.get("resource")) ?? undefined;
    const { clientId, client } = this.authenticateClient(request, form);
    seen.client = client;
    const db = this.config.db;
    // A token request may name the resource again (RFC 8707): it must be the grant's.
    const target = (resource: Resource) => {
      const named = this.resourceNamed(form.get("resource"));
      if (named !== null && named !== resource) throw new OAuthError("invalid_target", `This grant is for ${this.issuer}${RESOURCES[resource].path}`);
    };
    switch (form.get("grant_type")) {
      case "authorization_code": {
        // Deleting it is what makes a code single-use.
        const { rows: [row] } = await db.query("delete from mcp_tokens where sha256 = $1 and kind = 'code' returning expires_at > now() as fresh, data", [sha(form.get("code") ?? "")]);
        if (!row?.fresh) throw new OAuthError("invalid_grant", "The code is unknown, used or expired");
        const data = row.data;
        seen.resource = data.resource ?? "bots";
        if (data.clientId !== clientId) throw new OAuthError("invalid_grant", "The code was issued to another client");
        if ((form.get("redirect_uri") ?? data.redirectUri) !== data.redirectUri) throw new OAuthError("invalid_grant", "redirect_uri differs from the authorization request's");
        const verifier = form.get("code_verifier") ?? "";
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !same(b64(createHash("sha256").update(verifier).digest()), data.challenge)) throw new OAuthError("invalid_grant", "The code_verifier does not match the code_challenge");
        const { rows: [account] } = await db.query("select banned_at from users where id = $1", [data.owner]);
        if (!account) throw new OAuthError("invalid_grant", "The account no longer exists");
        // A code given just before its account was banned: no grant.
        if (account.banned_at) throw new OAuthError("invalid_grant", ACCOUNT_BANNED);
        const resource: Resource = data.resource ?? "bots";
        target(resource);
        this.tokenScope(client, resource, data.owner, form);
        const grantId = `grt_${randomBytes(12).toString("hex")}`;
        await db.query("insert into mcp_grants (id, owner, client_id, client_name, resource) values ($1, $2, $3, $4, $5)", [grantId, data.owner, clientId, client.name, resource]);
        return this.issue(grantId, resource);
      }
      case "refresh_token": {
        const presented = form.get("refresh_token") ?? "", hash = sha(presented);
        const { rows: [current] } = await db.query(`
          select t.grant_id, t.expires_at > now() as fresh, t.used_at, g.client_id, g.resource, g.owner from mcp_tokens t join mcp_grants g on g.id = t.grant_id
          join users u on u.id = g.owner where t.sha256 = $1 and t.kind = 'refresh' and u.banned_at is null`, [hash]);
        if (!current) throw new OAuthError("invalid_grant", "The refresh token is unknown, used or revoked");
        seen.resource = current.resource;
        if (current.client_id !== clientId) throw new OAuthError("invalid_grant", "The refresh token was issued to another client");
        if (!current.fresh) throw new OAuthError("invalid_grant", "The refresh token expired; connect again");
        target(current.resource);
        this.tokenScope(client, current.resource, current.owner, form);
        if (current.used_at === null) {
          // The successor is stored before the rotation is claimed, so a request that loses the claim finds it.
          const tokens = await this.issue(current.grant_id, current.resource);
          const claimed = (await db.query("update mcp_tokens set used_at = now(), data = $2 where sha256 = $1 and used_at is null returning 1", [hash, { successor: seal(presented, tokens) }])).rowCount;
          if (claimed) return tokens;
          await db.query("delete from mcp_tokens where sha256 = any($1)", [[sha(tokens.access_token), sha(tokens.refresh_token)]]);
        }
        // Used already: within the grace, a retry or a concurrent refresh gets what the rotation issued.
        const { rows: [used] } = await db.query("select data, used_at > now() - make_interval(secs => $2) as recent from mcp_tokens where sha256 = $1", [hash, REFRESH_GRACE_MS / 1000]);
        if (used?.data?.successor && used.recent) return unseal(presented, used.data.successor);
        // Past it, a used refresh token is a copy someone kept: end the grant it belongs to.
        await db.query("delete from mcp_grants where id = $1", [current.grant_id]);
        throw new OAuthError("invalid_grant", "The refresh token is unknown, used or revoked");
      }
      default: throw new OAuthError("unsupported_grant_type", "grant_type is authorization_code or refresh_token");
    }
  }

  /** A browser's form of ours: it names our origin in Origin or, leaving that out, says same-origin in Sec-Fetch-Site. */
  private sameOrigin(request: Request) {
    const origin = request.headers.get("origin");
    if (origin === null) return request.headers.get("sec-fetch-site") === "same-origin";
    return this.origins.includes(origin);
  }

  private page(status: number, title: string, body: string) { return page(status, title, body); }
  private forbidden() { return this.page(403, "Forbidden", "<h1>Forbidden</h1><p>This form must be sent from this site.</p>"); }
  /** Someone outside the team asking to connect to /ops/mcp. */
  private notTeam(name: string) {
    return this.page(403, "Not available", `<h1>Not available</h1><p>camelBots operations is for the camelBots team only, and <strong>${escapeHtml(name)}</strong> isn't on its list. Nothing was shared.</p>`);
  }
  private shown(error: unknown) {
    if (!(error instanceof OAuthError)) throw error;
    if (error.redirect) return this.redirectTo(error.redirect, { error: error.code, error_description: error.message });
    return this.page(400, "Cannot connect", `<h1>Can't connect this application</h1><p>${escapeHtml(error.message)}</p>`);
  }

  /** Count a step for `client` (a registered client's name), or else the client its User-Agent names. Never throws. */
  private counted(request: Request, step: OAuthStep, outcome: string, client?: string) {
    try {
      const who: OAuthClient = client === undefined ? clientOfAgent(request.headers.get("user-agent")) : mcpSignupRef(client);
      this.counts.count(step, who, outcome);
    } catch { /* counting never fails a request */ }
  }

  /**
   * Count an authorization step (the page, or the consent form posted) for the client and resource its parameters name,
   * as far as they are known (`authorization` once checked). The team's operations aren't counted, but a refusal of
   * someone off the team (not_team).
   */
  private countAuthorization(request: Request, step: "authorize" | "consent", params: URLSearchParams, outcome: string, authorization?: AuthorizationRequest) {
    try {
      if ((authorization?.resource ?? this.resourceAsked(params)) === "ops" && outcome !== "not_team") return;
      this.counted(request, step, outcome, (authorization?.client ?? this.client(params.get("client_id")))?.name);
    } catch { /* counting never fails a request */ }
  }

  /** The OAuth routes and the password sign-in page; null for any other path. */
  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    const path = url.pathname, method = request.method;
    const open = ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server", "/oauth/register", "/oauth/token", "/oauth/revoke", "/.well-known/oauth-protected-resource/ops/mcp"];
    if (method === "OPTIONS" && open.includes(path)) return new Response(null, { status: 204, headers: { ...OPEN, "access-control-max-age": "86400" } });
    const oauthError = (error: unknown) => {
      if (!(error instanceof OAuthError)) throw error;
      return json({ error: error.code, error_description: error.message }, error.status, error.status === 401 ? { "www-authenticate": "Basic realm=\"oauth\"" } : {});
    };
    const form = async () => {
      const text = await request.text();
      if ((request.headers.get("content-type") ?? "").includes("application/json")) {
        let body: Record<string, unknown> = {};
        try { body = text ? JSON.parse(text) : {}; } catch { throw new OAuthError("invalid_request", "The body is not JSON"); }
        return new URLSearchParams(Object.entries(body).filter(([, value]) => typeof value === "string") as [string, string][]);
      }
      return new URLSearchParams(text);
    };

    // Counted: /mcp's metadata (resource) and the server's (server, which the team's connector reads too). Not /ops/mcp's.
    if (method === "GET" && (path === open[0] || path === open[1])) {
      this.counted(request, "metadata", "resource");
      return json(this.protectedResource(this.reached(request)), 200, { "cache-control": "public, max-age=300" });
    }
    if (method === "GET" && path === open[6]) return json(this.protectedResource(this.reached(request), "ops"), 200, { "cache-control": "public, max-age=300" });
    if (method === "GET" && path === open[2]) {
      this.counted(request, "metadata", "server");
      return json(this.metadata(), 200, { "cache-control": "public, max-age=300" });
    }
    if (method === "POST" && path === "/oauth/register") {
      // Counted for the name it registers, else its User-Agent. A registration doesn't say which resource it is for, so
      // the team's connector registering is counted too.
      let body: any;
      try {
        try { body = JSON.parse(await request.text()); } catch { throw new OAuthError("invalid_client_metadata", "Send the client's metadata as JSON"); }
        const registered = this.register(body);
        this.counted(request, "register", "ok", registered.client_name);
        return json(registered, 201);
      } catch (error) {
        this.counted(request, "register", codeOf(error), typeof body?.client_name === "string" && body.client_name.trim() ? body.client_name : undefined);
        return oauthError(error);
      }
    }
    if (method === "POST" && path === "/oauth/token") {
      // Counted by grant (code, refresh or other) and how it went, for the client it authenticated as; not for ops.
      const seen: TokenSeen = {};
      const counted = (outcome: string) => { if (seen.resource !== "ops") this.counted(request, "token", outcome, seen.client?.name); };
      try {
        const tokens = await this.exchange(request, await form(), seen);
        counted(`${seen.grant}_ok`);
        return json(tokens, 200, { pragma: "no-cache" });
      } catch (error) {
        counted(`${seen.grant ?? "other"}:${codeOf(error)}`);
        return oauthError(error);
      }
    }
    // Revoking a token ends its grant, and every token of it (RFC 7009 answers 200 whatever the token was).
    if (method === "POST" && path === "/oauth/revoke") {
      try {
        const params = await form();
        const { clientId } = this.authenticateClient(request, params);
        const { rows: [row] } = await this.config.db.query(
          "select t.grant_id from mcp_tokens t join mcp_grants g on g.id = t.grant_id where t.sha256 = $1 and t.kind in ('access', 'refresh') and g.client_id = $2",
          [sha(params.get("token") ?? ""), clientId],
        );
        if (row?.grant_id) await this.config.db.query("delete from mcp_grants where id = $1 and client_id = $2", [row.grant_id, clientId]);
        return new Response(null, { status: 200, headers: OPEN });
      } catch (error) { return oauthError(error); }
    }

    // Counted (authorize): sign_in, consent (the page shown), not_team, or an error shown or sent back to the client.
    if (path === "/oauth/authorize" && method === "GET") {
      const counted = (outcome: string, authorization?: AuthorizationRequest) => this.countAuthorization(request, "authorize", url.searchParams, outcome, authorization);
      let authorization: AuthorizationRequest;
      try { authorization = this.authorization(url.searchParams); } catch (error) { counted(shownAs(error)); return this.shown(error); }
      // Each outcome is counted just before its answer, so an error of ours on the way (a 500) is counted once, as failed.
      try {
        const session = await this.config.auth.session(request);
        const here = `/oauth/authorize?${url.searchParams}`;
        if (!session) { counted("sign_in", authorization); return this.signInPage(authorization, here); }
        if (authorization.scopes.includes("ops") && !this.opsUser(session.user.id)) { counted("not_team", authorization); return this.notTeam(session.user.name); }
        const page = await this.consentPage(session.user, authorization, url.searchParams);
        counted("consent", authorization);
        return page;
      } catch (error) { counted("failed", authorization); throw error; }
    }
    // Counted (consent): allowed, denied, signed_out, not_team, token_in_idea, forbidden, changed_form, or an error.
    if (path === "/oauth/authorize" && method === "POST") {
      if (!this.sameOrigin(request)) { this.countAuthorization(request, "consent", new URLSearchParams(), "forbidden"); return this.forbidden(); }
      const params = new URLSearchParams(await request.text());
      const counted = (outcome: string, authorization?: AuthorizationRequest) => this.countAuthorization(request, "consent", params, outcome, authorization);
      // One button pressed, and the one version the page showed, if any (one idea at most): more is a form someone made up.
      if (params.getAll("decision").length !== 1 || [TERMS_FIELD, IDEA_FIELD, STARTER_FIELD].some(field => params.getAll(field).length > 1)) {
        counted("changed_form");
        return this.page(400, "Cannot connect", "<h1>Can't connect this application</h1><p>This form was changed. Start connecting again from the application.</p>");
      }
      const decision = params.get("decision"), terms = params.get(TERMS_FIELD), idea = this.ideaOf(params);
      for (const field of ["decision", TERMS_FIELD, IDEA_FIELD, STARTER_FIELD]) params.delete(field);
      let authorization: AuthorizationRequest;
      try { authorization = this.authorization(params); } catch (error) { counted(shownAs(error)); return this.shown(error); }
      // Each outcome is counted just before its answer, so an error of ours on the way (a 500) is counted once, as failed.
      try {
        const session = await this.config.auth.session(request);
        if (!session) { counted("signed_out", authorization); return new Response(null, { status: 303, headers: { location: `/oauth/authorize?${params}` } }); }
        // Allow or Deny, for operations (where an account made for the ChatGPT app stopped): never the client's name.
        await opsEvent(this.config.db, "mcp_consent", session.user.id, { allowed: decision === "allow", resource: authorization.resource, ...(idea ? { firstBot: true } : {}) });
        if (decision !== "allow") { counted("denied", authorization); return this.redirectTo(authorization, { error: "access_denied", error_description: "The person declined" }); }
        if (authorization.scopes.includes("ops") && !this.opsUser(session.user.id)) { counted("not_team", authorization); return this.notTeam(session.user.name); }
        // A bot token never goes to camel-builder: the page again, saying so (what they typed isn't shown back).
        if (idea && containsToken(idea)) {
          const page = await this.consentPage(session.user, authorization, params, TOKEN_IN_MESSAGE, 400);
          counted("token_in_idea", authorization);
          return page;
        }
        // Allowed under "By allowing, you agree to our Terms": their agreement, if those are still the Terms now.
        if (terms === TERMS_VERSION) await this.config.auth.agreeToTerms(session.user.id, "mcp");
        // Their first bot, started now: it builds while they go back to the application. Connecting never waits on it failing.
        if (idea && authorization.resource === "bots" && this.firstBuild && await this.firstBuild.offered(session.user.id)) {
          await this.firstBuild.start(session.user, idea).catch(error => console.error(JSON.stringify({ type: "mcp_first_build_failed", owner: session.user.id, error: (error as Error).message })));
        }
        console.log(JSON.stringify({ type: "mcp_consent", owner: session.user.id, client: authorization.client.name, resource: authorization.resource }));
        const code = await this.code(session.user.id, authorization);
        counted("allowed", authorization);
        return this.redirectTo(authorization, { code });
      } catch (error) { counted("failed", authorization); throw error; }
    }

    // Sign in with an email and password (accounts an operator made), then on to `next`: the consent page, or the app.
    if (path === "/auth/password" && method === "GET") return this.passwordPage(localPath(url.searchParams.get("next")) ?? "/");
    if (path === "/auth/password" && method === "POST") {
      if (!this.sameOrigin(request)) return this.forbidden();
      const params = new URLSearchParams(await request.text());
      const next = localPath(params.get("next")) ?? "/";
      const email = params.get("email") ?? "";
      const signedIn = await this.config.auth.passwordSession(clientIp(request), email, params.get("password"));
      if ("error" in signedIn) {
        if (!signedIn.limited) console.log(JSON.stringify({ type: "password_signin_failed" }));
        const status = signedIn.limited ? 429 : 401;
        if (next.startsWith("/oauth/authorize?")) {
          try { return this.signInPage(this.authorization(new URLSearchParams(next.slice("/oauth/authorize?".length))), next, signedIn.error, email, status); }
          catch { /* an expired or forged request: the plain page */ }
        }
        return this.passwordPage(next, signedIn.error, email, status);
      }
      console.log(JSON.stringify({ type: "password_signin", user: signedIn.user }));
      return new Response(null, { status: 303, headers: { location: next, "set-cookie": signedIn.cookie, "cache-control": "no-store" } });
    }
    return null;
  }

  /**
   * The consent page: who is asking, for what, and where the access goes. For /mcp, someone with no bots is asked what
   * their first bot should do (FirstBuild): optional, a starter or their own words. `error` says why the last Allow didn't go.
   */
  private async consentPage(user: { id: string; name: string }, authorization: AuthorizationRequest, params: URLSearchParams, error?: string, status = 200) {
    // Someone who signed in here (ChatGPT, say) may never open the web app, where they'd be asked: Allow is how
    // they agree, and the page says so. Its form carries the version it showed.
    const [agreed, idea] = await Promise.all([this.config.auth.termsAgreed(user.id), this.ideaBox(user.id, authorization)]);
    const terms = !agreed;
    const destination = escapeHtml(destinationOf(authorization.redirectUri));
    const asks = authorization.resource === "ops"
      ? "is asking to access camelBots' production operations data: every account and bot, signups, event counts, findings and node health, bot code, and redacted builder and manager conversations for support (transcript reads are recorded; recognized credential patterns are redacted). Every production ops operator (Miguel, Illiana and lettucee only) has the same access: create credit redemption codes, read customer purchases and credit ledgers, queue report replies and reconcile verified missing purchases. Support reads require an audit reason; writes are audited and retries do not duplicate replies or credits. It acts as this account until you revoke it."
      : "is asking to build and manage your Discord bots: create bots, talk to camel-builder for you, publish them and get their links to add them to Discord. It acts for this account until you revoke it.";
    return this.page(status, "Connect", `<h1>Connect an application?</h1>
<p class="muted">Signed in to camelBots as <strong>${escapeHtml(user.name)}</strong></p>
<p class="destination">Access goes to<br><strong><code>${destination}</code></strong></p>
<p>An application calling itself <strong>${escapeHtml(authorization.client.name)}</strong> <span class="muted">(a name it chose; camelBots has not verified it)</span> ${asks}</p>
<p>Requested scope: <code>${escapeHtml(authorization.scopes.join(" "))}</code>. This connection grants <code>${RESOURCES[authorization.resource].scope}</code>.</p>
<p class="muted">Only connect if you trust <code>${destination}</code>, whatever the application calls itself.</p>${error ? `
<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/oauth/authorize">${AUTHORIZATION_PARAMS.filter(key => params.has(key)).map(key => `<input type="hidden" name="${key}" value="${escapeHtml(params.get(key)!)}">`).join("")}${terms ? `<input type="hidden" name="${TERMS_FIELD}" value="${TERMS_VERSION}">` : ""}${idea}
<button type="submit" name="decision" value="allow">Allow</button> <button type="submit" name="decision" value="deny" class="secondary">Deny</button>${terms ? `
<p class="terms">By allowing, you agree to our <a href="${TERMS_URL}" target="_blank" rel="noreferrer">Terms</a> and <a href="${PRIVACY_URL}" target="_blank" rel="noreferrer">Privacy Policy</a>.</p>` : ""}</form>`);
  }

  /** The consent form's first-bot box, when this person is offered one: starters to pick, or their own words. */
  private async ideaBox(user: string, authorization: AuthorizationRequest) {
    const first = this.firstBuild;
    if (authorization.resource !== "bots" || !first || !await first.offered(user)) return "";
    const chips = first.starters.map((starter, index) => `<label class="chip"><input type="radio" name="${STARTER_FIELD}" value="${index}"><span>${escapeHtml(starter.label)}</span></label>`).join("");
    return `<fieldset class="idea"><legend>What should your first bot do?</legend>
<div class="chips">${chips}</div>
<textarea name="${IDEA_FIELD}" rows="3" maxlength="${IDEA_CHARS}" aria-label="Your first bot, in your own words" placeholder="Or in your own words, like: rolls dice for our game nights"></textarea>
<p class="muted hint">Optional. camel-builder starts on it when you press Allow. <button type="reset" class="link">Clear</button></p></fieldset>`;
  }

  /** The first bot the consent form asks for: a starter, the person's words, or both (the starter, then their words). */
  private ideaOf(params: URLSearchParams): string | null {
    const words = (params.get(IDEA_FIELD) ?? "").trim().slice(0, IDEA_CHARS);
    const picked = params.get(STARTER_FIELD);
    const starter = picked !== null && /^\d$/.test(picked) ? this.firstBuild?.starters[Number(picked)]?.description : undefined;
    return starter && words ? `${starter}. ${words}` : starter ?? (words || null);
  }

  private passwordForm(next: string, email: string, primary: boolean) {
    return `<form method="post" action="/auth/password"><input type="hidden" name="next" value="${escapeHtml(next)}">
<label>Email <input type="email" name="email" value="${escapeHtml(email)}" autocomplete="username" required></label>
<label>Password <input type="password" name="password" autocomplete="current-password" required></label>
<button type="submit"${primary ? "" : " class=\"secondary\""}>Sign in</button></form>`;
  }

  /**
   * The sign-in page before consent: Discord, or an email and password; `error` says why the last try failed. For /mcp,
   * its Discord link carries the client as `ref` (mcpSignupRef), so an account this sign-in makes has it as signup_ref;
   * an existing account keeps its own (Auth.finish).
   */
  private signInPage(request: AuthorizationRequest, here: string, error?: string, email = "", status = 200) {
    const ref = request.resource === "bots" ? `ref=${mcpSignupRef(request.client.name)}&` : "";
    return this.page(status, "Sign in", `<h1>Sign in to camelBots</h1>
<p>An application calling itself <strong>${escapeHtml(request.client.name)}</strong> <span class="muted">(unverified)</span>, at <code>${escapeHtml(destinationOf(request.redirectUri))}</code>, wants to connect to your camelBots account. Sign in first.</p>
<p><a class="button" href="/auth/discord?${ref}next=${encodeURIComponent(here)}">Sign in with Discord</a></p>
<p class="muted or">or with the email and password you were given</p>${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
${this.passwordForm(here, email, false)}`);
  }

  /** The plain password sign-in page (the app reviewers' login URL), going on to `next`. */
  private passwordPage(next: string, error?: string, email = "", status = 200) {
    return this.page(status, "Sign in", `<h1>Sign in to camelBots</h1>
<p class="muted">With the email and password you were given. Everyone else: <a href="/auth/discord?next=${encodeURIComponent(next)}">sign in with Discord</a>.</p>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}${this.passwordForm(next, email, true)}`);
  }
}


/** https anywhere, http only on a loopback address, or a native app's own scheme; never a fragment. */
function validRedirect(uri: unknown) {
  if (typeof uri !== "string" || uri.length > 2000) return false;
  let url: URL;
  try { url = new URL(uri); } catch { return false; }
  if (url.hash || uri.includes("#")) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK.has(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "ftp:", "ws:", "wss:"].includes(url.protocol);
}

/** Where a redirect URI sends the code, as the consent page shows it: a web address's scheme and host. */
function destinationOf(uri: string) {
  const url = new URL(uri);
  if (url.protocol === "https:" || url.protocol === "http:") return `${url.protocol}//${url.host}`;
  const shown = `${url.protocol}${uri.slice(url.protocol.length).split("?")[0]}`;
  return shown.length > 200 ? `${shown.slice(0, 200)}…` : shown;
}

/** The same URI, or for a loopback http one the same but for its port (RFC 8252). */
function redirectMatches(registered: string, given: string) {
  if (registered === given) return true;
  try {
    const a = new URL(registered), b = new URL(given);
    return a.protocol === "http:" && b.protocol === "http:" && LOOPBACK.has(a.hostname) && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
  } catch { return false; }
}
