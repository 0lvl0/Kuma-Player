import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { channels } from "../../main/ipc/channels";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../shared/types";
import { nasInventoryNotice, normalizeNasWorkId, type NasWorkInventory } from "../../shared/nasDownload";
import { isAsmrServerUrl } from "../../shared/kikoeruProvider";
import { api } from "../api/client";
import { readNasDownloadPreference } from "../nasDownloadPreference";
import { getNasDownloadSource, useNasConnectionRevision } from "./NasSaveButton";
import { isFinishedNasJob } from "./NasDownloadJobs";
import { getWorkDisplayCode } from "./workMetadata";
import { isWorkFromKikoeruRoot } from "../hooks/useKikoeruLibrary";

type Inventory = NasWorkInventory & {
  kikoeru: { state: "found"; work: LibraryWorkSummary } | { state: "missing" | "conflict" | "unavailable" };
};

export function useKikoeruSource(work: LibraryWorkSummary | null, root: LibraryRootSummary | null) {
  const source = work && root && !isAsmrServerUrl(root.path) && getNasDownloadSource(work);
  const includeDownloader = !!source && !!window.dlsitePlayer?.supportsNasDownload && readNasDownloadPreference() !== false;
  const revision = useNasConnectionRevision(includeDownloader);
  const client = useQueryClient();
  const options = {
    queryKey: ["kikoeru", root?.id, root?.path, "inventory", source ? source.workId : null, includeDownloader, revision],
    queryFn: () => {
      if (!source || !root) throw new Error("来源已切换");
      return api.invoke<Inventory>(channels.nasDownloadInventory, {
        workId: source.workId, kikoeruRootId: root.id, includeDownloader,
      });
    },
    networkMode: "always" as const, retry: false, staleTime: 30_000, gcTime: 30_000,
  };
  const query = useQuery({ ...options, enabled: !!source });
  if (!source || !root) return;
  const result = query.data;
  const match = result?.kikoeru;
  let found: LibraryWorkSummary | undefined;
  let message: string | undefined;
  if (query.isError || match?.state === "unavailable") {
    message = "暂时无法连接 Kikoeru，可继续在线收听。";
  } else if (match?.state === "found" && result?.workId === source.workId
    && isWorkFromKikoeruRoot(match.work, root) && normalizeNasWorkId(getWorkDisplayCode(match.work)) === source.workId) {
    found = match.work;
    message = "Kikoeru 已收录";
  } else if (match?.state === "conflict" || match?.state === "found") {
    message = "Kikoeru 的编号匹配不唯一，请在自建库核对。";
  } else if (match?.state === "missing") {
    // The configured download target can differ from the library being browsed.
    // Only the selected library's exact match may open a playable work.
    message = nasInventoryNotice(result)
      ?? (result?.indexed && (!result.job || isFinishedNasJob(result.job)) ? "下载目标已收录，当前 Kikoeru 尚未收录。"
        : result?.mediaStatus === "present" ? "下载目录中已有文件，当前 Kikoeru 尚未收录。" : undefined);
  }
  return {
    key: JSON.stringify(options.queryKey), found, message, checking: query.isFetching,
    inventory: query.isError ? null : result ?? null, error: query.error,
    // The hint and NAS control share their initial lookup. Always check
    // fresh inventory for an explicit refresh, download preview or submit.
    check: () => client.fetchQuery({ ...options, staleTime: 0 }),
  };
}

export type KikoeruSource = NonNullable<ReturnType<typeof useKikoeruSource>>;

export function KikoeruSourceHint({ source, onOpen }: {
  source: KikoeruSource;
  onOpen: (work: LibraryWorkSummary) => void;
}) {
  const [dismissed, setDismissed] = useState(false);
  const { found, message } = source;
  if (dismissed || !message) return null;
  return <div className="kikoeru-source-hint" role="group" aria-label="自建库来源">
    <span role="status">{message}</span>
    {found ? <button type="button" disabled={source.checking} onClick={() => onOpen(found)}>打开自建版本</button>
      : <button type="button" disabled={source.checking}
          onClick={() => void source.check().catch(() => {})}>{source.checking ? "检查中…" : "重新检查"}</button>}
    <button type="button" onClick={() => setDismissed(true)}>继续在线</button>
  </div>;
}
