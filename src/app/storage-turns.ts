import { TurnExpired } from "../storage/bot-database.ts";

type Lane = "interactive" | "background" | "barrier";

/** A bot's event queue across its databases. Matches BotDatabase's priority, deadline and page counting rules. */
export class StorageTurns {
  users = 0;
  private count = 0;
  private readonly waiting: Array<{ lane: Lane; page: boolean; start: () => void }> = [];
  get queued() { return this.count; }
  get backlog() { return Math.max(0, this.count - 1); }
  /** Page calls waiting (`enter`'s `page`): in `backlog` too, but not the bot's own waits (BotDatabase.pages). */
  get pages() { return this.waiting.filter(turn => turn.page).length; }
  /** Waiting in `lane`; without page calls when `pages` is false. */
  waitingIn(lane: Lane, { pages = true } = {}) { return this.waiting.filter(turn => turn.lane === lane && (pages || !turn.page)).length; }

  async enter(lane: Lane, deadline?: number, page = false): Promise<() => void> {
    if (deadline !== undefined && deadline <= Date.now()) throw new TurnExpired();
    const previous = this.count++;
    if (previous) await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const turn = { lane, page, start: () => { clearTimeout(timer); resolve(); } };
      this.waiting.push(turn);
      if (deadline !== undefined) timer = setTimeout(() => {
        const index = this.waiting.indexOf(turn);
        if (index < 0) return;
        this.waiting.splice(index, 1);
        this.count--;
        reject(new TurnExpired());
      }, Math.max(0, deadline - Date.now()));
    });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.count--;
      const barrier = this.waiting.findIndex(turn => turn.lane === "barrier");
      const interactive = this.waiting.findIndex((turn, index) => turn.lane === "interactive" && (barrier < 0 || index < barrier));
      this.waiting.splice(interactive < 0 ? 0 : interactive, 1)[0]?.start();
    };
    if (deadline !== undefined && deadline <= Date.now()) { release(); throw new TurnExpired(); }
    return release;
  }
}
