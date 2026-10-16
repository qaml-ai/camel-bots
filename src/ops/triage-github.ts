import { createPrivateKey, createSign, type KeyObject } from "node:crypto";

/**
 * GitHub for the triage tools (src/ops/triage.ts), as the `camel-triage` GitHub App: installation tokens minted from
 * the App's id, its installation's id and its private key (GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID,
 * GITHUB_APP_PRIVATE_KEY; docs/operations/manual-secrets.md). A token is minted when one is needed, asked for the one
 * repository with Issues write and Metadata read only (whatever else the installation was given), kept in this process's
 * memory until a minute before it expires, and never logged, stored or answered. Every call is under
 * `/repos/<owner>/<repo>` and one of ISSUE_PATHS: nothing here can reach another repository, or anything but issues,
 * their comments and labels. Besides, read-only, the merged pull requests (mergedPulls), with a token of its own asked
 * for Pull requests read alone: to link an issue to the pull request that names it.
 */
export interface GitHubAppConfig {
  appId: string;
  installationId: string;
  /** The App's private key, PEM (PKCS#1 as GitHub downloads it, or PKCS#8). */
  privateKey: string;
  /** `owner/name`: the only repository the tools touch. */
  repo: string;
  /** https://api.github.com; tests use a fake. */
  apiBase?: string;
  fetch?: typeof globalThis.fetch;
  /** How long one call may take (10 s). */
  timeoutMs?: number;
}

/** A GitHub answer that was not 2xx (or none at all: status 0): never with a token in it. */
export class GitHubError extends Error {
  readonly status: number;
  /** Seconds GitHub asked to wait (Retry-After), on a rate limit. */
  readonly retryAfter?: number;
  constructor(status: number, message: string, retryAfter?: number) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

/** A merged pull request, as mergedPulls answers it: what it says (to find the issues it names), and when it merged. */
export interface GitHubPull { number: number; title: string; body: string | null; merged_at: string }

export interface GitHubIssue { number: number; state: "open" | "closed"; state_reason?: string | null; closed_at?: string | null; title: string; body?: string | null; html_url: string; labels: Array<string | { name?: string }>; pull_request?: unknown; updated_at?: string }

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
/** What `repo` may call, after `/repos/<owner>/<repo>`: issues, one issue, its comments and labels, and the repository's labels. */
const ISSUE_PATHS = /^\/(?:issues(?:\?[A-Za-z0-9_=&%.:+-]*)?|issues\/\d+|issues\/\d+\/comments|issues\/\d+\/labels|labels(?:\?[A-Za-z0-9_=&]*)?)$/;
const b64 = (value: string | Buffer) => Buffer.from(value).toString("base64url");

export class GitHubApp {
  private readonly config: GitHubAppConfig;
  private readonly key: KeyObject;
  private readonly owner: string;
  private readonly name: string;
  private tokens = new Map<"issues" | "pulls", { value: string; expiresAt: number }>();
  private minting = new Map<"issues" | "pulls", Promise<string>>();

  /** Throws (without the key in the message) when the key is no private key, or the repository or ids are malformed. */
  constructor(config: GitHubAppConfig) {
    if (!REPO.test(config.repo)) throw new Error("The triage repository must be owner/name");
    if (!/^\d+$/.test(config.appId) || !/^\d+$/.test(config.installationId)) throw new Error("GITHUB_APP_ID and GITHUB_APP_INSTALLATION_ID must be digits");
    try { this.key = createPrivateKey(config.privateKey); }
    catch { throw new Error("GITHUB_APP_PRIVATE_KEY is not a PEM private key"); }
    this.config = config;
    [this.owner, this.name] = config.repo.split("/") as [string, string];
  }

  get repository() { return this.config.repo; }

