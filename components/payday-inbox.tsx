"use client";

import { useEffect, useState } from "react";
import {
  outcomes,
  isCustomerEvidence,
  type PaydayOutcome,
  type QueueContact,
  type ReviewDetail,
} from "@/lib/payday/queue";

const base = "/api/instagram/payday-review";
const names: Record<PaydayOutcome, string> = {
  PENDING: "Pending",
  KEEP: "Keep",
  RELEASE: "Release",
  ALREADY_PURCHASED: "Already purchased",
  UNREACHABLE: "Unreachable",
};
const control = "rounded border border-border bg-surface px-2 py-1 text-sm";
const warning: Record<ReviewDetail["history"], string> = {
  verified: "",
  partial: "Meta returned partial history.",
  unavailable: "Live thread unavailable. Showing saved inbound messages.",
  not_found: "Meta returned no matching thread. Showing saved inbound messages.",
};
function time(date: string | null) {
  return date ? new Date(date).toLocaleString() : "";
}

function ContactReview({
  accountId,
  contact,
  canEdit,
  onSave,
}: {
  accountId: string;
  contact: QueueContact;
  canEdit: boolean;
  onSave: (id: string, outcome: PaydayOutcome, version: number) => void;
}) {
  const [detail, setDetail] = useState<ReviewDetail | null>(null);
  const [pages, setPages] = useState(1);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState("");
  const [outcome, setOutcome] = useState<PaydayOutcome>("PENDING");
  const [evidence, setEvidence] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({
      instagramAccountId: accountId,
      recipientId: contact.recipientId,
      pages: String(pages),
    });
    async function read() {
      try {
        const response = await fetch(base + "?" + params, {
          cache: "no-store",
          signal: controller.signal,
        });
        const payload = await response.json();
        if (!payload.success) throw new Error(payload.error);
        if (controller.signal.aborted) return;
        const next: ReviewDetail = payload.data;
        setDetail(next);
        setOutcome(next.contact.version ? next.contact.outcome : next.suggested);
        setEvidence(
          next.review?.kind === "instagram_inbound" ? (next.review.evidenceId ?? "") : "",
        );
        setError("");
      } catch (e) {
        if (!controller.signal.aborted)
          setError(e instanceof Error ? e.message : "Could not load the review.");
      }
    }
    void read();
    return () => controller.abort();
  }, [contact.recipientId, accountId, reload, pages]);

  function refresh() {
    setError("");
    setDetail(null);
    setEvidence("");
    setReload((v) => v + 1);
  }
  async function save() {
    if (!detail || busy || !canEdit) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await fetch(base, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instagramAccountId: accountId,
          recipientId: contact.recipientId,
          pages,
          revision: detail.revision,
          outcome,
          evidenceId: evidence || undefined,
        }),
      });
      const value = await result.json();
      if (!value.success) {
        if (result.status === 409) refresh();
        throw new Error(value.error);
      }
      onSave(contact.recipientId, value.data.outcome, value.data.version);
      refresh();
      setNotice("Review saved.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save this decision.");
    } finally {
      setBusy(false);
    }
  }
  const wantsReply = outcome !== "PENDING" && outcome !== "UNREACHABLE";
  const live = detail?.history === "verified" || detail?.history === "partial";
  const maySave =
    canEdit &&
    !busy &&
    detail &&
    (!wantsReply || (evidence && live)) &&
    (outcome !== "UNREACHABLE" || detail.unreachableProven);
  return (
    <section className="min-w-0 space-y-3 rounded border border-border p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="break-all font-semibold">
          {contact.username ? "@" + contact.username : contact.recipientId}
        </h2>
        <button className={control} disabled={busy} onClick={refresh}>
          Refresh thread
        </button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm text-accent">
          {notice}
        </p>
      )}
      {!detail ? (
        <p className="text-sm text-muted">Loading review…</p>
      ) : (
        <>
          <div className="text-xs text-muted">
            {contact.priority && <p>Priority customer-service review</p>}
            {contact.accepted && <p>Reminder already accepted</p>}
            {contact.uncertain && <p>Prior delivery requires reconciliation</p>}
            {detail.review && (
              <p>
                Decision version {detail.contact.version} · {time(detail.review.createdAt)}
              </p>
            )}
          </div>
          {warning[detail.history] && (
            <p className="text-sm text-muted">{warning[detail.history]}</p>
          )}
          {canEdit && (
            <p className="text-xs text-muted">
              Select the written customer reply that supports your decision.
            </p>
          )}
          <div
            className="max-h-[45vh] space-y-2 overflow-y-auto"
            aria-label="Conversation messages"
          >
            {!detail.messages.length && (
              <p className="text-sm text-muted">No messages available.</p>
            )}
            {detail.messages.map((m) => (
              <label key={m.id} className="block rounded border border-border px-3 py-2 text-sm">
                <span className="flex items-center gap-2 text-xs text-muted">
                  {canEdit && isCustomerEvidence(m, detail.contact.initialSentAt) && (
                    <input
                      type="radio"
                      name="payday-evidence"
                      value={m.id}
                      checked={evidence === m.id}
                      onChange={() => setEvidence(m.id)}
                      disabled={busy}
                    />
                  )}
                  {m.direction === "store"
                    ? "Store"
                    : m.direction === "customer"
                      ? "Customer"
                      : "Sender unverified"}{" "}
                  · {time(m.at)}
                </span>
                <span className="whitespace-pre-wrap break-words">{m.text || "(no text)"}</span>
              </label>
            ))}
          </div>
          {detail.more && pages < 5 && (
            <button
              className={control}
              disabled={busy}
              onClick={() => {
                setDetail(null);
                setPages((v) => v + 1);
              }}
            >
              Load older messages
            </button>
          )}
          {detail.more && pages === 5 && (
            <p className="text-xs text-muted">History is partial at the review limit.</p>
          )}
          {canEdit && (
            <div className="space-y-2 border-t border-border pt-3">
              {detail.suggested !== "PENDING" && (
                <p className="text-sm">
                  Suggested from the latest customer reply · {names[detail.suggested]}
                </p>
              )}
              <div className="flex flex-wrap gap-2" aria-label="Review outcome">
                {outcomes.map((value) => (
                  <button
                    key={value}
                    aria-pressed={outcome === value}
                    className={control + (outcome === value ? " border-accent text-accent" : "")}
                    disabled={busy || (value === "UNREACHABLE" && !detail.unreachableProven)}
                    onClick={() => {
                      setOutcome(value);
                      setNotice("");
                    }}
                  >
                    {names[value]}
                  </button>
                ))}
              </div>
              <button
                className="rounded bg-accent px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
                disabled={!maySave}
                onClick={() => void save()}
              >
                {busy ? "Saving…" : "Save review"}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

type QueueData = { contacts: QueueContact[]; capturedAt: string; acceptedTotal: number };
export default function PaydayInbox({ accountId }: { accountId: string }) {
  const [data, setData] = useState<QueueData | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [filter, setFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      try {
        const res = await fetch(
          base + "?" + new URLSearchParams({ instagramAccountId: accountId }),
          { cache: "no-store", signal: controller.signal },
        );
        const payload = await res.json();
        if (!payload.success) throw new Error(payload.error);
        if (!controller.signal.aborted) {
          setData(payload.data);
          setCanEdit(payload.canEdit);
          setError("");
        }
      } catch (e) {
        if (!controller.signal.aborted)
          setError(e instanceof Error ? e.message : "Could not load the queue.");
      }
    }
    void read();
    return () => controller.abort();
  }, [accountId, attempt]);
  if (error)
    return (
      <div role="alert" className="space-y-2 text-sm">
        <p>{error}</p>
        <button className={control} onClick={() => setAttempt((v) => v + 1)}>
          Reload queue
        </button>
      </div>
    );
  if (!data) return <p className="text-sm text-muted">Loading PAYDAY reservations…</p>;
  const active = data.contacts.find((x) => x.recipientId === selected);
  const query = search.trim().replace(/^@/, "").toLowerCase();
  const shown = data.contacts.filter(
    (c) =>
      (filter === "all" ||
        filter === c.outcome ||
        (filter === "priority" && c.priority) ||
        (filter === "uncertain" && c.uncertain)) &&
      (!query || c.username?.toLowerCase().includes(query) || c.recipientId === query),
  );
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">
        {data.contacts.length} contacts in review · {data.contacts.filter((c) => c.priority).length}{" "}
        customer-service priorities · {data.acceptedTotal} accepted reminders across both posts ·
        Updated {time(data.capturedAt)}
      </p>
      <div className="grid gap-3 md:grid-cols-[minmax(15rem,0.65fr)_minmax(0,1.35fr)]">
        <section className="min-w-0 rounded border border-border p-3">
          <div className="flex flex-wrap gap-2">
            <input
              aria-label="Find a contact"
              placeholder="Find a contact"
              className={control + " min-w-0 flex-1"}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select
              aria-label="Filter contacts"
              className={control}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            >
              <option value="all">All contacts</option>
              <option value="priority">Customer-service priorities</option>
              <option value="uncertain">Delivery to verify</option>
              {outcomes.map((o) => (
                <option key={o} value={o}>
                  {names[o]}
                </option>
              ))}
            </select>
          </div>
          <div className="mt-2 max-h-[60vh] overflow-y-auto">
            {!shown.length && <p className="py-2 text-sm text-muted">No matching contacts.</p>}
            {shown.map((c) => (
              <button
                key={c.recipientId}
                onClick={() => setSelected(c.recipientId)}
                aria-pressed={selected === c.recipientId}
                className={
                  "block w-full border-b border-border px-2 py-2 text-left text-sm hover:bg-surface-hover " +
                  (selected === c.recipientId ? "bg-surface-hover" : "")
                }
              >
                <span className="block truncate">
                  {c.username ? "@" + c.username : c.recipientId}
                </span>
                <span className="text-xs text-muted">
                  {names[c.outcome]}
                  {c.priority && " · Customer service"}
                  {c.accepted && " · Reminder accepted"}
                  {c.uncertain && " · Delivery to verify"}
                </span>
              </button>
            ))}
          </div>
        </section>
        {active ? (
          <ContactReview
            key={active.recipientId}
            accountId={accountId}
            contact={active}
            canEdit={canEdit}
            onSave={(id, outcome, version) =>
              setData(
                (prev) =>
                  prev && {
                    ...prev,
                    contacts: prev.contacts.map((c) =>
                      c.recipientId === id ? { ...c, outcome, version } : c,
                    ),
                  },
              )
            }
          />
        ) : (
          <p className="p-3 text-sm text-muted">Select a contact to review their conversation.</p>
        )}
      </div>
    </div>
  );
}
