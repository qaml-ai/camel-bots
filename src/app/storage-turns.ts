import { TurnExpired } from "../storage/bot-database.ts";

type Lane = "interactive" | "background" | "barrier";

/** A bot's event queue across its databases. Matches BotDatabase's priority and deadline rules. */
export class StorageTurns {
  users = 0;
  private count = 0;
  private readonly waiting: Array<{ lane: Lane; start: () => void }> = [];
  get queued() { return this.count; }
  get backlog() { return Math.max(0, this.count - 1); }
  waitingIn(lane: Lane) { return this.waiting.filter(turn => turn.lane === lane).length; }

  async enter(lane: Lane, deadline?: number): Promise<() => void> {
    if (deadline !== undefined && deadline <= Date.now()) throw new TurnExpired();
    const previous = this.count++;
    if (previous) await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const turn = { lane, start: () => { clearTimeout(timer); resolve(); } };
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
