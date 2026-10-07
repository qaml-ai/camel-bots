import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { buildPackage } from "../plugins/camel-bots/build-package.mjs";

test("offline package fixture preserves portable metadata and exactly five positive/three negative unrun cases without bindings or credentials", () => {
  const root = mkdtempSync(join(tmpdir(), "chatgpt-package-test-"));
  try {
    const output = join(root, "fixture-only.zip"),
      endpoint = "https://fixture.example.test/chatgpt/mcp";
    assert.throws(() => buildPackage({ endpoint, output }), /verified/);
    for (const endpoint of [
      "http://localhost/chatgpt/mcp",
      "https://example.test/mcp",
      "https://example.test/chatgpt/mcp?token=x",
    ])
      assert.throws(() =>
        buildPackage({ endpoint, output, endpointVerified: true }),
      );
    buildPackage({ endpoint, output, endpointVerified: true });
    const names = execFileSync("unzip", ["-Z1", output], { encoding: "utf8" })
      .trim()
      .split("\n");
    assert.ok(names.every((name) => name.startsWith("camel-bots/")));
    assert.ok(names.includes("camel-bots/mcp.json"));
    assert.doesNotMatch(
      names.join("\n"),
      /\.app\.json|node_modules|build-package|\.env|\.git/,
    );
    const manifest = JSON.parse(
      execFileSync("unzip", ["-p", output, "camel-bots/plugin.json"], {
        encoding: "utf8",
      }),
    );
    const info = manifest.extensions["com.openai"],
      listing = info.interface;
    assert.equal(manifest.name, "camel-bots");
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    assert.equal(manifest.apps, undefined);
    assert.equal(info.apps, undefined);
    assert.ok(
      listing.displayName.length <= 30 &&
        listing.shortDescription.length <= 30 &&
        listing.longDescription.length <= 4000,
    );
    assert.ok(
      listing.defaultPrompt.length <= 3 &&
        new Set(listing.defaultPrompt).size === listing.defaultPrompt.length,
    );
    assert.ok(
      listing.defaultPrompt.every((p) => p.length <= 128 && !p.includes("@")),
    );
    assert.equal(info.review.test_cases.positive.length, 5);
    assert.equal(info.review.test_cases.negative.length, 3);
    for (const c of info.review.test_cases.positive)
      for (const field of [
        "description",
        "prompt",
        "tools_triggered",
        "expected_behavior",
      ])
        assert.equal(typeof c[field], "string");
    assert.equal(info.review.demo_recording_url, undefined);
    assert.equal(listing.developerName, undefined);
    assert.equal(listing.websiteURL, undefined);
    assert.doesNotMatch(
      JSON.stringify(manifest),
      /password|client_secret|Bearer /,
    );
    const mcp = JSON.parse(
      execFileSync("unzip", ["-p", output, "camel-bots/mcp.json"], {
        encoding: "utf8",
      }),
    );
    assert.deepEqual(mcp.mcpServers["camel-bots"], {
      type: "streamable-http",
      url: endpoint,
    });
    const skill = execFileSync(
      "unzip",
      ["-p", output, "camel-bots/skills/bot-authoring/SKILL.md"],
      { encoding: "utf8" },
    );
    assert.match(skill, /name: bot-authoring/);
    assert.match(skill, /confirmDeployment=true/);
    // Rebuilding overwrites an archive instead of retaining obsolete zip entries.
    buildPackage({ endpoint, output, endpointVerified: true });
    assert.ok(readFileSync(output).length > 1000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
