FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY voiceComicWebServer.mjs ./voiceComicWebServer.mjs
COPY dist-voice-comic-web/ ./dist-voice-comic-web/
RUN chmod -R a+rX /app/voiceComicWebServer.mjs /app/dist-voice-comic-web
USER node
CMD ["node", "voiceComicWebServer.mjs"]
