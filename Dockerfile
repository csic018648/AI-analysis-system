# TruthLens: web app + social-media link downloader (yt-dlp) in one container.
FROM node:22-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates \
 && pip3 install --no-cache-dir --break-system-packages -U "yt-dlp[default]" \
 && apt-get clean && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY index.html manifest.webmanifest sw.js server.js package.json ./
COPY css ./css
COPY js ./js
COPY icons ./icons
ENV PORT=8080 YTDLP_JS_RUNTIME=node
EXPOSE 8080
# Update yt-dlp on every start: social sites change often and old versions break.
CMD ["sh", "-c", "pip3 install --no-cache-dir --break-system-packages -U -q 'yt-dlp[default]' >/dev/null 2>&1; exec node server.js"]
