import { isAsmrServerUrl } from "../../shared/kikoeruProvider.js";
import { getKikoeruErrorCode, normalizeKikoeruServerUrl, type KikoeruConnectPayload, type KikoeruConnectionContext } from "../ipc/kikoeruHandlers.js";

interface AsmrConnectionOptions<TResult> {
  autoSelectEnabled: () => boolean;
  rankedServers: (preferredUrl: string) => Promise<string[]>;
  connect: (payload: KikoeruConnectPayload, context?: KikoeruConnectionContext) => Promise<TResult>;
}

/** Only an explicit connection changes sources; latency previews never mutate the library. */
export function createAsmrConnectionHandler<TResult>(options: AsmrConnectionOptions<TResult>) {
  return async (payload: KikoeruConnectPayload): Promise<TResult> => {
    const requestedUrl = normalizeKikoeruServerUrl(typeof payload?.serverUrl === "string" ? payload.serverUrl : "");
    if (!isAsmrServerUrl(requestedUrl) || !options.autoSelectEnabled()) return options.connect(payload);
    const candidates = await options.rankedServers(requestedUrl).catch(() => []);
    // A failed preview must not prevent trying the user's existing address.
    const routes = [...new Set([...candidates.filter(isAsmrServerUrl), requestedUrl])];
    let failure: unknown;
    for (const serverUrl of routes) {
      try {
        return await options.connect({ ...payload, serverUrl }, { asmrAccountSourceUrl: requestedUrl });
      } catch (error) {
        // Never retry a wrong password against every mirror.
        if (getKikoeruErrorCode(error) !== "offline") throw error;
        failure = error;
      }
    }
    throw failure;
  };
}
