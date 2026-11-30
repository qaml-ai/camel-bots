import assert from "node:assert/strict";
import { test } from "node:test";
import { CamelRun, CamelRunError } from "../src/app/camelrun.ts";
import { PictureScanner, PICTURE_SEXUAL_MAX } from "../src/runtime/picture-scan.ts";
import { pictureModeration } from "./fixtures/picture-moderation.ts";

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), jpg = new Uint8Array([255, 216, 255]);
const client = (fetch: typeof globalThis.fetch) => new CamelRun({ url: "https://camelrun.example", apiKey: "test-picture-key", fetch });
const scanner = (body: unknown) => new PictureScanner(client(async () => Response.json(body)));

test("moderateImage posts raw PNG/JPEG bytes with the configured bearer key, fetch and signal", async () => {
  for (const [bytes, type] of [[png, "image/png"], [jpg, "image/jpeg"]] as const) {
    const signal = AbortSignal.timeout(5_000), moderation = pictureModeration();
    let calls = 0;
    const camelRun = client(async (url, init) => {
      calls++;
      assert.equal(String(url), "https://camelrun.example/v2/moderations/images");
      assert.equal(init?.method, "POST");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-picture-key");
      assert.equal(new Headers(init?.headers).get("content-type"), type);
      assert.deepEqual(init?.body, bytes);
      assert.equal(init?.signal, signal);
      return Response.json(moderation);
    });
    assert.deepEqual(await camelRun.moderateImage(bytes, type, signal), moderation);
    assert.equal(calls, 1);
  }
});

test("picture policy allows a checked image, refuses the sexual flag or score >= 0.2, and allows 0.19", async () => {
  assert.equal(PICTURE_SEXUAL_MAX, 0.2);
  for (const [moderation, status] of [
    [pictureModeration(), "ok"],
    [pictureModeration({ categories: { sexual: true } }), "refused"],
    [pictureModeration({ category_scores: { sexual: 0.2 } }), "refused"],
    [pictureModeration({ category_scores: { sexual: 0.9 } }), "refused"],
    [pictureModeration({ category_scores: { sexual: 0.19 } }), "ok"],
  ] as const) {
    const check = scanner(moderation);
    assert.equal(await check.checkPicture(jpg), status);
    assert.deepEqual(await check.checkPictureDetails(jpg), { status, moderation });
  }
});

test("other flags and scores are recorded, including sexual/minors, without changing the sexual policy", async () => {
  const moderation = pictureModeration({ flagged: true,
    categories: { sexual: false, "sexual/minors": true, violence: true },
    category_scores: { sexual: 0.01, "sexual/minors": 1, violence: 1 } });
  assert.equal(await scanner(moderation).checkPicture(jpg), "ok");
  assert.deepEqual(await scanner(moderation).checkPictureDetails(jpg), { status: "ok", moderation });
});

for (const status of [301, 400, 401, 403, 404, 429, 500, 502, 503]) {
  test(`HTTP ${status} propagates CamelRunError and makes the scan unavailable`, async () => {
    // Even a valid-looking success payload cannot turn a non-OK status into permission.
    const camelRun = client(async () => Response.json(pictureModeration(), { status }));
    await assert.rejects(camelRun.moderateImage(png, "image/png", AbortSignal.timeout(5_000)),
      (error: unknown) => error instanceof CamelRunError && error.status === status);
    assert.equal(await new PictureScanner(camelRun).checkPicture(jpg), "unavailable");
  });
}

test("missing client, network errors, empty replies and invalid JSON are unavailable", async () => {
  assert.equal(await new PictureScanner().checkPicture(jpg), "unavailable");
  for (const fetch of [async () => { throw new Error("network failed"); },
    async () => new Response("not json"), async () => new Response(null, { status: 204 })]) {
    assert.equal(await new PictureScanner(client(fetch)).checkPicture(jpg), "unavailable");
  }
});

