# Voice on an own app: the end-to-end check

`tests/app-voice.test.ts` runs listening and talking on the shared app against a fake gateway and a fake camelRun. An
own (bring-your-own) app's bot goes another way that only typechecks there: its join is sent on the app's own gateway
connection (`AppGateways.link`), Discord's answers come through that connection's dispatches, and a fresh IDENTIFY of
that connection rejoins. This is the check to run by hand before turning voice on for own apps, on a staging node
(or a local one behind a tunnel) with real Discord and the real camelRun.

## What you need

- camelRun with `AGENT_VOICE=true`, `AGENT_VOICE_REALTIME` naming a provider, a tenant key with that provider's key and an OpenAI key to transcribe with, and a webhook
  endpoint for `voice.*` pointing at the node's `/webhooks/camelrun` (its secret in `CAMELRUN_WEBHOOK_SECRET`).
- The node with `VOICE=on`, `PUBLIC_URL` and own apps (`TOKEN_ENCRYPTION_KEY`, the local vault).
- The voice spike's two test apps (spikes/voice/README.md, "Running it"): **voice-spike-listener** becomes the own app
  under test, **voice-spike-speaker** plays known sentences into the call. Both are already in the **Camel Bots Test**
  server with Connect, Speak and View Channel. Never use the shared camel app or an own app camel already runs for
  someone: a second gateway session on that token would take its traffic.
- A voice channel in Camel Bots Test that both can join, and a person in it with a microphone (bots' audio may not be
  forwarded to other bots under DAVE: the spike checks that).

## Steps

1. In the web app, connect voice-spike-listener as an own app (paste its token through the token card, never a chat),
   and make a bot under it from the voice guide's example (`listen: true`, `wakeWords`, an agent whose instructions
   are its persona, `/join`, `/leave`, and a `speech` handler that writes what it heard). Publish it, add it to the
   test server and a text channel.
   - Expect the add screen to ask for Connect and Speak, and the publish card to say it listens and talks.
2. `/join channel:<voice channel>` from the text channel.
   - Expect: the app's own user in the channel, unmuted; camel's notice (listening, transcribing, may speak) in the
     voice channel's chat, posted by the app; logs `voice_joined` with `app` = the own app's id; one `voice_calls`
     row with that `app`.
3. Speak "<bot name>, what time is it" into the call (the person, or `speak.ts` for the sentences).
   - Expect the realtime brain's answer heard in the call (in the persona), a `speech` event in the bot's Activity
     (the speaker's name; its handler's line written in the voice channel's chat), `voice_spoke` in the logs, and its
     cost on the bot's day.
4. With someone else in the call, talk to it without its name: nothing said back. Run the speaker app's fixture: its speech is ignored once it is in
   the channel (`ignoreUserIds` PATCHed; no `speech` events with its id).
5. Drag the bot to another voice channel: `voice_state_forwarded` (moved) in the logs, and it hears there.
6. Restart the node without a drain (kill the task): the app's connection identifies afresh, `voice_rejoin` is logged
   and the call goes on (a PATCH with the new session and server).
7. `/leave`: the bot leaves, `voice_left`, the row is gone, camelRun's session ended.
8. `/join` again, then everyone leaves the channel: within about a minute camelRun ends it (`voice_ended`, reason
   `empty`), the bot leaves, and its logs say "nobody else was in the channel".
9. `/join` again, then disconnect the bot from Discord's context menu: `voice_left` with reason `kicked` and a log line.
10. With the shared app's bot already in voice in the same server, the own app's bot can still join (another Discord
    user): two rows, one per app.

Record what you saw (and the CPU of the node during the call) in the PR that turns `VOICE=on` for own apps.
