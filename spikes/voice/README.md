# Voice listening spike (DAVE)

Proves (or not) that a camel bot can sit in a Discord voice channel, receive each speaker's audio through DAVE
end-to-end encryption, cut it into utterances, and get a transcript of each from camelRun, before any product code.
Spike only: its own `package.json`, not in the app image, not typechecked or tested by the repo's CI.

| File | What |
| --- | --- |
| `gateway.ts` | The least of a gateway session a voice connection needs, and the `adapterCreator` @discordjs/voice takes. That adapter is the one piece product code writes on our own gateway (src/discord/gateway.ts). |
| `listen.ts` | The listener: joins (self-muted, not deafened), one capture per speaker, utterances cut by `segment.ts`, Ogg Opus (packets as they are) or WAV, camelRun `transcriptions.create({ file })`, one JSON line each. |
| `segment.ts` | Where an utterance ends: 800 ms without a packet (a person's client) or 800 ms of quiet packets (a sender that never stops: a bot playing a file), cut at 30 s; quiet trimmed so it isn't billed. |
| `speak.ts` | A second bot that joins and plays `fixtures/three-phrases.ogg` (three known sentences, 2.5 s apart; macOS `say`). |
| `check.ts` | Both together: listener joins, speaker plays the fixture twice, every heard utterance is matched with its sentence. PASS/FAIL summary. |
| `offline.ts` | No Discord: DAVE module loads, the fixture's packets remux to a valid Ogg Opus and decode to WAV, segment into its three phrases, CPU per second of speech. |
| `Dockerfile`, `ecs-check.sh` | `check.ts` as a one-off Fargate task in camel-bots' own subnets, security group and NAT. |

## Findings so far

**Versions.** `@discordjs/voice` 0.19.2 (2026-03-17, latest stable; 1.0.0 is only in dev builds) with
`@snazzah/davey` 0.1.12 (2026-06-22; DAVE protocol version 1), `prism-media` 1.3.5, `opusscript` 0.1.1. Node 22.
0.19.x is the line that added DAVE; it negotiates `max_dave_protocol_version` 1 and decrypts DAVE frames per sender in
the receiver (`VoiceReceiver.parsePacket` → `DAVESession.decrypt`). Transport encryption is `aead_aes256_gcm_rtpsize`
with Node's own crypto: no sodium library needed.

**Native modules.** One: `@snazzah/davey`, a Rust (napi-rs) addon with prebuilt binaries for linux-arm64-gnu (our
Fargate tasks are ARM64 on Debian bookworm), linux-x64-gnu, the musl variants and darwin. No build step, no compiler in
the image: `npm ci` picks the platform package. Checked: the spike image (`node:22-bookworm-slim`, the app's base)
loads it on linux/arm64 and linux/amd64 (`offline.ts`: `davey 0.1.12, protocol 1`). `opusscript` is WebAssembly. Not
needed at all: `@discordjs/opus` (native), ffmpeg, sodium. The voice packages add ~6 MB to node_modules (davey's
two arm64 binaries 3.1 MB).

**No Opus decoding needed.** camelRun takes Ogg Opus, so an utterance's packets go into Ogg pages as they arrived
(`audio.ts`, ~80 lines, checked: ffprobe/ffmpeg read the remux as 15.82 s of valid Opus, same as the source). Decoding
to WAV works too but is 50x the CPU and 20x the bytes, so product code should send Ogg.

**CPU per second of speech** (offline, Apple M-series and linux/arm64 in Docker on it; Graviton will be slower, same
order): Ogg remux 0.16 ms, two AES-GCM decrypts per packet (transport + DAVE) 0.35 ms, WAV decode 7.9 ms (not
needed). So the crypto and packaging are ~0.05% of a core per person talking; what is left is @discordjs/voice's own
per-packet JS and the WebSocket/UDP plumbing, which `check.ts` measures (a `usage` line every 10 s: CPU % of one core,
RSS, heap). Expect well under 1% of a core and a few MB per listened call; numbers go here after the first run.

**Transcription latency per utterance** = the silence wait (800 ms after the last packet, configurable) + Ogg remux
(<1 ms) + camelRun's `transcriptions.create` (gpt-transcribe; not measured yet: no key here). `check.ts` prints
`silenceWaitMs`, `transcribeMs` and `totalMs` (last packet → text) per utterance and the medians.

**Cost.** $0.0045 per minute of speech at camelRun's price; silence costs nothing because Discord sends no packets
during silence and only speech packets are kept. Bandwidth through the NAT: ~40-64 kbit/s per person talking, about
$0.001 per speaker-hour of NAT processing.

**ECS network: no blocker found in the config.** Read from `infra/terraform`:
- The task security group allows all egress, any protocol (`ecs.tf`, `task_all_ipv4`); security groups are stateful,
  so the voice server's UDP replies to our flow come back in. No inbound rule is needed.
- No custom network ACLs (none in `network.tf`): the VPC default allows all.
- Tasks are in private subnets behind one NAT gateway. NAT gateways carry UDP. Discord voice works behind NAT: the
  client sends an IP-discovery packet from its socket, the server answers with the NAT's public address and port, and
  the server then sends audio to that same mapping, from the address the client sends to (so the NAT gateway's
  endpoint-dependent mapping is fine). @discordjs/voice sends a UDP keepalive every 5 s, well inside the NAT's 350 s
  idle timeout.
- IPv4 only (the VPC has no IPv6); Discord voice servers are IPv4.
- The image's `agent-launcher` seccomp filter (no `socket()`) applies to v8-exec and parse children only, not to the
  node process that would hold the call.
This is configuration reading; `ecs-check.sh` is the proof.

**Not known yet (needs the bot tokens):**
1. Whether Discord forwards a bot's audio to another bot under DAVE. Nothing in Discord's docs or @discordjs/voice
   forbids it (bots are full DAVE group members; the receiver decrypts per sender user id), and I found no report
   either way. `check.ts` tells it apart: no `speakingStarts` at all from the speaker means no audio reached the
   listener; then run `CHECK_HUMAN=1` once with a person reading the three sentences. If that passes, the automatic
   check is the only thing lost (product unaffected: real speakers are people).
2. DAVE receive stability. In 0.19.2 a packet that fails DAVE decryption past `decryptionFailureTolerance` (24)
   destroys the receive stream (`stream error … Failed to parse packet`); the listener counts these and resubscribes
   on that person's next packet. Expect a few around people joining/leaving (MLS epoch transitions). The check
   fails on any, so we see them.
3. Discord itself says receiving audio is undocumented/unsupported for bots. It has worked for years and is what every
   recording bot uses, but it can break without notice.

Also worth noting: CVE-2026-104480 (2026-10-02) is in Discord's C++ libdave < 1.2.0 (an MLS Welcome with an unknown
roster member was accepted). davey is a separate Rust implementation; whether it has the same gap is unchecked, and a
listening bot's exposure is someone else being let into the call's encryption group (Discord-side attacker). Check
davey's Welcome handling, or a newer davey, before launch.

## Running it

Two **fresh test apps** in the Discord Developer Portal (not the shared production camel app, not a BYO app camel
already runs: a second gateway session on a token camel holds would see camel's traffic), e.g. "voice-spike-listener"
and "voice-spike-speaker". Add both to the team's **Camel Bots Test** server with the Connect, Speak and View Channel
permissions (the install link's `permissions=3146752`), and pick a voice channel there that both can join. GUILD is
the server id, CHANNEL the voice channel's id (Developer Mode: right-click, Copy ID).

```sh
cd spikes/voice && npm ci

# 1. Offline (no tokens): DAVE module, Ogg/WAV, CPU. With a camelRun key it also transcribes the fixture.
npm run offline

# 2. The automatic check, locally: listener + speaker, the fixture twice. Key optional (without it: lengths only).
! cd ~/camel-bots-wt/voice-spike/spikes/voice && VOICE_BOT_TOKEN=… SPEAKER_TOKEN=… GUILD=… CHANNEL=… CAMELAI_API_KEY=… npm run check

# 2b. If the speaker isn't heard (bot audio not forwarded): a person reads the three printed sentences.
! cd ~/camel-bots-wt/voice-spike/spikes/voice && CHECK_HUMAN=1 VOICE_BOT_TOKEN=… GUILD=… CHANNEL=… CAMELAI_API_KEY=… npm run check

# Listen only, until Ctrl-C (or VOICE_SECONDS); VOICE_SAVE_DIR keeps each utterance's .ogg to listen to.
! cd ~/camel-bots-wt/voice-spike/spikes/voice && VOICE_BOT_TOKEN=… GUILD=… CHANNEL=… VOICE_SAVE_DIR=/tmp/utt npm run listen
```

Success looks like: `voice connection signalling -> connecting -> ready`, `DAVE protocol version: 1` (0 or "none"
means the call wasn't E2EE: Discord would since have refused a client without DAVE with close 4017), six
`{"type":"utterance", "user": "<speaker id>", "seconds": ~3-5, "text": "The quick brown fox …", "totalMs": …}`
lines, and last

```json
{"type":"summary","result":"PASS","failures":[],"heard":6,"expected":6,"transcribed":6,"recall":[1,1,1,1,1,1],
 "medianTranscribeMs":…,"medianSpeechEndToTextMs":…,"stats":{"streamErrors":0,"decryptFailures":0,…}}
```

Exit code 0 on PASS, 1 on FAIL (the `failures` say which: nothing heard, fewer utterances, broken streams, transcripts
off). `VOICE_DEBUG=1` prints all of @discordjs/voice's debug lines (DAVE transitions are printed anyway).

### From AWS (proves UDP voice from our network)

Once the local check passes, the same check as a one-off Fargate task in the nodes' private subnets, with their
security group and NAT gateway and camel-bots' own `CAMELRUN_API_KEY` secret (by ARN: it stays in AWS). It touches no
service; see the top of `ecs-check.sh` for what it creates (an ECR repository, a task definition family and a log
group, all named `camel-bots-voice-spike`).

```sh
! cd ~/camel-bots-wt/voice-spike && VOICE_BOT_TOKEN=… SPEAKER_TOKEN=… GUILD=… CHANNEL=… spikes/voice/ecs-check.sh
! cd ~/camel-bots-wt/voice-spike && spikes/voice/ecs-check.sh cleanup
```

It prints the task's exit code and its log; success is the same PASS summary. Fails only in AWS but passes locally:
the `voice connection` lines show where (stuck before `ready` = UDP or the voice WebSocket; `ready` but nothing heard
= inbound UDP).

## Results

**Run 1 (local, macOS arm64): no audio, a test bug.** Both bots joined with joinVoiceChannel's default `group` in one
process, so the speaker was handed the listener's connection (the registry is per group and guild) and played into
it. Fixed: a group per bot. Its debug log also printed the voice token and secret key: debug lines are redacted now.

**Run 2 (local): receive works, segmentation didn't.** DAVE v1 both ways (MLS welcome and commit processed), and a
bot's audio reaches another bot: 1,590 packets, 54 speaking starts, 0 stream errors, 0 decrypt failures. Transcripts
word-perfect. Transcription 0.99 s for a 1.6 s clip, 2.57 s for 30 s; speech end → text 1.79 s; $0.0024 for ~32 s.
CPU 3.4-5.4% of a core, RSS ~120 MB (the whole process: two gateways, two voice connections). FAIL: 2 utterances,
not 6: one of 30 s (cut at max) with all six phrases, then the 1.6 s rest.

Why: the segmenter ended an utterance only on 800 ms *without packets*. The fixture's 2.7 s pauses (ffmpeg
silencedetect: 2.46-5.18 s and 8.96-11.67 s) are encoded silence, 43-50-byte Opus packets every 20 ms, and the
speaker's AudioPlayer sends every packet of the file, so packets never stopped; nor between rounds (the second play
started ~100 ms after the first ended). The 54 speaking starts are @discordjs/voice's SpeakingMap, which calls a
speaker stopped after 100 ms without a packet: delivery jitter made 54 such gaps, none near 800 ms. A person's Discord
client does stop sending when they go quiet, so the old rule was right for people and wrong for any sender that keeps
transmitting (bots playing audio, a client whose sensitivity lets room noise through).

Fix (`segment.ts`): an utterance also ends after 800 ms of *quiet packets*: each packet is decoded (opusscript, 16 kHz
mono) for its level, under -45 dBFS is quiet. Packet size can't stand in for level (encoded silence 43-50 bytes, speech
60-150, encoder-dependent). Quiet beyond 200 ms each side is trimmed, so it isn't sent or billed (the fixture: 11.1 s
billed of 15.8 s). Cost: ~1.8 ms of CPU per second of audio, about 0.2% of a core per person talking. check.ts also
pauses 2.5 s between rounds. Offline, the fixture now segments into exactly its three phrases (`npm run offline`:
`"segments":{"result":"PASS"}`).

