# syntax=docker/dockerfile:1
ARG PLAYWRIGHT_IMAGE=mcr.microsoft.com/playwright:v1.62.1-noble@sha256:dcc5531e97840b9b5e794f2814476b21571c5124a3fca2267d73041f56e7580e
FROM ${PLAYWRIGHT_IMAGE}

ENV NODE_ENV=production \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    OPENBOT_HOME=/var/lib/openbot \
    HOME=/var/lib/openbot \
    XDG_CACHE_HOME=/var/lib/openbot/cache \
    XDG_CONFIG_HOME=/var/lib/openbot/xdg-config

WORKDIR /app
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN npm ci --omit=dev --ignore-scripts --engine-strict --no-audit --no-fund \
    && npm cache clean --force
COPY src ./src
COPY node ./node
COPY desktop-runtime ./desktop-runtime
COPY renderer/openbot-personality.js renderer/openbot-agent-avatars.js renderer/openbot-characters.js renderer/openbot-produce-characters.js renderer/openbot-cat-characters.js renderer/openbot-ai-characters.js ./renderer/
COPY LICENSE THIRD_PARTY_LICENSES.txt ./
COPY deploy/node/entrypoint.sh /usr/local/bin/openbot-node
RUN groupadd --gid 10001 openbot \
    && useradd --uid 10001 --gid 10001 --home-dir /var/lib/openbot --no-create-home --shell /usr/sbin/nologin openbot \
    && install -d -m 0700 -o 10001 -g 10001 /var/lib/openbot \
    && chmod 0755 /usr/local/bin/openbot-node

USER 10001:10001
EXPOSE 4718
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "const http=require('node:http');const r=http.get('http://127.0.0.1:4718/api/v1/ping',s=>{s.resume();process.exitCode=s.statusCode===200?0:1});r.setTimeout(4000,()=>{r.destroy();process.exitCode=1});r.on('error',()=>{process.exitCode=1})"]
ENTRYPOINT ["/usr/local/bin/openbot-node"]
CMD ["--no-channels"]
