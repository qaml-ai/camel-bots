import { readFileSync } from "node:fs";
import { MediaStreamTrack, RTCPeerConnection, useOPUS, type RTCDataChannel, type RtpPacket } from "werift";
import { fakeCamelRun } from "../camelrun.ts";

export async function fakeCamelRunCalls(t: { after(fn: () => Promise<void> | void): void }) {
  const base = await fakeCamelRun({ listen: false });
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const events: any[] = [];
  const rtp: RtpPacket[] = [];
  const connection = new RTCPeerConnection({ codecs: { audio: [useOPUS()] }, bundlePolicy: "max-bundle", iceServers: [], iceAdditionalHostAddresses: ["127.0.0.1"] });
  const outgoing = new MediaStreamTrack({ kind: "audio" });
  let channel: RTCDataChannel | undefined;
  connection.onTrack.subscribe(track => track.onReceiveRtp.subscribe(packet => { if (rtp.length < 100) rtp.push(packet); }));
  connection.onDataChannel.subscribe(data => {
    channel = data;
    data.onMessage.subscribe(message => events.push(JSON.parse(String(message))));
  });
  t.after(() => connection.close());
  const request: typeof fetch = async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (path === "/v2/voice/calls" && method === "POST" && body?.provider === "openai") {
      calls.push({ method, path, body });
      await connection.setRemoteDescription({ type: "offer", sdp: body.sdp });
      connection.addTrack(outgoing);
      await connection.setLocalDescription(await connection.createAnswer());
      return Response.json({ id: "vc_fixture", state: "live", connect: { sdpAnswer: connection.localDescription!.sdp }, maxMinutes: 5 }, { status: 201 });
    }
    if (path === "/v2/voice/calls/vc_fixture/end" || path === "/v2/voice/calls/vc_fixture") {
      calls.push({ method, path, body });
      return Response.json({ id: "vc_fixture" });
    }
    if ((path === "/v2/speech" || path === "/v1/speech") && method === "POST") {
      calls.push({ method, path, body });
      return new Response(readFileSync(new URL("./fixtures/audio/tone.wav", import.meta.url)), { headers: { "content-type": "audio/wav" } });
    }
    return base.fetch(input, init);
  };
  return {
    calls, events, rtp, outgoing, config: { url: base.url, apiKey: base.apiKey, fetch: request },
    send(event: object) { channel!.send(JSON.stringify(event)); },
    ready: () => channel?.readyState === "open",
  };
}
