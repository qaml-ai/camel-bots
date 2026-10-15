# The voice spike as a one-off image (ecs-check.sh), on the app image's base: Debian bookworm, glibc, Node 22. Nothing
# native is built: @snazzah/davey ships a prebuilt linux-arm64-gnu (and x64) addon; opusscript is WebAssembly.
FROM public.ecr.aws/docker/library/node:22-bookworm-slim
WORKDIR /spike
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY *.ts ./
COPY fixtures ./fixtures
ENTRYPOINT ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning"]
CMD ["check.ts"]
