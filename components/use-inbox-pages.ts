"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { readCache, writeCache } from "@/lib/client-cache";
import { mergeInboxPage, type InboxPage } from "@/lib/inbox-pages";

interface Item {
  id: string;
}
interface State<T> {
  page: InboxPage<T>;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
}
function empty<T>(): State<T> {
  return {
    page: { rows: [], nextCursor: null, partial: false, consumed: [] },
    loading: true,
    loadingMore: false,
    error: null,
  };
}

export function useInboxPages<T extends Item>(
  url: string | null,
  cacheKey: string,
  field: "conversations" | "messages",
  chronological: boolean,
) {
  const session = useRef<{
    abort: AbortController;
    url: string | null;
    current: State<T>;
    headBusy: boolean;
  } | null>(null);
  const [published, setPublished] = useState<{ url: string | null; view: State<T> }>(() => ({
    url,
    view: empty(),
  }));
  const sync = useCallback((owner: NonNullable<typeof session.current>, current: State<T>) => {
    if (owner.abort.signal.aborted || session.current !== owner) return;
    owner.current = current;
    setPublished({ url: owner.url, view: current });
  }, []);
  const load = useCallback(
    async (older: boolean) => {
      const owner = session.current;
      if (!url || !owner || owner.url !== url || owner.abort.signal.aborted) return;
      const after = older ? owner.current.page.nextCursor : null;
      if (older ? !after || owner.current.loadingMore : owner.headBusy) return;
      if (!older) owner.headBusy = true;
      if (older) sync(owner, { ...owner.current, loadingMore: true, error: null });
      try {
        const endpoint = new URL(url, window.location.origin);
        if (after) endpoint.searchParams.set("after", after);
        const response = await fetch(endpoint, { cache: "no-store", signal: owner.abort.signal });
        const result = await response.json();
        if (!result.success) throw new Error(result.error || "Could not read Instagram.");
        if (owner.abort.signal.aborted || session.current !== owner) return;
        const page = mergeInboxPage(
          owner.current.page,
          result.data[field],
          result.data.nextCursor ?? null,
          result.data.partial === true,
          after,
          chronological,
        );
        // Old cache entries contain arrays; store first-page data only so a
        // return visit starts at a valid head cursor.
        if (!older) writeCache(cacheKey, result.data[field]);
        sync(owner, { ...owner.current, page, error: null });
      } catch (error) {
        if (!owner.abort.signal.aborted)
          sync(owner, {
            ...owner.current,
            error: error instanceof Error ? error.message : "Could not read Instagram.",
          });
      } finally {
        if (!older) owner.headBusy = false;
        sync(owner, {
          ...owner.current,
          loading: false,
          loadingMore: older ? false : owner.current.loadingMore,
        });
      }
    },
    [url, field, chronological, cacheKey, sync],
  );

  useEffect(() => {
    const current = empty<T>();
    if (url) {
      const cached = readCache<T[]>(cacheKey, 60000);
      if (cached.data) {
        current.page.rows = cached.data;
        current.loading = false;
      }
    }
    const owner = { abort: new AbortController(), url, current, headBusy: false };
    session.current = owner;
    sync(owner, current);
    if (!url) return () => owner.abort.abort();
    void load(false);
    const timer = window.setInterval(() => void load(false), 12000);
    return () => {
      owner.abort.abort();
      window.clearInterval(timer);
    };
  }, [url, cacheKey, load, sync]);

  function updateRows(change: (rows: T[]) => T[]) {
    const owner = session.current;
    if (owner && owner.url === url)
      sync(owner, {
        ...owner.current,
        page: { ...owner.current.page, rows: change(owner.current.page.rows) },
      });
  }
  const view = published.url === url ? published.view : empty<T>();
  return { ...view, refresh: () => load(false), older: () => load(true), updateRows };
}
