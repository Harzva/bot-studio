# syntax=docker/dockerfile:1
# Keep the browser engine aligned with the Node browser image. No browser
# download, remote debugging port, host display, or privileged entrypoint.
ARG PLAYWRIGHT_IMAGE=mcr.microsoft.com/playwright:v1.62.1-noble@sha256:dcc5531e97840b9b5e794f2814476b21571c5124a3fca2267d73041f56e7580e
FROM ${PLAYWRIGHT_IMAGE}

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       xvfb xauth x11-utils xdotool xclip scrot dbus-x11 \
       xfwm4 xfdesktop4 xfce4-panel xfce4-appfinder thunar mousepad \
       fonts-dejavu-core fonts-noto-cjk \
    && dpkg-query -W -f='${Package}\t${Version}\t${Architecture}\n' > /usr/share/openbot-desktop-packages.tsv \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 desktop \
    && useradd --uid 10001 --gid 10001 --home-dir /home/desktop --no-create-home --shell /usr/sbin/nologin desktop \
    && install -d -m 0700 -o 10001 -g 10001 /home/desktop /run/openbot-desktop

WORKDIR /app
COPY desktop-runtime /app/desktop-runtime
COPY deploy/desktop/THIRD_PARTY.md /usr/share/doc/openbot-desktop/THIRD_PARTY.md
COPY LICENSE /usr/share/doc/openbot-desktop/LICENSE
ENV NODE_ENV=production \
    HOME=/home/desktop \
    OPENBOT_DESKTOP_SOCKET=/run/openbot-desktop/control.sock
USER 10001:10001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const h=require('node:http');const r=h.get({socketPath:'/run/openbot-desktop/control.sock',path:'/health'},s=>{let b='';s.on('data',c=>b+=c);s.on('end',()=>{try{process.exitCode=JSON.parse(b).available===true?0:1}catch{process.exitCode=1}})});r.setTimeout(4000,()=>{r.destroy();process.exitCode=1});r.on('error',()=>{process.exitCode=1})"]
ENTRYPOINT ["node", "/app/desktop-runtime/server.js"]
