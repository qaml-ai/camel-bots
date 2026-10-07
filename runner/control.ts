import { createServer } from "node:http";
import { chmodSync, existsSync } from "node:fs";
import { z } from "zod";
import { type Broker, EnrollmentProof } from "./broker.ts";
import { type Version } from "../server/domain.ts";
import {
  DiscordPlatformRpcRequest,
  assertPublicDiscordResult,
  discordPlatformRequestLimit,
  type DiscordPlatformEndpoint,
} from "../server/discord-platform-rpc.ts";
import { PROFILE_BODY_LIMIT } from "../server/byob-profile.ts";
const Request = z
  .object({
    owner: z.string().min(1).max(100),
    bot: z.string().uuid(),
    action: z.enum([
      "deploy",
      "stop",
      "status",
      "logs",
      "test",
      "simulate",
      "reset-playground",
      "enroll",
      "enrollment",
      "archive",
    ]),
    proof: EnrollmentProof.optional(),
    version: z.unknown().optional(),
    files: z.unknown().optional(),
    event: z.unknown().optional(),
    resetId: z.string().uuid().optional(),
    confirmed: z.literal(true).optional(),
  })
  .strict();
export async function listenControl(
  broker: Broker,
  socket: string,
  discord?: DiscordPlatformEndpoint,
) {
  if (existsSync(socket))
    throw Error(
      "Runner socket exists; reconcile previous process before start",
    );
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    try {
      if (
        req.method !== "POST" ||
        !["/control", "/discord-platform"].includes(req.url || "")
      )
        throw Error("Route denied");
      let raw = Buffer.alloc(0);
      for await (const data of req) {
        raw = Buffer.concat([raw, data]);
        if (
          raw.length >
          (req.url === "/discord-platform" ? PROFILE_BODY_LIMIT : 32768)
        )
          throw Error("Request limit");
      }
      if (req.url === "/discord-platform") {
        if (!discord) throw Error("Private Discord route denied");
        const input = DiscordPlatformRpcRequest.parse(
          JSON.parse(raw.toString("utf8")),
        );
        if (raw.length > discordPlatformRequestLimit(input))
          throw Error("Private request limit");
        raw.fill(0);
        try {
          const result = await discord.call(input);
          assertPublicDiscordResult(result);
          const output = JSON.stringify(result ?? null);
          if (Buffer.byteLength(output) > 32768)
            throw Error("Private response limit");
          res.end(output);
        } finally {
          if (
            input.payload &&
            typeof input.payload === "object" &&
            "token" in input.payload
          )
            (input.payload as { token: unknown }).token = "";
        }
        return;
      }
      const input = Request.parse(JSON.parse(raw.toString("utf8")));
      let result;
      switch (input.action) {
        case "archive":
          result = await broker.archive(input.owner, input.bot);
          break;
        case "enroll":
          result = await broker.enroll(input.owner, input.bot, input.proof);
          break;
        case "enrollment":
          result = broker.enrollment(input.owner, input.bot);
          break;
        case "test":
        case "simulate":
          result = await broker.rehearse(
            input.owner,
            input.bot,
            input.files,
            input.action === "simulate" ? input.event : undefined,
          );
          break;
        case "reset-playground":
          if (!input.resetId || input.confirmed !== true)
            throw Error("Reset confirmation required");
          result = await broker.resetPlayground(
            input.owner,
            input.bot,
            input.resetId,
            input.confirmed,
          );
          break;
        case "deploy":
          result = await broker.deploy(
            input.owner,
            input.bot,
            input.version as Version,
          );
          if (discord?.publishCommands)
            result = {
              ...result,
              commands: discord.publishCommands(
                { ownerId: input.owner, projectId: input.bot },
                (input.version as Version).hash,
              ),
            };
          break;
        case "stop":
          result = await broker.stop(input.owner, input.bot);
          break;
        case "status":
          result = broker.status(input.owner, input.bot);
          if (result && discord?.commandStatus)
            result = {
              ...result,
              commands: discord.commandStatus({
                ownerId: input.owner,
                projectId: input.bot,
              }),
            };
          break;
        case "logs":
          result = broker.logs(input.owner, input.bot);
          break;
      }
      res.end(JSON.stringify(result));
    } catch (error) {
      res.statusCode = 400;
      res.end(
        JSON.stringify({
          error: "Runner rejected operation",
          ...((error as { code?: string }).code ===
          "MIGRATION_VALIDATION_FAILED"
            ? { code: "MIGRATION_VALIDATION_FAILED" }
            : {}),
        }),
      );
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => {
      chmodSync(socket, 0o660);
      resolve();
    });
  });
  return server;
}