  private async send(method: string, path: string, bearer: string, body?: unknown): Promise<Response> {
    try {
      return await (this.config.fetch ?? fetch)(new URL(path, this.config.apiBase ?? "https://api.github.com"), {
        method,
        headers: {
          authorization: `Bearer ${bearer}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "camel-triage",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 10_000),
      });
    } catch (error) {
      // A network failure or a timeout: its message names the host at most, never a header.
      throw new GitHubError(0, `GitHub could not be reached: ${(error as Error).name}`);
    }
  }

  /** The error for an answer that was not 2xx: GitHub's own message, cut short. Their messages never carry our token. */
  private static async failed(response: Response, what: string): Promise<GitHubError> {
    const text = await response.text().catch(() => "");
    let message = "";
    try { message = String(JSON.parse(text)?.message ?? ""); } catch {}
    const retry = Number(response.headers.get("retry-after"));
    return new GitHubError(response.status, `GitHub answered ${response.status} to ${what}${message ? `: ${message.slice(0, 200)}` : ""}`, Number.isFinite(retry) && retry > 0 ? retry : undefined);
  }

  /**
   * An installation token for the repository: for its issues (Issues write), or to read its pull requests (Pull
   * requests read): the one in memory, or a new one.
   */
  private installationToken(kind: "issues" | "pulls" = "issues"): Promise<string> {
    const kept = this.tokens.get(kind);
    if (kept && kept.expiresAt - 60_000 > Date.now()) return Promise.resolve(kept.value);
    const going = this.minting.get(kind);
    if (going) return going;
    const minting = (async () => {
      const now = Math.floor(Date.now() / 1000);
      // The App's own JWT (RS256), good for nine minutes, backdated a minute for clock drift, as GitHub asks.
      const unsigned = `${b64(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64(JSON.stringify({ iat: now - 60, exp: now + 540, iss: this.config.appId }))}`;
      const jwt = `${unsigned}.${b64(createSign("RSA-SHA256").update(unsigned).sign(this.key))}`;
      const permissions = kind === "issues" ? { issues: "write", metadata: "read" } : { pull_requests: "read", metadata: "read" };
      const response = await this.send("POST", `/app/installations/${this.config.installationId}/access_tokens`, jwt, { repositories: [this.name], permissions });
      if (!response.ok) throw await GitHubApp.failed(response, "the installation token request");
      const answer = await response.json() as { token?: unknown; expires_at?: unknown };
      const expiresAt = Date.parse(String(answer.expires_at));
      if (typeof answer.token !== "string" || !answer.token || !Number.isFinite(expiresAt)) throw new GitHubError(502, "GitHub's installation token answer had no token");
      this.tokens.set(kind, { value: answer.token, expiresAt });
      return answer.token;
    })().finally(() => { this.minting.delete(kind); });
    this.minting.set(kind, minting);
    return minting;
  }

  /**
   * A token to read the repository with, for camelRun to give GitHub's MCP server (Triage.exchange): asked of GitHub
   * for this one repository with Contents, Pull requests and Metadata read and nothing else, whatever the installation
   * was granted. Not the token this app writes issues with, and never kept here. Good for an hour, as GitHub makes them.
   */
  async readToken(): Promise<{ token: string; expiresAt: Date }> {
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64(JSON.stringify({ iat: now - 60, exp: now + 540, iss: this.config.appId }))}`;
    const jwt = `${unsigned}.${b64(createSign("RSA-SHA256").update(unsigned).sign(this.key))}`;
    const response = await this.send("POST", `/app/installations/${this.config.installationId}/access_tokens`, jwt, { repositories: [this.name], permissions: { contents: "read", pull_requests: "read", metadata: "read" } });
    if (!response.ok) throw await GitHubApp.failed(response, "the read token request");
    const answer = await response.json() as { token?: unknown; expires_at?: unknown; permissions?: Record<string, string> };
    const expiresAt = new Date(String(answer.expires_at));
    if (typeof answer.token !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(answer.token) || Number.isNaN(expiresAt.getTime())) throw new GitHubError(502, "GitHub's read token answer had no token");
    // GitHub answers what it granted: anything beyond reading, and the token is not handed on.
    const granted = Object.entries(answer.permissions ?? {});
    if (granted.some(([name, level]) => level !== "read" || !["contents", "pull_requests", "metadata"].includes(name))) throw new GitHubError(502, "GitHub granted the read token more than was asked");
    return { token: answer.token, expiresAt };
  }

  /**
   * One call about the repository's issues (`path` after `/repos/<owner>/<repo>`: ISSUE_PATHS only), with an
   * installation token. A 401 drops the token and tries once more with a new one. `gone`: answer null for a 404 or 410.
   */
  async repo<T>(method: "GET" | "POST" | "PATCH" | "PUT", path: string, body?: unknown, options: { gone?: boolean } = {}): Promise<T | null> {
    if (!ISSUE_PATHS.test(path)) throw new Error(`The triage tools don't call ${path.slice(0, 80)}`);
    const what = `${method} ${path.split("?")[0]}`;
    for (let attempt = 0; ; attempt++) {
      const response = await this.send(method, `/repos/${this.owner}/${this.name}${path}`, await this.installationToken(), body);
      if (response.status === 401 && attempt === 0) { this.tokens.delete("issues"); continue; }
      if (options.gone && (response.status === 404 || response.status === 410)) return null;
      if (!response.ok) throw await GitHubApp.failed(response, what);
      return await response.json() as T;
    }
  }

  /**
   * The repository's pull requests merged since `since`, the latest changed first: at most `pages` fifties of the
   * closed ones, read until one changed before `since`. Read with a token asked for Pull requests read alone.
   */
  async mergedPulls(since: Date, pages = 2): Promise<GitHubPull[]> {
    const found: GitHubPull[] = [];
    for (let page = 1; page <= pages; page++) {
      let batch: Array<GitHubPull & { merged_at: string | null; updated_at?: string }> = [];
      for (let attempt = 0; ; attempt++) {
        const response = await this.send("GET", `/repos/${this.owner}/${this.name}/pulls?state=closed&sort=updated&direction=desc&per_page=50&page=${page}`, await this.installationToken("pulls"));
        if (response.status === 401 && attempt === 0) { this.tokens.delete("pulls"); continue; }
        if (!response.ok) throw await GitHubApp.failed(response, "GET /pulls");
        batch = await response.json() as typeof batch;
        break;
      }
      for (const pull of batch) if (pull.merged_at && Date.parse(pull.merged_at) > since.getTime()) found.push({ number: pull.number, title: String(pull.title ?? ""), body: pull.body ?? null, merged_at: pull.merged_at });
      if (batch.length < 50 || batch.some(pull => pull.updated_at && Date.parse(pull.updated_at) < since.getTime())) break;
    }
    return found;
  }

  /** The repository's issues labelled `label`, open and closed, changed since `since`: at most `pages` hundreds, pull requests left out. */
  async issues(label: string, since: Date, pages = 3): Promise<GitHubIssue[]> {
    const found: GitHubIssue[] = [];
    for (let page = 1; page <= pages; page++) {
      const batch = await this.repo<GitHubIssue[]>("GET", `/issues?labels=${encodeURIComponent(label)}&state=all&since=${encodeURIComponent(since.toISOString())}&per_page=100&page=${page}`) ?? [];
      found.push(...batch.filter(issue => !issue.pull_request));
      if (batch.length < 100) break;
    }
    return found;
  }
}

export const labelNames = (issue: Pick<GitHubIssue, "labels">) => issue.labels.map(label => typeof label === "string" ? label : label.name ?? "").filter(Boolean);