test("the five-second default and short test deadlines abort the request, including response body reads", async t => {
  const timeout = AbortSignal.timeout.bind(AbortSignal), deadlines: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => { deadlines.push(ms); return timeout(ms); });
  await scanner(pictureModeration()).checkPicture(jpg);
  assert.deepEqual(deadlines, [5_000]);
  // AbortSignal.timeout is unref'ed; keep the test alive until it fires.
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    for (const bodyRead of [false, true]) {
      const state: { signal?: AbortSignal; aborted: boolean } = { aborted: false };
      const camelRun = client(async (_url, init) => {
        const signal = init?.signal;
        assert.ok(signal);
        state.signal = signal;
        if (bodyRead) return new Response(new ReadableStream({ start(controller) {
          signal.addEventListener("abort", () => { state.aborted = true; controller.error(signal.reason); }, { once: true });
        } }));
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => { state.aborted = true; reject(signal.reason); }, { once: true });
        });
      });
      assert.equal(await new PictureScanner(camelRun, 5).checkPicture(jpg), "unavailable");
      assert.equal(state.signal?.aborted, true);
      assert.equal(state.aborted, true);
    }
    // The scanner also fails closed if a fetch implementation fails to respect its signal.
    assert.equal(await new PictureScanner(client(() => new Promise(() => {})), 5).checkPicture(jpg), "unavailable");
  } finally { clearInterval(keepAlive); }
});

test("bad shapes and missing sexual image coverage are unavailable", async () => {
  const valid = pictureModeration();
  const bad: unknown[] = [null, [], "ok", {},
    ...Object.keys(valid).map(key => Object.fromEntries(Object.entries(valid).filter(([name]) => name !== key))),
    { ...valid, id: 123 }, { ...valid, id: "" }, { ...valid, model: {} }, { ...valid, model: " " }, { ...valid, flagged: "false" },
    { ...valid, categories: [] }, { ...valid, categories: { sexual: "false" } }, { ...valid, categories: {} },
    { ...valid, category_scores: { sexual: "0.01" } }, { ...valid, category_scores: { sexual: null } },
    { ...valid, category_scores: { sexual: -0.1 } }, { ...valid, category_scores: { sexual: 1.1 } },
    { ...valid, category_scores: {} }, { ...valid, category_scores: [] },
    { ...valid, category_applied_input_types: [] }, { ...valid, category_applied_input_types: {} },
    { ...valid, category_applied_input_types: { sexual: [] } },
    { ...valid, category_applied_input_types: { sexual: ["text"] } },
    { ...valid, category_applied_input_types: { sexual: "image" } },
    { ...valid, category_applied_input_types: { sexual: ["image", null] } },
  ];
  for (const body of bad) assert.equal(await scanner(body).checkPicture(jpg), "unavailable", JSON.stringify(body));
  const camelRun = client(async () => new Response('{"id":"m","model":"m","flagged":false,"categories":{"sexual":false},"category_scores":{"sexual":1e400},"category_applied_input_types":{"sexual":["image"]}}'));
  assert.equal(await new PictureScanner(camelRun).checkPicture(jpg), "unavailable");
});

test("only redrawn JPEG bytes are sent to moderation", async () => {
  let calls = 0;
  const check = new PictureScanner(client(async () => { calls++; return Response.json(pictureModeration()); }));
  for (const bytes of [png, Buffer.from("GIF89a"), Buffer.from("RIFF0000WEBP"), new Uint8Array()]) {
    assert.equal(await check.checkPicture(bytes), "unavailable");
  }
  assert.equal(calls, 0);
});

test("a saved-image scanner sends PNG and JPEG with their content type", async () => {
  const sent: Array<[unknown, string | null]> = [];
  const check = new PictureScanner(client(async (_url, init) => {
    sent.push([init?.body, new Headers(init?.headers).get("content-type")]);
    return Response.json(pictureModeration());
  }), undefined, ["image/jpeg", "image/png"]);
  assert.equal(await check.checkPicture(png), "ok");
  assert.equal(await check.checkPicture(jpg), "ok");
  assert.equal(await check.checkPicture(Buffer.from("GIF89a")), "unavailable");
  assert.deepEqual(sent, [[png, "image/png"], [jpg, "image/jpeg"]]);
});