**Run 3 (local): PASS.** 6 of 6 utterances from the speaker, 2.6-4.3 s each, ended quiet, quiet, gap in each round;
transcripts word-perfect (the grader's 0.86 on phrase 2 was "Camel bots" heard as "CamelBots": it now ignores case and
spacing). Median transcription 1.06 s; median speech end → text 2.1 s (800 ms of quiet + transcription); $0.00195 for
both rounds; 0 stream errors, 0 decrypt failures; CPU 4.6-6.6% of a core, RSS ~120-142 MB for the whole process (two
gateways, two voice connections, the level decoding). So listening works with @discordjs/voice 0.19.2 + @snazzah/davey
0.1.12 under DAVE v1, bot audio included. Not run: `ecs-check.sh` from AWS, now moot for camel-bots' own network since
the voice connection is moving to camelRun (camel-bots will only send OP 4 and forward the session and server
details); camelRun's network needs the same UDP check.

**Spike done.** The draft PR stays open as the record; the build plan below predates the camelRun split (the call,
DAVE, segmentation, transcription and metering go to camelRun; camel-bots keeps OP 4, the events, the notice, the
one-bot rule and auto-leave decisions).

## v1 build plan (after a PASS)

**Where the call lives.** On the gateway node (`camel-bots-gateway`), which already holds every shard of the shared
app and every BYO app's connection (app-gateways.ts). The join (OP 4) must go out on the session that owns the guild:
the shared app's shard `shardOf(guild)`, or the BYO app's own connection; VOICE_SERVER_UPDATE and the bot's own
VOICE_STATE_UPDATE come back there. So: `Shard` gets a public `send` (its `#send` today), both dispatch paths hand
those two events to a new `src/discord/voice-calls.ts`, which makes the `adapterCreator` (as `gateway.ts` here) and
owns the @discordjs/voice connections. Bots run on any node: `ctx.voice.join/leave` forwards to the gateway node over
the existing `/internal/*` node-to-node path; utterances go back as events through `event_inbox` like other gateway
events.

