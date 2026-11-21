import { VoiceHost } from "./calls.ts";
import { VoiceService, type Dependencies, type Rpc } from "./service.ts";

export function createVoiceV2(deps: Dependencies) {
  const service = new VoiceService(deps);
  const host = new VoiceHost(service);
  return Object.assign(host, {
    handles: service.handles.bind(service),
    owns: service.owns.bind(service),
    webhook: service.webhook.bind(service),
    dispatch: service.dispatch.bind(service),
    handle: service.handle.bind(service),
    close: service.close.bind(service),
    sweepRecordings: service.sweepRecordings.bind(service),
  });
}

export type VoiceV2 = ReturnType<typeof createVoiceV2>;

export function voiceV2Rpc(body: Rpc): Rpc {
  if (body.command.op === "say") {
    const wire = body.command.pcm as unknown as { voiceBytes: string };
    body.command.pcm = Buffer.from(wire.voiceBytes, "base64");
  }
  if (body.command.op === "play" && "bytes" in body.command.source) {
    const wire = body.command.source.bytes as unknown as { voiceBytes: string };
    body.command.source.bytes = Buffer.from(wire.voiceBytes, "base64");
  }
  return body;
}
