import type { LibraryRootSummary } from "../../shared/types.js";
import { allowsKikoeruTransport } from "../../shared/kikoeruProvider.js";
import { fetchKikoeruTracks } from "./kikoeruClient.js";

/** Serve LAN raster images to the packaged renderer without relying on mixed HTTP content. */
export function createKikoeruImages(
  getRoot: (id: number) => LibraryRootSummary | null,
  fetchImpl: typeof fetch,
) {
  const recent = new Map<string, Set<string>>();
  const pending = new Map<string, Promise<Set<string>>>();

  function remember(base: string, work: string, images: string[]): Set<string> {
    const key = JSON.stringify([base, work]);
    const urls = new Set(images);
    recent.delete(key);
    recent.set(key, urls);
    if (recent.size > 32) recent.delete(recent.keys().next().value!);
    return urls;
  }

  async function trackImages(base: string, work: string): Promise<Set<string>> {
    const key = JSON.stringify([base, work]);
    const cached = recent.get(key) ?? pending.get(key);
    if (cached) return cached;
    const reload = fetchKikoeruTracks(base, work, "image", { fetchImpl })
      .then(({ mediaFiles }) => remember(base, work, mediaFiles.filter(file => file.type === "image").map(file => file.url)))
      .finally(() => pending.delete(key));
    pending.set(key, reload);
    return reload;
  }

  return {
    remember,
    async respond(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const route = /^\/(\d+)\/([\w-]{1,128})$/.exec(url.pathname);
      const source = url.searchParams.get("url");
      if (request.method !== "GET" || url.host !== "library" || !route || !source) return new Response(null, { status: 400 });
      const root = getRoot(Number(route[1]));
      const work = route[2];
      if (!root || root.type !== "kikoeru" || root.status === "removed" || !root.path.startsWith("http://")) {
        return new Response(null, { status: 404 });
      }

      try {
        const target = new URL(source);
        if (!allowsKikoeruTransport(target) || target.origin !== new URL(root.path).origin || target.username || target.password) return new Response(null, { status: 403 });
        // Only the canonical cover or an image supplied by this particular work's track tree can be fetched.
        if (source !== `${root.path}/api/cover/${work}` && !(await trackImages(root.path, work)).has(source)) {
          return new Response(null, { status: 403 });
        }
        const response = await fetchImpl(source, {
          headers: { Accept: "image/*" }, redirect: "error",
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
        });
        const mime = (response.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
        if (!response.ok || !/^image\/(?:jpeg|png|gif|webp|avif|bmp|x-ms-bmp)$/.test(mime)) {
          await response.body?.cancel();
          return new Response(null, { status: response.ok ? 415 : 502 });
        }
        return new Response(response.body, {
          headers: { "Content-Type": mime, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
        });
      } catch {
        return new Response(null, { status: 502 });
      }
    },
  };
}
