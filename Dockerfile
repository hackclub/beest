FROM dhi.io/bun:1-dev AS build
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
RUN bun install --frozen-lockfile
COPY . .
RUN bun run --cwd backend build \
	&& bun run --cwd frontend build \
	&& rm -rf node_modules backend/node_modules frontend/node_modules \
	&& bun install --frozen-lockfile --production

# puppeteer needs chromium and its shared libraries, which the shell-less runtime image can't install
FROM dhi.io/bun:1-dev
RUN apt-get update \
	&& apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-color-emoji \
	&& rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=true \
	PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
	BODY_SIZE_LIMIT=10485760
COPY --from=build --chown=65532:65532 /app/package.json /app/start.ts ./
COPY --from=build --chown=65532:65532 /app/node_modules ./node_modules
COPY --from=build --chown=65532:65532 /app/backend/package.json ./backend/package.json
COPY --from=build --chown=65532:65532 /app/backend/node_modules ./backend/node_modules
COPY --from=build --chown=65532:65532 /app/backend/dist ./backend/dist
COPY --from=build --chown=65532:65532 /app/backend/example-certificate.html /app/backend/certificate-background-v2.png /app/backend/certificate-recognition-logos.png /app/backend/certificate-gear.svg /app/backend/certificate-flag.svg /app/backend/certificate-beest-logo.webp ./backend/
COPY --from=build --chown=65532:65532 /app/frontend/package.json ./frontend/package.json
COPY --from=build --chown=65532:65532 /app/frontend/node_modules ./frontend/node_modules
COPY --from=build --chown=65532:65532 /app/frontend/build ./frontend/build
USER 65532
EXPOSE 3000
CMD ["bun", "start.ts"]
