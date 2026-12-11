# A host for wisps that the open internet reaches. Run it locked down, e.g.:
#   docker run -d --name mist --read-only --tmpfs /tmp --cap-drop ALL \
#     --security-opt no-new-privileges -v mist-data:/data \
#     -e MIST_PUBLIC_URL=https://wisps.example.org -p 127.0.0.1:5286:5286 tangible-mist
# and put a tunnel or reverse proxy in front of port 5285.
FROM node:26-slim
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod && rm -rf /root/.cache /root/.local/share/pnpm
COPY bin ./bin
COPY src ./src
ENV MIST_STATE=/data MIST_PROFILE=public MIST_BIND=0.0.0.0 MIST_PORT=5285 \
    MIST_API_PORT=5286 MIST_API_BIND=0.0.0.0 NODE_ENV=production
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 5285 5286
CMD ["node", "bin/mist.mjs", "serve"]
