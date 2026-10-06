import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  statSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { runHandoff, target } from "../scripts/secure-fly-handoff.ts";

// All values below are synthetic fixtures. No user files, CLI or network used.
test("secure user handoff scopes tokens, hides secrets and stages without deploying", async () => {
  const root = mkdtempSync(join(tmpdir(), "camel-secure-handoff-"));
  const envPath = join(root, ".env.local");
  const discordPath = join(root, ".data", "discord-secrets.env");
  mkdirSync(join(root, ".data"));
  const original =
    "CAMELAI_API_KEY=synthetic-camel-key\nFLY_API_TOKEN=\nALLOW_LIVE_FLY=false\nFLY_MODE=mock\n";
  const discordToken = "synthetic-discord-token";
  const flyToken = "synthetic-fly-token";
  const calls: {
    args: string[];
    options?: { input?: string; token?: string };
  }[] = [];
  const logs: string[] = [];
  const reset = () => {
    calls.length = 0;
    logs.length = 0;
    writeFileSync(envPath, original, { mode: 0o600 });
    chmodSync(envPath, 0o600);
    writeFileSync(
      discordPath,
      `DISCORD_TOKEN=${discordToken}\nDISCORD_GUILD_ID=${target.guild}\n`,
      { mode: 0o600 },
    );
  };
  const fly = (
    args: string[],
    options?: { input?: string; token?: string },
  ) => {
    calls.push({ args, options });
    if (args[0] === "auth") return target.login;
    if (args[0] === "apps")
      return JSON.stringify([
        {
          Name: target.app,
          Network: target.network,
          Organization: { Slug: target.org },
        },
      ]);
    if (args[0] === "tokens") return JSON.stringify({ token: flyToken });
    if (args[0] === "secrets") return "synthetic CLI output must stay hidden";
    throw new Error("Unexpected operation");
  };
  const run = (extra: Parameters<typeof runHandoff>[0] = {}) =>
    runHandoff({
      root,
      fly,
      confirm: async () => true,
      log: (message) => logs.push(message),
      ...extra,
    });
  try {
    reset();
    await run({ confirm: async () => false });
    assert.equal(calls.length, 0);
    assert.equal(readFileSync(envPath, "utf8"), original);
    await run();
    assert.deepEqual(calls[2].args, [
      "tokens",
      "create",
      "deploy",
      "--app",
      target.app,
      "--name",
      "camel-bots-test",
      "--expiry",
      "2h",
      "--json",
    ]);
    assert.deepEqual(calls[3].args, [
      "secrets",
      "import",
      "--app",
      target.app,
      "--stage",
    ]);
    assert.equal(calls[3].options?.token, flyToken);
    assert.equal(
      calls[3].options?.input,
      `DISCORD_TOKEN=${discordToken}\nDISCORD_GUILD_ID=${target.guild}\n`,
    );
    const saved = parseEnv(readFileSync(envPath, "utf8"));
    assert.equal(saved.FLY_API_TOKEN, flyToken);
    assert.equal(saved.FLY_ORG, "miguel-salinas-549");
    assert.equal(saved.CAMELAI_API_KEY, "synthetic-camel-key");
    assert.equal(saved.ALLOW_LIVE_FLY, "false");
    assert.equal(saved.FLY_MODE, "mock");
    assert.equal(statSync(envPath).mode & 0o777, 0o600);
    assert.ok(!JSON.stringify(calls.map((c) => c.args)).includes(flyToken));
    assert.ok(!JSON.stringify(calls.map((c) => c.args)).includes(discordToken));
    for (const secret of [
      flyToken,
      discordToken,
      "synthetic-camel-key",
      "synthetic CLI output",
    ])
      assert.ok(!logs.join("\n").includes(secret));
    calls.length = 0;
    await assert.rejects(run(), /already present/);
    assert.equal(calls.length, 0);
    await run({ importOnly: true });
    assert.ok(!calls.some((c) => c.args[0] === "tokens"));
    reset();
    chmodSync(envPath, 0o644);
    await assert.rejects(run(), /mode 600/);
    assert.equal(calls.length, 0);
    reset();
    await assert.rejects(
      run({ fly: () => "other-account@example.test" }),
      /account does not match/,
    );
    assert.equal(readFileSync(envPath, "utf8"), original);
    reset();
    await assert.rejects(
      run({
        fly: (args) =>
          args[0] === "auth"
            ? target.login
            : JSON.stringify([
                {
                  Name: target.app,
                  Network: "default",
                  Organization: { Slug: target.org },
                },
              ]),
      }),
      /network mismatch/,
    );
    assert.equal(readFileSync(envPath, "utf8"), original);
    reset();
    await assert.rejects(
      run({
        fly: (args, options) => {
          if (args[0] === "secrets") throw new Error(flyToken + discordToken);
          return fly(args, options);
        },
      }),
      /staging failed/,
    );
    assert.equal(
      parseEnv(readFileSync(envPath, "utf8")).FLY_API_TOKEN,
      flyToken,
    );
    assert.ok(!logs.join("\n").includes(flyToken));
    reset();
    await assert.rejects(
      run({
        fly: (args, options) =>
          args[0] === "tokens" ? flyToken : fly(args, options),
      }),
      /unexpected JSON/,
    );
    assert.equal(readFileSync(envPath, "utf8"), original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
