import { once } from "node:events";
import { WebSocketServer, type WebSocket } from "ws";

export async function fakeElevenLabs(t: { after(fn: () => Promise<void>): void }) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const connections: Array<{ socket: WebSocket; url: string | undefined; frames: any[] }> = [];
  server.on("connection", (socket, request) => {
    const frames: any[] = [];
    connections.push({ socket, url: request.url, frames });
    socket.on("message", raw => {
      const frame = JSON.parse(String(raw));
      frames.push(frame);
      if (frames.length === 1 && frame.type === "conversation_initiation_client_data") {
        socket.send(JSON.stringify({ type: "conversation_initiation_metadata", conversation_initiation_metadata_event: {
          user_input_audio_format: "pcm_16000", agent_output_audio_format: "pcm_24000",
        } }));
      }
    });
  });
  await once(server, "listening");
  t.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return {
    url: `ws://127.0.0.1:${(server.address() as { port: number }).port}/conversation`,
    connections,
    send(frame: object) { connections.at(-1)!.socket.send(JSON.stringify(frame)); },
    end() { connections.at(-1)!.socket.close(1000, "Max call duration exceeded"); },
  };
}