**Event shape.** #244 took `voice` (and `VoiceEvent`, `voice: true`) for joins, leaves and moves, so the new one is
`speech`: `{ kind: "speech", guild, channel /* the voice channel */, user, text, seconds, language }`, handler
`speech`, manifest `speech: true` (no new gateway intent: Voice States is already asked for). `ctx.reply` on it posts
in the voice channel's own text chat (`POST /channels/{voiceChannelId}/messages` works for text-in-voice), where the
owner's TTS bot reads it. `ctx.voice.join(channelId)` / `ctx.voice.leave(guild?)`; `/join` and `/leave` are the bot's
own commands calling these (the builder writes them), so no built-in commands. Install links add Connect
(`1 << 20`). The web test channel gets no voice: the builder tests with a typed speech event.

**Utterances.** Per speaker, `segment.ts`'s rule: `silenceMs` (800) without a packet or of quiet packets (decoded
level under -45 dBFS), cut at 30 s (each piece its own event), quiet trimmed to 200 ms each side, under 300 ms of
speech dropped; other bots' audio ignored (VOICE_STATE_UPDATE's `member.user.bot`). Ogg Opus to camelRun as
received (decoding is only for the level). Transcriptions per call run one at a time per speaker and few at a time per node.

**Budget.** Extend `AudioInput`/`ai.transcribe` to take bytes (`file`) as well as a URL; each utterance goes through
the same wallet as `ctx.transcribe` (estimate from its length first, then record `costUsd`). Budget at 0: post "out of
today's AI budget, leaving" and leave.

