import { type QueryKey, type UseQueryResult, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { channels } from "../../main/ipc/channels";
import type { KikoeruWorksPage, KikoeruWorksPageParams } from "../../shared/kikoeru";
import type { LibraryWorkSummary } from "../../shared/types";
import { api } from "../api/client";
import type { ScrollFeed } from "./useScrollFeed";

export interface KikoeruFeed extends ScrollFeed {
  position?: { current: { id: string; top: number } | null };
  pending?: "typing" | "search" | "filter" | "offline";
  committedSearch?: string;
  refreshing?: boolean;
  acceptUpdate?: () => void;
}

// Keep the buffer and scroll anchor with the query that owns the rows. Only
// the active consumer is cancelled when the view is covered or replaced.
interface Session {
  key: string;
  account: number;
  firstCount: number;
  pages: Map<number, Promise<KikoeruWorksPage>>;
  position: NonNullable<KikoeruFeed["position"]>;
  refreshing: boolean;
}

export type CatalogPage = KikoeruWorksPage & {
  cursor?: { nextPage: number | null; overflow: LibraryWorkSummary[]; session: Session };
  update?: CatalogPage;
};

function batchRemaining(size: number, shown: number) {
  return size - shown % size;
}

// Publish one server page at a time, including short pages. Excess rows are
// delivered before another network request even when the batch is incomplete.
function addPage(page: KikoeruWorksPage, size: number, session: Session, previous?: CatalogPage): CatalogPage {
  const items = previous?.items ?? [];
  const number = previous?.cursor?.nextPage ?? 1;
  const seen = new Set<string>();
  for (const item of items) seen.add(item.id);
  const incoming = page.items.filter(work => {
    if (seen.has(work.id)) return false;
    seen.add(work.id);
    return true;
  });
  if (!previous) session.firstCount = incoming.length;
  const nextPage = incoming.length && seen.size < page.totalCount && number < page.totalPages ? number + 1 : null;
  return {
    ...page,
    items: items.concat(incoming.splice(0, batchRemaining(size, items.length))),
    cursor: { nextPage, overflow: incoming, session },
  };
}

let sequence = 0;
export function firstPage(page: KikoeruWorksPage, size: number, account: number): CatalogPage {
  return addPage(page, size, {
    key: "catalog-" + ++sequence, account, firstCount: 0,
    pages: new Map(), position: { current: null }, refreshing: false,
  });
}

// TanStack calls this at publication, so an append that finished while the
// first-page check was pending is included in the comparison. Keep the old
// order until the reader explicitly accepts a changed catalog.
export function reconcilePage(previous: unknown, incoming: unknown): CatalogPage {
  const old = previous as CatalogPage | undefined;
  const fresh = incoming as CatalogPage;
  if (!old?.cursor || !fresh.cursor || !old.items.length || old.update === fresh) return fresh;
  const { session, overflow } = old.cursor;
  if (session === fresh.cursor.session || session.refreshing || session.account !== fresh.cursor.session.account) return fresh;
  const head = fresh.items.concat(fresh.cursor.overflow);
  const visible = old.items.length;
  const same = old.pageSize === fresh.pageSize && old.totalPages === fresh.totalPages && old.totalCount === fresh.totalCount
    && session.firstCount === fresh.cursor.session.firstCount
    && head.every((item, i) => item.id === (i < visible ? old.items[i] : overflow[i - visible])?.id);
  if (!same) return { ...old, update: fresh };
  return {
    ...old, update: undefined,
    items: head.slice(0, visible).concat(old.items.slice(head.length)),
    cursor: head.length > visible ? { ...old.cursor, overflow: head.slice(visible) } : old.cursor,
  };
}

export function useKikoeruFeed({ queryKey, request, batchSize, listQuery, isAsmr, canRead, waitingForSearch, requireLogin }: {
  queryKey: QueryKey;
  request: KikoeruWorksPageParams & { rootId: number; pageSize: number };
  batchSize?: number;
  listQuery: UseQueryResult<CatalogPage>;
  isAsmr: boolean;
  canRead: boolean;
  waitingForSearch: boolean;
  requireLogin: (cause: unknown, account: number) => void;
}) {
  const client = useQueryClient();
  const { data, isPlaceholderData, isFetching, isPaused, error } = listQuery;
  const cursor = data?.cursor;
  const session = cursor?.session;
  const resetKey = session?.key ?? JSON.stringify(queryKey);
  const pending = isPlaceholderData ? isPaused ? "offline" : request.query ? "search" : "filter"
    : waitingForSearch ? "typing" : undefined;
  const canAppend = canRead && !pending && !session?.refreshing && !data?.update;
  const currentCursor = useRef(cursor);
  currentCursor.current = canAppend ? cursor : undefined;
  const activeAppend = useRef<AbortController | null>(null);
  const [append, setAppend] = useState<{ key: string; loading: boolean; error: string | null }>();
  const hasMore = Boolean(cursor && (cursor.nextPage !== null || cursor.overflow.length));
  function stopAppend() {
    activeAppend.current?.abort();
    activeAppend.current = null;
  }
  useEffect(() => {
    setAppend(state => state?.key === resetKey && state.error ? state : undefined);
    return stopAppend;
  }, [resetKey, canAppend]);

  const refetch: typeof listQuery.refetch = async options => {
    if (!session || isPlaceholderData) return listQuery.refetch(options);
    // Explicit refresh supersedes an append. A background check already in
    // flight can supply the fresh page without a second trip to the server.
    stopAppend();
    setAppend(undefined);
    session.refreshing = true;
    try {
      return await listQuery.refetch({ ...options, cancelRefetch: false });
    } finally {
      session.refreshing = false;
    }
  };

  function pageAt(owner: Session, number: number) {
    const { pages } = owner;
    const cached = pages.get(number);
    if (cached) return cached;
    const promise = api.invoke<KikoeruWorksPage>(channels.kikoeruListWorks, { ...request, page: number });
    pages.set(number, promise);
    void promise.catch(cause => {
      if (pages.get(number) !== promise) return;
      pages.delete(number);
      if (client.getQueryData<CatalogPage>(queryKey)?.cursor?.session === owner) requireLogin(cause, owner.account);
    });
    return promise;
  }

  function prepare(depth: 1 | 2) {
    if (!data || !cursor || currentCursor.current !== cursor || cursor.nextPage === null
        || cursor.overflow.length >= request.pageSize || cursor.session.refreshing
        || client.getQueryData<CatalogPage>(queryKey)?.cursor !== cursor) return;
    const needed = depth * request.pageSize - cursor.overflow.length;
    const ahead = Math.min(4, Math.ceil(needed / (data.pageSize || request.pageSize)));
    for (let n = cursor.nextPage; n < cursor.nextPage + ahead && n <= data.totalPages; n++) {
      void pageAt(cursor.session, n);
    }
  }

  async function appendBatch() {
    if (!data || !hasMore || !cursor || !session || currentCursor.current !== cursor || activeAppend.current) return;
    let displayed = data;
    // Allow the next page to arrive before a background check. Only advance
    // the same session at the same offset, using its latest metadata.
    const current = () => {
      const live = client.getQueryData<CatalogPage>(queryKey);
      return live?.cursor?.session === session && live.items.length === displayed.items.length
        && !live.update && !session.refreshing ? live : undefined;
    };
    const start = current();
    if (!start) return;
    displayed = start;
    const controller = new AbortController();
    activeAppend.current = controller;
    setAppend({ key: resetKey, loading: true, error: null });
    try {
      const target = data.items.length + batchRemaining(request.pageSize, data.items.length);
      while (displayed.items.length < target && displayed.cursor) {
        const { overflow, nextPage } = displayed.cursor;
        if (overflow.length) {
          const needed = target - displayed.items.length;
          displayed = {
            ...displayed, items: displayed.items.concat(overflow.slice(0, needed)),
            cursor: { ...displayed.cursor, overflow: overflow.slice(needed) },
          };
          client.setQueryData(queryKey, displayed, { updatedAt: client.getQueryState(queryKey)?.dataUpdatedAt });
        } else {
          if (nextPage === null) break;
          const page = await pageAt(session, nextPage);
          const live = current();
          if (controller.signal.aborted || !live) break;
          session.pages.delete(nextPage);
          displayed = addPage(page, request.pageSize, session, live);
          if (displayed.cursor?.nextPage == null) session.pages.clear();
          client.setQueryData(queryKey, displayed);
        }
      }
      if (!controller.signal.aborted) setAppend(undefined);
    } catch (cause) {
      if (!controller.signal.aborted && current()) {
        const message = isAsmr && /HTTP 522\b/.test(String(cause))
          ? "ASMR.ONE 服务器连接超时（HTTP 522），请稍后重试。"
          : "加载更多作品失败，请重试。";
        setAppend({ key: resetKey, loading: false, error: message });
      }
    } finally {
      if (activeAppend.current === controller) activeAppend.current = null;
    }
  }

  const fillFirstBatch = Boolean(batchSize && data && data.items.length < batchSize
    && canAppend && hasMore && !append && !error);
  useEffect(() => {
    if (fillFirstBatch) void appendBatch();
  }, [fillFirstBatch, data]);

  const scrollFeed: KikoeruFeed | undefined = batchSize ? {
    resetKey, pending, position: session?.position, committedSearch: request.query ?? "", refreshing: session?.refreshing,
    acceptUpdate: canRead && !pending && !session?.refreshing && data?.update ? () => {
      if (client.getQueryData<CatalogPage>(queryKey)?.update !== data.update || session?.refreshing) return;
      stopAppend();
      client.setQueryData(queryKey, data.update, { updatedAt: listQuery.dataUpdatedAt });
    } : undefined,
    hasMore: canAppend && hasMore,
    loading: (!data && isFetching) || (append?.key === resetKey && append.loading),
    error: append?.key === resetKey ? append.error : null,
    batchSize, prepare, loadMore: appendBatch,
  } : undefined;
  return { scrollFeed, refetch, stopAppend };
}
