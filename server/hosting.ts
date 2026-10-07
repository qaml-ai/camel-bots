import { dirname, join } from "node:path";
import { PlaygroundState } from "../runner/playground-state.ts";
import { request } from "node:http";
import type { EnrollmentProof, Allowance } from "../runner/broker.ts";
import {
  type Bot,
  type Version,
  type TestReport,
  type BotEvent,
  type Proposal,
} from "./domain.ts";
export interface Hosting {
  readonly mode: "mock" | "live";
  readonly image?: string;
  enroll?(bot: Bot, proof: EnrollmentProof): Promise<Allowance>;
  enrollment?(bot: Bot): Promise<Allowance | null>;
  archive?(bot: Bot): Promise<unknown>;
  deploy(bot: Bot, version: Version): Promise<NonNullable<Bot["deployment"]>>;
  stop(bot: Bot): Promise<NonNullable<Bot["deployment"]>>;
  status(bot: Bot): Promise<Bot["deployment"] | null>;
  test?(bot: Bot): Promise<TestReport>;
  simulate?(bot: Bot, event: BotEvent): Promise<Proposal>;
  resetPlayground?(
    bot: Bot,
    resetId: string,
    confirmed: boolean,
  ): Promise<{ reset: boolean; recoveryId: string; generation: number }>;
  close?(): Promise<void>;
  logs(bot: Bot): Promise<{ at: string; text: string }[]>;
}
export class HostingProvider implements Hosting {
  readonly image = process.env.SANDBOX_IMAGE;
  private playground?: PlaygroundState;
  private closed = false;
  constructor(
    public readonly mode: "mock" | "live",
    private socket = process.env.RUNNER_SOCKET || "/run/camel-bots/runner.sock",
    private playgroundDirectory = join(
      dirname(process.env.CONTROL_DB_PATH || ".data/control.sqlite"),
      "playground",
    ),
  ) {}
  private call(
    bot: Bot,
    action: string,
    version?: Version,
    rehearsal?: {
      files?: Bot["files"];
      event?: BotEvent;
      proof?: EnrollmentProof;
      resetId?: string;
      confirmed?: boolean;
    },
  ): Promise<any> {
    if (process.env.ALLOW_LOCAL_RUNNER !== "true")
      return Promise.reject(Error("Linux runner requires operator approval"));
    const body = JSON.stringify({
      owner: bot.owner,
      bot: bot.id,
      action,
      ...(version ? { version } : {}),
      ...rehearsal,
    });
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: this.socket,
          path: "/control",
          method: "POST",
          timeout: 10000,
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
          },
        },
        (res) => {
          res.on("aborted", () =>
            reject(Error("Runner response interrupted; reconcile release")),
          );
          res.on("error", () =>
            reject(Error("Runner response interrupted; reconcile release")),
          );
          let output = "";
          res.on("data", (chunk) => {
            output += chunk;
            if (Buffer.byteLength(output) > 32000) req.destroy();
          });
          res.on("end", () => {
            if (res.statusCode === 400) {
              try {
                if (JSON.parse(output).code === "MIGRATION_VALIDATION_FAILED")
                  return reject(
                    Object.assign(
                      Error(
                        "Migration validation on current data failed; previous release retained",
                      ),
                      { code: "MIGRATION_VALIDATION_FAILED" },
                    ),
                  );
              } catch {}
            }
            if (res.statusCode !== 200)
              return reject(
                Error(
                  "Runner rejected operation; check allowance or reconcile deployment",
                ),
              );
            try {
              resolve(JSON.parse(output));
            } catch {
              reject(Error("Invalid runner response"));
            }
          });
        },
      );
      req.on("timeout", () => req.destroy());
      req.on("error", () =>
        reject(
          Error("Runner unavailable; deployment may require reconciliation"),
        ),
      );
      req.end(body);
    });
  }
  async enroll(bot: Bot, proof: EnrollmentProof): Promise<Allowance> {
    if (this.mode !== "live")
      throw Error("Discord enrollment requires the hosted Gateway");
    return this.call(bot, "enroll", undefined, { proof });
  }
  async archive(bot: Bot) {
    return this.mode === "live"
      ? this.call(bot, "archive")
      : { owner: bot.owner, bot: bot.id, archived: true, retained: true };
  }
  async enrollment(bot: Bot): Promise<Allowance | null> {
    if (this.mode !== "live") return null;
    return this.call(bot, "enrollment");
  }
  async test(bot: Bot): Promise<TestReport> {
    if (this.mode === "live")
      return this.call(bot, "test", undefined, { files: bot.files });
    const { testFiles } = await import("./sandbox.ts");
    return testFiles(bot.files);
  }
  async simulate(bot: Bot, event: BotEvent): Promise<Proposal> {
    if (this.mode === "live")
      return this.call(bot, "simulate", undefined, { files: bot.files, event });
    return (await this.playgroundState()).simulate(
      bot.owner,
      bot.id,
      bot.files,
      event,
    );
  }
  private async playgroundState() {
    const { execute } = await import("./sandbox.ts");
    if (this.closed) throw Error("Playground shutting down");
    return (this.playground ??= new PlaygroundState(
      this.playgroundDirectory,
      execute,
    ));
  }
  async resetPlayground(bot: Bot, resetId: string, confirmed: boolean) {
    if (this.mode === "live")
      return this.call(bot, "reset-playground", undefined, {
        resetId,
        confirmed,
      });
    return (await this.playgroundState()).reset(
      bot.owner,
      bot.id,
      resetId,
      confirmed,
    );
  }
  async close() {
    this.closed = true;
    await this.playground?.close();
  }
  async deploy(bot: Bot, version: Version) {
    if (this.mode === "live") return this.call(bot, "deploy", version);
    return {
      version: version.id,
      machineId: "simulation",
      volumeId: "simulation",
      app: "local-simulation",
      mode: "mock" as const,
      state: "started",
    };
  }
  async stop(bot: Bot) {
    if (this.mode === "live") return this.call(bot, "stop");
    if (!bot.deployment) throw Error("No deployment yet");
    return { ...bot.deployment, state: "stopped" };
  }
  async status(bot: Bot) {
    return this.mode === "live"
      ? this.call(bot, "status")
      : bot.deployment || null;
  }
  async logs(bot: Bot) {
    return this.mode === "live"
      ? this.call(bot, "logs")
      : bot.deployment
        ? [
            {
              at: new Date().toISOString(),
              text: "[local simulation] " + bot.deployment.state,
            },
          ]
        : [];
  }
}
