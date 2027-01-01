import { createNasServer } from "./app.js";
import { scanVoiceComicLibrary } from "./voiceComics/catalog.js";
import { createVoiceComicMetadataProvider } from "./voiceComics/metadata.js";
import { assertSeparateVoiceComicData, persistentVoiceComicToken, readVoiceComicToken, standardApiToken } from "./voiceComics/config.js";

const libraryRoot = requiredEnv("NAS_LIBRARY_ROOT");
const dataDir = process.env.NAS_DATA_DIR ?? "/data";
const port = Number(process.env.PORT ?? "8080");
const bindHost = process.env.NAS_BIND_HOST ?? "127.0.0.1";
const publicBaseUrl = process.env.PUBLIC_BASE_URL;
const ffmpegPath = process.env.FFMPEG_PATH ?? "ffmpeg";
const libraryKind = process.env.NAS_LIBRARY_KIND;
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid port");

const comicOptions = (() => {
  if (!libraryKind) return { apiToken: standardApiToken(dataDir, bindHost, process.env) };
  if (libraryKind !== "voice-comic" && libraryKind !== "voice-comic-test") throw new Error("Unsupported NAS_LIBRARY_KIND");
  assertSeparateVoiceComicData(libraryRoot, dataDir);
  const apiToken = process.env.NAS_API_TOKEN_FILE || libraryKind === "voice-comic-test"
    ? readVoiceComicToken(process.env.NAS_API_TOKEN_FILE)
    : persistentVoiceComicToken(dataDir);
  const onlineMetadata = process.env.VOICE_COMIC_ONLINE_METADATA === "1"
    || (libraryKind === "voice-comic-test" && process.env.VOICE_COMIC_ONLINE_METADATA === undefined);
  const metadata = createVoiceComicMetadataProvider({ dataDir, proxyUrl: process.env.DLSITE_PROXY_URL });
  return {
    apiToken,
    libraryKind,
    resourceBaseUrl: "",
    getVoiceComicCoverPath: metadata.coverPath,
    scanMediaLibrary: (root: string) => scanVoiceComicLibrary(root, { enrich: onlineMetadata ? metadata.enrich : undefined, ffprobePath: process.env.FFPROBE_PATH ?? "ffprobe" }),
  } as const;
})();

const server = createNasServer({
  libraryRoot, dataDir, publicBaseUrl, ffmpegPath, trustedProxyIp: process.env.NAS_TRUSTED_PROXY_IP, ...comicOptions,
});

server.listen(port, bindHost, () => {
  console.log(`NAS media server listening on ${bindHost}:${port}`);
});

process.on("SIGTERM", () => server.close());
process.on("SIGINT", () => server.close());

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}
