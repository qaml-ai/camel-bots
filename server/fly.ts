import { z } from "zod";
import { type Bot, type Version } from "./domain.ts";
export const bindingSchema = z
  .object({
    app: z.string().regex(/^[a-z0-9-]{3,60}$/),
    volumeId: z.string().regex(/^vol_[a-z0-9]+$/),
    network: z.string().regex(/^bot-[a-z0-9-]+$/),
    machineId: z
      .string()
      .regex(/^[a-f0-9]{14}$/)
      .optional(),
    expiresAt: z.string().datetime().optional(),
  })
  .strict();
export type Binding = z.infer<typeof bindingSchema>;
export function machineConfig(
  bot: Bot,
  version: Version,
  binding: Binding,
  image: string,
) {
  if (!/@sha256:[a-f0-9]{64}$/.test(image))
    throw new Error("Runner image must use an immutable sha256 digest");
  return {
    image,
    guest: { cpu_kind: "shared", cpus: 1, memory_mb: 256 },
    restart: { policy: "on-failure", max_retries: 3 },
    services: [],
    mounts: [{ volume: binding.volumeId, path: "/data" }],
    env: {
      BOT_ID: bot.id,
      BOT_VERSION: version.id,
      STATE_SCHEMA: "1",
      BOT_DEADLINE: binding.expiresAt || "",
    },
    files: [
      {
        guest_path: "/app/source/bot.js",
        raw_value: Buffer.from(version.files["bot.js"]).toString("base64"),
      },
    ],
    metadata: {
      product: "camel-bots",
      bot_id: bot.id,
      bot_version: version.id,
      source_sha256: version.hash,
    },
    init: { exec: ["/app/runner/entrypoint.sh"] },
  };
}
export class FlyProvider {
  constructor(
    public mode: "mock" | "live" = "mock",
    private fetcher: typeof fetch = fetch,
    private token = process.env.FLY_API_TOKEN,
  ) {}
  async request(path: string, method = "GET", body?: unknown) {
    if (this.mode === "mock")
      throw new Error("Mock request must not reach the network");
    if (process.env.ALLOW_LIVE_FLY !== "true" || !this.token)
      throw new Error(
        "Live Fly deployment requires explicit operator approval and credentials",
      );
    const res = await this.fetcher("https://api.machines.dev/v1/" + path, {
      method,
      headers: {
        Authorization: "Bearer " + this.token,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok)
      throw new Error(
        `Fly operation failed (${res.status}); check status before retrying`,
      );
    if (res.status === 204) return {};
    return res.json();
  }
  async deploy(bot: Bot, version: Version, binding?: Binding) {
    if (this.mode === "mock")
      return {
        version: version.id,
        machineId: bot.deployment?.machineId || "mock-" + bot.id.slice(0, 8),
        state: "started",
        app: "mock-" + bot.id.slice(0, 8),
        volumeId: "mock-volume",
        mode: "mock" as const,
      };
    if (!binding || !bot.connector.secretReady)
      throw new Error(
        "Approved app, volume, segmented network and Discord secret must be provisioned first",
      );
    bindingSchema.parse(binding);
    if (!binding.expiresAt || Date.parse(binding.expiresAt) < Date.now())
      throw new Error("Operator hosting allowance expired or is missing");
    if (!process.env.FLY_ORG) throw new Error("Fly organization is required");
    const apps = await this.request(
      "apps?org_slug=" + encodeURIComponent(process.env.FLY_ORG),
    );
    const app = apps.apps?.find((a: any) => a.name === binding.app);
    if (app?.network !== binding.network)
      throw new Error("Fly private network isolation could not be verified");
    const volumes = await this.request(`apps/${binding.app}/volumes`);
    const volume = volumes.find(
      (v: any) => v.id === binding.volumeId && v.encrypted === true,
    );
    if (!volume || !/^[a-z]{3}$/.test(volume.region))
      throw new Error("Approved encrypted bot volume with a region not found");
    const machines = await this.request(`apps/${binding.app}/machines`);
    if (machines.length > 1) throw new Error("One Machine per bot is required");
    const existing = machines[0];
    if (existing && existing.config?.metadata?.bot_id !== bot.id)
      throw new Error("Machine ownership mismatch");
    const config = machineConfig(
      bot,
      version,
      binding,
      version.runnerImage || "",
    );
    const path = `apps/${binding.app}/machines`;
    // Creation is never retried blindly. On uncertainty the operator reconciles by bot metadata.
    const m = await this.request(
      path + (existing ? "/" + existing.id : ""),
      "POST",
      {
        name: "bot-" + bot.id.slice(0, 8),
        region: volume.region,
        config,
        ...(existing ? { current_version: existing.instance_id } : {}),
      },
    );
    await this.request(`${path}/${m.id}/wait?state=started&timeout=30`);
    return {
      version: version.id,
      machineId: m.id,
      state: "started",
      app: binding.app,
      volumeId: binding.volumeId,
      mode: "live" as const,
    };
  }
  async stop(bot: Bot) {
    if (!bot.deployment) throw new Error("No deployment yet");
    if (this.mode === "live")
      await this.request(
        `apps/${bot.deployment.app}/machines/${bot.deployment.machineId}/stop`,
        "POST",
        { signal: "SIGTERM", timeout: "10s" },
      );
    return { ...bot.deployment, state: "stopped" };
  }
  async status(bot: Bot) {
    if (!bot.deployment) return null;
    if (this.mode === "mock") return bot.deployment;
    const m = await this.request(
      `apps/${bot.deployment.app}/machines/${bot.deployment.machineId}`,
    );
    return { ...bot.deployment, state: m.state };
  }
  async logs(bot: Bot) {
    if (!bot.deployment) return [];
    if (bot.deployment.state === "stopped") return bot.runtimeLogs || [];
    if (this.mode === "mock")
      return [
        {
          at: bot.updatedAt,
          text: `[local simulation] ${bot.deployment.state} · version ${bot.deployment.version}`,
        },
      ];
    const result = await this.request(
      `apps/${bot.deployment.app}/machines/${bot.deployment.machineId}/exec`,
      "POST",
      {
        cmd: "node --experimental-strip-types /app/runner/read-logs.ts",
        timeout: 5,
      },
    );
    if (result.exit_code) throw new Error("Runner log reader failed");
    return z
      .array(
        z
          .object({ at: z.string().max(40), text: z.string().max(200) })
          .strict(),
      )
      .max(100)
      .parse(JSON.parse(result.stdout || "[]"));
  }
}
