# Teknik Core for servers: the API, Teknik (the web app, app/), and the files Teknik Core on the computer installers download.
# The same image also runs Teknik Cloud (cloud/server.js, optional `cloud` profile in docker-compose.yml).
# Multi-arch (amd64, arm64). Runs as the unprivileged "node" user.

# 1) Build the Chrome extension zip so /install/teknik-chrome.zip works out of the box.
FROM node:20-bookworm-slim AS extension
RUN apt-get update && apt-get install -y --no-install-recommends zip unzip && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY extension ./extension
COPY packages ./packages
COPY bin ./bin
RUN bash bin/build-extension.sh

# 2) Build Code in the browser (the Code view and project page, served at /code/).
FROM node:20-bookworm-slim AS codeweb
WORKDIR /src
COPY desktop/package.json ./desktop/
RUN cd desktop && npm install --no-audit --no-fund --ignore-scripts --omit=optional
COPY desktop/code ./desktop/code
COPY desktop/shell ./desktop/shell
COPY desktop/scripts/build-code.mjs ./desktop/scripts/
COPY app ./app
COPY packages ./packages
RUN node desktop/scripts/build-code.mjs --web

# 3) Runtime.
FROM node:20-bookworm-slim
ENV NODE_ENV=production \
    TEKNIK_HOST=0.0.0.0 \
    TEKNIK_PORT=3420 \
    TEKNIK_FILES_DIR=/data/files
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY LICENSE ./
COPY packages ./packages
COPY core ./core
COPY cloud ./cloud
COPY migrations ./migrations
COPY bin ./bin
COPY app ./app
COPY node ./node
COPY computer ./computer
COPY install ./install
COPY --from=extension /src/dist ./dist
COPY --from=codeweb /src/dist/code-web ./dist/code-web
RUN mkdir -p /data/files && chown -R node:node /data
USER node
EXPOSE 3420
VOLUME ["/data"]
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:3420/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "core/server.js"]
