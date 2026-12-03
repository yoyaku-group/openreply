"use client";

/**
 * Inbox
 *
 * Instagram DM conversations for the selected account, with live message
 * history and a reply composer. Messages are read from the Conversations API
 * (Meta only exposes the 20 most recent per thread) and refreshed by polling.
 * Sending is subject to Instagram's 24-hour messaging window — Meta's error is
 * surfaced verbatim when it applies.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import AccountSelect, { type AccountOption } from "@/components/account-select";
import { inboxDraftKey, restoreFailedDraft, type InboxDrafts } from "@/lib/inbox-drafts";
import { useInboxPages } from "@/components/use-inbox-pages";
import type { ConversationListItem } from "@/app/api/instagram/conversations/route";
import type { ThreadMessage } from "@/app/api/instagram/conversations/[id]/route";

function formatTime(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export default function InboxPage() {
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  // Seed from the last-used account so a revisit can paint the cached
  // conversation list immediately, before the account list even loads.
  const [selectedAccountId, setSelectedAccountId] = useState(() => {
    if (typeof window === "undefined") return "";
    return window.sessionStorage.getItem("inbox:selectedAccount") ?? "";
  });

  const [activeId, setActiveId] = useState<string | null>(null);
  const list = useInboxPages<ConversationListItem>(
    selectedAccountId
      ? `/api/instagram/conversations?instagramAccountId=${encodeURIComponent(selectedAccountId)}`
      : null,
    `inbox:convs:${selectedAccountId}`,
    "conversations",
    false,
  );
  const conversations = list.page.rows;
  const active = conversations.find((c) => c.id === activeId) ?? null;
  const thread = useInboxPages<ThreadMessage>(
    selectedAccountId && active
      ? `/api/instagram/conversations/${encodeURIComponent(active.id)}?instagramAccountId=${encodeURIComponent(selectedAccountId)}`
      : null,
    `inbox:msgs:${selectedAccountId}:${active?.id ?? ""}`,
    "messages",
    true,
  );
  const messages = thread.page.rows;
  const [drafts, setDrafts] = useState<InboxDrafts>({});
  const draftKey = inboxDraftKey(selectedAccountId, activeId ?? "");
  const draft = drafts[draftKey]?.text ?? "";
  const sendError = drafts[draftKey]?.error;
  const [sending, setSending] = useState(false);

  function setDraft(text: string) {
    setDrafts((previous) => ({ ...previous, [draftKey]: { text, error: null } }));
  }

  const scrollRef = useRef<HTMLDivElement>(null);

  const scrollAnchor = useRef<{
    id: string | null;
    first?: string;
    last?: string;
    height: number;
  } | null>(null);

  // Accounts for the selector; default to the first connected account. Uses the
  // lightweight accounts endpoint (one query) rather than the heavy dashboard
  // stats aggregation, so the inbox isn't gated on analytics before it can load.
  useEffect(() => {
    fetch("/api/instagram/accounts")
      .then((r) => r.json())
      .then((payload) => {
        if (!payload.success) return;
        const next: AccountOption[] = payload.data.instagramAccounts ?? [];
        setAccounts(next);
        setSelectedAccountId((prev) => {
          // Keep the seeded account only if it's still connected; otherwise
          // fall back to the default so a removed account can't wedge the inbox.
          const stillValid = prev && next.some((a) => a.id === prev);
          return stillValid ? prev : payload.data.selectedInstagramAccountId || next[0]?.id || "";
        });
      })
      .catch(() => setAccounts([]));
  }, []);

  // Remember the chosen account for the next visit.
  useEffect(() => {
    if (typeof window === "undefined" || !selectedAccountId) return;
    window.sessionStorage.setItem("inbox:selectedAccount", selectedAccountId);
  }, [selectedAccountId]);

  // Loading older messages prepends them without losing the reading position.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const before = scrollAnchor.current;
    const first = messages[0]?.id;
    const last = messages.at(-1)?.id;
    if (!before || before.id !== activeId || !before.last) el.scrollTop = el.scrollHeight;
    else if (before.first !== first && before.last === last)
      el.scrollTop += el.scrollHeight - before.height;
    else if (before.last !== last && before.height - el.scrollTop - el.clientHeight < 80)
      el.scrollTop = el.scrollHeight;
    scrollAnchor.current = { id: activeId, first, last, height: el.scrollHeight };
  }, [activeId, messages]);

  function openConversation(id: string) {
    setActiveId(id);
  }

  async function handleSend() {
    const text = draft.trim();
    if (!text || !active?.contact.id || sending) return;
    setSending(true);

    // Optimistically show the reply immediately, then confirm with the server.
    const optimistic: ThreadMessage = {
      id: `optimistic-${Date.now()}`,
      text,
      fromMe: true,
      fromId: accounts.find((a) => a.id === selectedAccountId)?.instagramId ?? null,
      fromUsername: null,
      createdTime: new Date().toISOString(),
    };
    thread.updateRows((prev) => [...prev, optimistic]);
    setDraft("");

    try {
      const res = await fetch("/api/instagram/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instagramAccountId: selectedAccountId,
          recipientId: active.contact.id,
          text,
        }),
      });
      const data = await res.json();
      if (data.success) {
        await thread.refresh();
        void list.refresh();
      } else {
        // Roll the optimistic message back and restore the draft so it's not lost.
        thread.updateRows((prev) => prev.filter((m) => m.id !== optimistic.id));
        setDrafts((previous) =>
          restoreFailedDraft(previous, draftKey, text, data.error ?? "Failed to send message"),
        );
      }
    } catch {
      thread.updateRows((prev) => prev.filter((m) => m.id !== optimistic.id));
      setDrafts((previous) =>
        restoreFailedDraft(previous, draftKey, text, "Failed to send message"),
      );
    } finally {
      setSending(false);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-end justify-between gap-4">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1 className="text-lg font-semibold text-foreground">Inbox</h1>
          {accounts.some(
            (a) => a.id === selectedAccountId && a.username === "yoyakurecordstore",
          ) && (
            <Link
              href={`/inbox/payday?instagramAccountId=${encodeURIComponent(selectedAccountId)}`}
              className="text-sm text-accent hover:underline"
            >
              PAYDAY reservations
            </Link>
          )}
        </div>
        {accounts.length > 1 && (
          <AccountSelect
            accounts={accounts}
            value={selectedAccountId}
            onChange={(id) => {
              setActiveId(null);
              setSelectedAccountId(id);
            }}
            includeAll={false}
          />
        )}
      </div>

      <div className="grid h-[calc(100dvh-11rem)] grid-cols-1 overflow-hidden rounded border border-border sm:grid-cols-[300px_1fr]">
        {/* Conversation list. On mobile it takes the full pane and is hidden
            once a thread is open (ManyChat-style); on sm+ it is always shown. */}
        <div
          className={`min-h-0 flex-col border-b border-border sm:flex sm:border-b-0 sm:border-r ${
            active ? "hidden" : "flex"
          }`}
        >
          <div className="shrink-0 border-b border-border px-4 py-3 text-sm font-semibold text-foreground">
            Conversations
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {list.loading ? (
              <p className="px-4 py-6 text-sm text-muted">Loading…</p>
            ) : list.error && !conversations.length ? (
              <p className="px-4 py-6 text-sm text-error">{list.error}</p>
            ) : conversations.length === 0 ? (
              <p className="px-4 py-6 text-sm text-muted">
                {list.page.nextCursor
                  ? "No conversations visible on this page."
                  : "No conversations yet."}
              </p>
            ) : (
              conversations.map((c) => {
                const isActive = c.id === activeId;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => openConversation(c.id)}
                    className={`block w-full border-b border-border px-4 py-3 text-left ${
                      isActive ? "bg-surface-hover" : "hover:bg-surface-hover"
                    }`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        @{c.contact.username ?? "unknown"}
                      </span>
                      <span className="shrink-0 text-[11px] text-zinc-500">
                        {formatTime(c.updatedTime)}
                      </span>
                    </div>
                    {c.lastMessage && (
                      <p className="mt-0.5 truncate text-xs text-muted">
                        {c.lastMessage.fromMe ? "You: " : ""}
                        {c.lastMessage.text || "(no text)"}
                      </p>
                    )}
                  </button>
                );
              })
            )}
            {list.error && conversations.length > 0 && (
              <p role="alert" className="p-3 text-xs text-error">
                {list.error}
              </p>
            )}
            {list.page.nextCursor && (
              <button
                className="w-full border-t border-border p-3 text-sm text-accent"
                disabled={list.loadingMore}
                onClick={() => void list.older()}
              >
                {list.loadingMore ? "Loading…" : "Load more conversations"}
              </button>
            )}
            {list.page.partial && (
              <p className="p-3 text-xs text-muted">Meta returned a partial conversation list.</p>
            )}
          </div>
        </div>

        {/* Thread. On mobile it is only shown once a conversation is open and
            fills the pane; on sm+ it always sits beside the list. */}
        <div className={`min-h-0 flex-col ${active ? "flex" : "hidden sm:flex"}`}>
          {!active ? (
            <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted">
              Select a conversation to read and reply.
            </div>
          ) : (
            <>
              <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3 text-sm font-semibold text-foreground">
                <button
                  type="button"
                  onClick={() => setActiveId(null)}
                  className="-ml-1 rounded px-2 py-1 text-muted hover:text-foreground sm:hidden"
                  aria-label="Back to conversations"
                >
                  Back
                </button>
                <span className="truncate">@{active.contact.username ?? "unknown"}</span>
              </div>

              <div ref={scrollRef} className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
                {thread.page.nextCursor && (
                  <button
                    className="w-full rounded border border-border p-2 text-sm text-accent"
                    disabled={thread.loadingMore}
                    onClick={() => void thread.older()}
                  >
                    {thread.loadingMore ? "Loading…" : "Load older messages"}
                  </button>
                )}
                {thread.page.partial && (
                  <p className="text-xs text-muted">Meta returned partial message history.</p>
                )}
                {thread.error && (
                  <p role="alert" className="text-xs text-error">
                    {thread.error}
                  </p>
                )}
                {thread.loading && messages.length === 0 ? (
                  <p className="text-sm text-muted">Loading…</p>
                ) : messages.length === 0 ? (
                  <p className="text-sm text-muted">
                    {thread.page.nextCursor ? "No messages visible on this page." : "No messages."}
                  </p>
                ) : (
                  messages.map((m) => (
                    <div
                      key={m.id}
                      className={`flex ${m.fromMe ? "justify-end" : "justify-start"}`}
                    >
                      <div
                        className={`max-w-[75%] rounded-lg px-3 py-2 text-sm ${
                          m.fromMe
                            ? "bg-accent text-white"
                            : "bg-surface text-foreground border border-border"
                        }`}
                      >
                        <p className="whitespace-pre-wrap break-words">{m.text}</p>
                        <p
                          className={`mt-1 text-[10px] ${
                            m.fromMe ? "text-white/70" : "text-zinc-500"
                          }`}
                        >
                          {formatTime(m.createdTime)}
                        </p>
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="shrink-0 border-t border-border p-3">
                {sendError && <p className="mb-2 text-xs text-error">{sendError}</p>}
                <div className="flex items-end gap-2">
                  <textarea
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={handleKeyDown}
                    rows={1}
                    placeholder="Write a reply…  (Enter to send, Shift+Enter for a new line)"
                    className="max-h-32 min-h-[40px] flex-1 resize-none rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void handleSend()}
                    disabled={sending || !draft.trim()}
                    className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
                  >
                    {sending ? "Sending…" : "Send"}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
