# Isolated, minimal Cloudflare Container image for Discord Voice v2 (UDP/SRTP/DAVE + WebRTC/Opus).
# Everything else in camel-bots runs on pure Cloudflare Workers + Durable Objects.
#
# Build from repository root:
#   docker build -f voice-worker/Dockerfile -t camel-bots-voice .
# Or via Wrangler from voice-worker/ (image_build_context: "..").

ARG BASE_REGISTRY=mirror.gcr.io/library
FROM ${BASE_REGISTRY}/node:22-bookworm-slim

WORKDIR /app

# Install ONLY the minimal voice-v2 runtime dependencies:
# @discordjs/voice, @snazzah/davey, werift, opusscript, minimp3-wasm, ws.
# Deliberately excludes fontconfig, librsvg, sharp, gcc/agent-launcher, web/ Vite, esbuild, typescript.
COPY voice-worker/package.json voice-worker/package-lock.json* ./
RUN if [ -f package-lock.json ]; then \
      npm ci --omit=dev --no-audit --no-fund; \
    else \
      npm install --omit=dev --no-audit --no-fund; \
    fi && npm cache clean --force

# Copy ONLY the isolated voice-v2 media/UDP/SRTP/DAVE/WebRTC worker modules and HTTP entrypoint.
COPY src/app/voice-v2/call-worker.ts \
     src/app/voice-v2/deferred.ts \
     src/app/voice-v2/elevenlabs-peer.ts \
     src/app/voice-v2/openai-peer.ts \
     src/app/voice-v2/peer.ts \
     ./src/app/voice-v2/
COPY src/app/voice-v2/media ./src/app/voice-v2/media
COPY voice-worker/server.ts ./voice-worker/server.ts

RUN chown -R node:node /app
USER node

ENV NODE_ENV=production \
    HOME=/home/node \
    HOST=0.0.0.0 \
    PORT=8080

EXPOSE 8080
STOPSIGNAL SIGTERM

CMD ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "voice-worker/server.ts"]
