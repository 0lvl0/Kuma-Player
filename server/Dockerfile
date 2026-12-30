FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src/shared ./src/shared
COPY server ./server
RUN npm run build:server

FROM node:24-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -m 0700 -o node -g node /data
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/dist-server ./dist-server
COPY --from=build /app/package.json ./
USER node
EXPOSE 8080
CMD ["node", "dist-server/server/main.js"]
