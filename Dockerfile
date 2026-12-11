# An edge: the part of one wisp that the open internet reaches (docs/edge.md). Run it
# locked down, on a network that only its proxy shares, e.g.:
#   docker run -d --name mist-edge --read-only --tmpfs /tmp --cap-drop ALL \
#     --security-opt no-new-privileges -v mist-edge-data:/data \
#     -e MIST_EDGE_WISP=family -e MIST_PUBLIC_URL=https://family.example.org \
#     -e MIST_CORE_KEY=<the core's key> tangible-mist
# The proxy sends browsers to port 5285; only the wisp's core may reach 5287.
# The same image runs a whole host with: node bin/mist.mjs serve (MIST_PROFILE=public).
# The official image, by digest (Dependabot proposes updates).
FROM node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818
WORKDIR /app
# Node 25+ ships no corepack; npm only bootstraps a pinned pnpm, which does the install.
COPY package.json pnpm-lock.yaml ./
RUN npm install -g pnpm@12.23.0 --no-fund --no-audit \
 && pnpm install --frozen-lockfile --prod \
 && npm uninstall -g pnpm && rm -rf /root/.cache /root/.npm /root/.local/share/pnpm
COPY bin ./bin
COPY src ./src
ENV MIST_STATE=/data MIST_BIND=0.0.0.0 MIST_PORT=5285 MIST_LINK_BIND=0.0.0.0 MIST_LINK_PORT=5287 \
    MIST_PROFILE=public NODE_ENV=production
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 5285 5287
CMD ["node", "bin/mist.mjs", "edge"]
