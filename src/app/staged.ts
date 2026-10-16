/**
 * Staged flags (docs/operations/staged-rollouts.md): a risky flag turned on for some owners first, the team's accounts,
 * then for everyone. A flag's `<FLAG>_OWNERS` setting lists the user ids it covers, comma separated; `team` stands for
 * the team's (OPS_MCP_USERS). Unset or empty, it covers everyone. Only END_USER_CREDITS is staged so far
 * (END_USER_CREDITS_OWNERS, src/app/credits.ts).
 */
export class OwnerAllowlist {
  /** Who it covers; null: everyone. */
  readonly owners: ReadonlySet<string> | null;

  constructor(owners: Iterable<string> | null) {
    this.owners = owners === null ? null : new Set(owners);
  }

  /** Everyone, as an unset `<FLAG>_OWNERS` is. */
  static readonly everyone = new OwnerAllowlist(null);

  /**
   * `<FLAG>_OWNERS` (`name`, for its error) as written: user ids and `team`, separated by commas or spaces. Throws on
   * anything else, so a typo stops a node at its start rather than turning a flag on for nobody, or everyone.
   */
  static parse(name: string, value: string | undefined, team: readonly string[] = []): OwnerAllowlist {
    const entries = (value ?? "").split(/[\s,]+/).filter(Boolean);
    if (!entries.length) return OwnerAllowlist.everyone;
    const owners = new Set<string>();
    for (const entry of entries) {
      if (entry === "team") for (const id of team) owners.add(id);
      else if (/^[A-Za-z0-9_:-]{1,100}$/.test(entry)) owners.add(entry);
      else throw new Error(`${name}: ${JSON.stringify(entry)} is not a user id (or "team")`);
    }
    if (!owners.size) throw new Error(`${name} names nobody ("team" with no team ids)`);
    return new OwnerAllowlist(owners);
  }

  get all(): boolean { return this.owners === null; }

  /** Whether the flag is on for this owner; an unknown owner (null) only when it is on for everyone. */
  covers(owner: string | null | undefined): boolean {
    return this.owners === null || (!!owner && this.owners.has(owner));
  }

  /** For logs: "everyone", or how many owners. */
  describe(): string {
    return this.owners === null ? "everyone" : `${this.owners.size} owner${this.owners.size === 1 ? "" : "s"}`;
  }
}