**Notice.** On every join, camel itself (not bot code, so it can't be turned off) posts in the voice channel's chat:
"<bot> is listening and transcribing speech in this channel." Maybe also when someone joins later; decide in review.

**Auto-leave.** When no human is left in the channel (the gateway's `VoiceStates` already tracks who is where; count
non-bots), when the budget runs out, when the bot is unpublished, removed from the server or its app goes offline, when
the channel is deleted, or when someone disconnects/moves the bot (its own VOICE_STATE_UPDATE). Plus a cap on call
length (e.g. 4 h) and on calls per node.

**Shared app, one bot per server.** The shared camel app has one user, so one voice connection per server: a second
camel bot's join in that server is refused with "<other bot> is in voice here; it has to leave first". BYO apps are
their own users and are unaffected.

**Deploys.** Calls drop briefly and rejoin. Keep active calls in Postgres (`voice_calls`: app, guild, channel, bot,
since). The gateway's start-before-stop deploy means two nodes hold the sessions for a moment, so the new node rejoins
only after the old one drained (its `handoff`), never both: a second OP 4 for the same user would just move the voice
session. On rejoin, post nothing new (or a short "back"), as decided.

**Before launch.** davey's Welcome-roster check (above); bump @discordjs/voice to 1.0 when it ships stable; watch
`streamErrors` and `decryptFailures` in logs; a privacy line in the bot docs (audio is never stored, only the text goes
to the bot).
