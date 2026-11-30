import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { RTCPeerConnection, useOPUS, type RTCDataChannel } from "werift";
import { OpenAIPeer } from "../src/app/voice-v2/openai-peer.ts";
import type { PeerEvent } from "../src/app/voice-v2/peer.ts";

async function waitFor(check: () => boolean, description: string): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await pause(10);
  }
}

async function connectedPeer(t: TestContext) {
  const realNow = Date.now;
  let elapsed = 0;
  t.mock.method(Date, "now", () => realNow() + elapsed);
  const failures: string[] = [];
  const events: PeerEvent[] = [];
  const peer = new OpenAIPeer(() => {}, event => events.push(event), reason => failures.push(reason));
  const provider = new RTCPeerConnection({
    codecs: { audio: [useOPUS()] },
    bundlePolicy: "max-bundle",
    iceServers: [],
    iceAdditionalHostAddresses: ["127.0.0.1"],
  });
  let channel: RTCDataChannel | undefined;
  provider.onDataChannel.subscribe(value => { channel = value; });
  t.after(async () => {
    await peer.close();
    await provider.close();
  });
  await provider.setRemoteDescription({ type: "offer", sdp: await peer.offer() });
  await provider.setLocalDescription(await provider.createAnswer());
  await peer.answer(provider.localDescription!.sdp);
  await waitFor(() => channel?.readyState === "open", "provider events channel");
  assert.deepEqual(failures, []);
  return {
    failures,
    advance(ms: number) { elapsed += ms; },
    async event(event: PeerEvent) {
      const before = events.length;
      channel!.send(JSON.stringify(event));
      await waitFor(() => events.length > before, `peer event ${event.type}`);
    },
    async close() {
      channel!.close();
      await waitFor(() => failures.length > 0, "provider close reaching the peer");
      return failures[0];
    },
  };
}

test("an established OpenAI events channel closing after four quiet minutes ends idle", { timeout: 20_000 }, async t => {
  const call = await connectedPeer(t);
  call.advance(4 * 60_000);
  assert.equal(await call.close(), "idle");
});

test("an OpenAI events channel closing before four quiet minutes is an error", { timeout: 20_000 }, async t => {
  const call = await connectedPeer(t);
  call.advance(3 * 60_000);
  assert.equal(await call.close(), "OpenAI events channel closed");
});

test("new speech restarts the OpenAI idle-close window", { timeout: 20_000 }, async t => {
  const call = await connectedPeer(t);
  call.advance(5 * 60_000);
  await call.event({ type: "input_audio_buffer.speech_started" });
  call.advance(3 * 60_000);
  assert.equal(await call.close(), "OpenAI events channel closed");
});
