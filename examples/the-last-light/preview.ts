// Trusted local fixture transport. Bot source is never imported or host-evaluated.
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execute } from "../../server/sandbox.ts";
import { hashText, artifactHash } from "../../server/engine.ts";
import type { CapabilityProposal } from "../../server/discord-capabilities.ts";
import { actors, artifact, fixtureEvent, type Actor } from "./fixture.ts";

type Entry = {
  actor: Actor;
  input: string;
  private: boolean;
  proposal: CapabilityProposal;
  time: string;
};
type Claim = { actor: Actor; key: string; generation: number; expires: number };
export async function createPreview(directory: string) {
  directory = resolve(directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const compiled = await artifact(),
    release = artifactHash(compiled),
    token = randomBytes(32).toString("hex");
  const db = new DatabaseSync(join(directory, "rehearsal.sqlite"));
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS head(id INTEGER PRIMARY KEY CHECK(id=1),generation INTEGER NOT NULL); INSERT OR IGNORE INTO head VALUES(1,0); CREATE TABLE IF NOT EXISTS log(id INTEGER PRIMARY KEY,generation INTEGER NOT NULL,payload TEXT NOT NULL); CREATE TABLE IF NOT EXISTS resets(id TEXT PRIMARY KEY,generation INTEGER NOT NULL)",
  );
  let tail: Promise<unknown> = Promise.resolve(),
    pending = 0,
    closing = false;
  const claims = new Map<string, Claim>();
  const head = () =>
    Number(
      db.prepare("SELECT generation FROM head WHERE id=1").get()!.generation,
    );
  function queue<T>(fn: () => Promise<T>): Promise<T> {
    if (closing || pending >= 16)
      return Promise.reject(Error("Rehearsal busy. Try again in a moment."));
    pending++;
    const result = tail.then(fn);
    tail = result
      .catch(() => {})
      .finally(() => {
        pending--;
      });
    return result;
  }
  function snapshot() {
    const generation = head();
    const entries = db
      .prepare(
        "SELECT payload FROM log WHERE generation=? ORDER BY id DESC LIMIT 40",
      )
      .all(generation)
      .reverse()
      .map((x) => JSON.parse(String(x.payload)) as Entry);
    const latest = entries.at(-1);
    for (const [id, claim] of claims)
      if (claim.expires < Date.now() || claim.generation !== generation)
        claims.delete(id);
    const buttons = (latest?.proposal.actions[0]?.response.buttons ?? []).map(
      (button) => {
        const id = randomUUID();
        claims.set(id, {
          actor: latest!.actor,
          key: button.key,
          generation,
          expires: Date.now() + 15 * 60_000,
        });
        return { id, label: button.label, actor: latest!.actor };
      },
    );
    while (claims.size > 256) claims.delete(claims.keys().next().value!);
    return {
      entries,
      buttons,
      generation,
      release,
      token,
      runtime: "Pinned workerd · restricted Mac sandbox",
      mode: "Fixture builder · simulated hosting · no live Discord",
    };
  }
  const respond = (
    res: import("node:http").ServerResponse,
    status: number,
    body: unknown,
  ) => {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(body));
  };
  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; style-src 'self'; img-src 'self' data:; script-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    const address = server.address();
    const expected = `127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    if (req.headers.host !== expected)
      return respond(res, 403, { error: "Use the loopback preview URL." });
    try {
      if (req.method === "GET" && req.url === "/api/state") {
        return respond(res, 200, await queue(async () => snapshot()));
      }
      if (
        req.method === "POST" &&
        ["/api/event", "/api/reset"].includes(req.url || "")
      ) {
        if (
          req.headers.origin !== `http://${expected}` ||
          req.headers["x-rehearsal-token"] !== token ||
          req.headers["content-type"] !== "application/json"
        )
          return respond(res, 403, {
            error: "Rehearsal origin/token rejected. Reload the preview.",
          });
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (Buffer.byteLength(body) > 4096)
            return respond(res, 413, { error: "Message too long." });
        }
        const input = JSON.parse(body);
        const result = await queue(async () => {
          db.exec("BEGIN IMMEDIATE");
          try {
            if (req.url === "/api/reset") {
              if (
                input.confirm !== "THE LAST LIGHT" ||
                !/^[a-f0-9-]{36}$/.test(input.operationId)
              )
                throw Error("Type THE LAST LIGHT to reset rehearsal data.");
              const existing = db
                .prepare("SELECT generation FROM resets WHERE id=?")
                .get(input.operationId);
              if (!existing) {
                if (head() >= 8)
                  throw Error(
                    "Eight rehearsal copies retained. Use a new local data directory to explore more paths.",
                  );
                const generation = head() + 1;
                db.prepare("INSERT INTO resets VALUES(?,?)").run(
                  input.operationId,
                  generation,
                );
                db.prepare("UPDATE head SET generation=? WHERE id=1").run(
                  generation,
                );
                claims.clear();
              }
            } else {
              if (
                typeof input.actor !== "string" ||
                !Object.hasOwn(actors, input.actor)
              )
                throw Error("Choose a fixture crew member.");
              const actor = input.actor as Actor;
              let text = input.text;
              let button = false;
              if (input.component) {
                const claim = claims.get(input.component);
                if (
                  !claim ||
                  claim.actor !== actor ||
                  claim.generation !== head() ||
                  claim.expires <= Date.now()
                )
                  throw Error(
                    "This choice belongs to another crew member or an expired card. Send @bot quest for your own choices.",
                  );
                text = claim.key;
                button = true;
              }
              if (typeof text !== "string" || text.length > 500)
                throw Error("Send a message of at most 500 characters.");
              const generation = head(),
                event = fixtureEvent(actor, release, text, button);
              const proposal = await execute(
                compiled,
                event,
                join(directory, `generation-${generation}`),
                hashText("the-last-light-standalone-rehearsal-v1"),
              );
              const entry: Entry = {
                actor,
                input: button
                  ? `Chose: ${input.label || "a button"}`.slice(0, 120)
                  : text,
                private: button,
                proposal,
                time: new Date().toISOString(),
              };
              db.prepare("INSERT INTO log(generation,payload) VALUES(?,?)").run(
                generation,
                JSON.stringify(entry),
              );
              db.prepare(
                "DELETE FROM log WHERE generation=? AND id NOT IN (SELECT id FROM log WHERE generation=? ORDER BY id DESC LIMIT 40)",
              ).run(generation, generation);
            }
            db.exec("COMMIT");
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
          return snapshot();
        });
        return respond(res, 200, result);
      }
      const assets: Record<string, [string, string]> = {
        "/": ["index.html", "text/html"],
        "/app.js": ["app.js", "text/javascript"],
        "/style.css": ["style.css", "text/css"],
      };
      if (req.method === "GET" && req.url && assets[req.url]) {
        const [file, type] = assets[req.url];
        res.writeHead(200, {
          "Content-Type": type,
          "Cache-Control": "no-store",
        });
        res.end(readFileSync(new URL(`./preview/${file}`, import.meta.url)));
      } else respond(res, 404, { error: "Not found" });
    } catch (error) {
      respond(res, 400, { error: (error as Error).message });
    }
  });
  return {
    server,
    async close() {
      closing = true;
      await tail;
      if (server.listening)
        await new Promise<void>((r) => server.close(() => r()));
      db.close();
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const preview = await createPreview(
    process.env.LIGHT_DATA_DIR || join(root, ".data/last-light-rehearsal"),
  );
  preview.server.once("error", (error: NodeJS.ErrnoException) => {
    console.error(
      `Rehearsal could not listen (${error.code || "error"}). Choose an unused LIGHT_PORT.`,
    );
    void preview.close().then(() => {
      process.exitCode = 1;
    });
  });
  preview.server.listen(
    Number(process.env.LIGHT_PORT || 4328),
    "127.0.0.1",
    () => {
      const address = preview.server.address() as { port: number };
      console.log(
        `The Last Light rehearsal: http://127.0.0.1:${address.port}\nFixture builder · simulated hosting · restricted native Worker · no live Discord`,
      );
    },
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      void preview.close().then(() => process.exit(0));
    });
}
