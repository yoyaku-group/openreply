"use client";

/**
 * Campaign Builder
 *
 * Two-pane campaign editor: a control panel on the left and a live phone
 * preview on the right. Used for both creating and editing a campaign.
 *
 * Turn 1 wires the fully-functional pieces: trigger scope (specific / any /
 * next post), match mode (specific words / any word), the opening + reveal DM
 * text, public reply, and the tracked link. Button-driven delivery and the
 * follow / email / follow-up steps arrive in later turns.
 */

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import AccountSelect, { type AccountOption } from "@/components/account-select";
import PostPicker from "@/components/post-picker";
import CampaignPreview, { type PreviewTab } from "@/components/campaign-preview";
import { readCache, writeCache } from "@/lib/client-cache";
import { displayCatnoTag, parseCatnoTag } from "@/lib/automations/catalogue";
import { linksBySlot } from "@/lib/automations/links";
import {
  campaignStatus,
  campaignStatusClass,
} from "@/lib/automations/status";
import {
  IMPORT_QUEUE_KEY,
  IMPORT_ACCOUNT_KEY,
  type ImportRow,
} from "@/lib/import-queue";
import {
  defaultMatcher,
  matcherFromKeywords,
  nextMatcher,
  type MatchMode,
  type TriggerType,
} from "@/lib/automations/match-defaults";

type TriggerScope = "specific" | "any" | "next" | "catalogue";

interface LoadedCampaign {
  id: string;
  name: string;
  triggerType: TriggerType;
  postId: string | null;
  postUrl: string | null;
  pendingNextReel: boolean;
  matchAnyPost: boolean;
  catnoTag: string | null;
  keywords: string[];
  matchAnyWord: boolean;
  dmMessage: string;
  openingDmEnabled: boolean;
  openingDmMessage: string | null;
  openingDmButtonLabel: string | null;
  linkButtonLabel: string | null;
  requireFollow: boolean;
  followPromptMessage: string | null;
  followPromptButtonLabel: string | null;
  followUpEnabled: boolean;
  followUpMessage: string | null;
  publicReplyEnabled: boolean;
  publicReplyMessage: string | null;
  publicReplyMessages: string[];
  isActive: boolean;
  instagramAccountId: string;
  source?: string | null;
  lifecycle?: string | null;
  trackedLinks?: {
    destinationUrl: string;
    label?: string | null;
    position?: number | null;
  }[];
}

interface CampaignBuilderProps {
  mode: "new" | "edit";
  campaignId?: string;
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-3">
      <h2 className="text-sm font-semibold text-foreground">{title}</h2>
      {children}
    </div>
  );
}

function Radio({
  checked,
  onSelect,
  children,
}: {
  checked: boolean;
  onSelect: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={checked}
      className={`flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left text-sm transition-colors ${
        checked ? "border-accent bg-accent/5" : "border-border hover:border-border-hover"
      }`}
    >
      <span
        className={`grid h-4 w-4 shrink-0 place-items-center rounded-full border ${
          checked ? "border-accent" : "border-zinc-500"
        }`}
      >
        {checked && <span className="h-2 w-2 rounded-full bg-accent" />}
      </span>
      <span className="flex-1 text-foreground">{children}</span>
    </button>
  );
}

function Toggle({
  on,
  onToggle,
}: {
  on: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${
        on ? "bg-accent" : "bg-zinc-700"
      }`}
    >
      <span
        className={`absolute top-1 h-4 w-4 rounded-full bg-white transition-transform ${
          on ? "left-6" : "left-1"
        }`}
      />
    </button>
  );
}

export default function CampaignBuilder({ mode, campaignId }: CampaignBuilderProps) {
  const router = useRouter();

  const [loading, setLoading] = useState(mode === "edit");
  const [notFound, setNotFound] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflictUrl, setConflictUrl] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState("");

  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [isActive, setIsActive] = useState(true);

  const [triggerType, setTriggerType] = useState<TriggerType>("COMMENT");
  const [triggerScope, setTriggerScope] = useState<TriggerScope>("specific");
  const [postId, setPostId] = useState<string | null>(null);
  const [postUrl, setPostUrl] = useState<string | null>(null);
  const [postThumb, setPostThumb] = useState<string | null>(null);
  const [postCaption, setPostCaption] = useState("");
  const [catnoTagInput, setCatnoTagInput] = useState("");
  const [loadedCatnoTag, setLoadedCatnoTag] = useState<string | null>(null);
  const [catnoCopied, setCatnoCopied] = useState(false);
  const [loadedSource, setLoadedSource] = useState<string | null>(null);
  const [loadedLifecycle, setLoadedLifecycle] = useState<string | null>(null);

  // Post IDs already tied to another automation on this account, so the picker
  // can flag them and the user knows not to double-assign. Maps postId ->
  // the campaign name using it (for the tooltip).
  const [usedPosts, setUsedPosts] = useState<Record<string, string>>({});

  const [matchMode, setMatchMode] = useState<MatchMode>(
    () => defaultMatcher("COMMENT").matchMode
  );
  const [keywordText, setKeywordText] = useState("");

  const [publicReplyEnabled, setPublicReplyEnabled] = useState(false);
  const [publicReplyMessages, setPublicReplyMessages] = useState<string[]>([""]);

  const [openingDmEnabled, setOpeningDmEnabled] = useState(false);
  const [openingDmMessage, setOpeningDmMessage] = useState("");
  const [openingDmButtonLabel, setOpeningDmButtonLabel] = useState("");

  const [dmMessage, setDmMessage] = useState("");
  const [linkOpen, setLinkOpen] = useState(false);
  const [trackedDestinationUrl, setTrackedDestinationUrl] = useState("");
  const [linkButtonLabel, setLinkButtonLabel] = useState("Open link");
  const [secondLinkOpen, setSecondLinkOpen] = useState(false);
  const [secondaryDestinationUrl, setSecondaryDestinationUrl] = useState("");
  const [secondaryButtonLabel, setSecondaryButtonLabel] = useState("Open link");
  const [thirdLinkOpen, setThirdLinkOpen] = useState(false);
  const [thirdDestinationUrl, setThirdDestinationUrl] = useState("");
  const [thirdButtonLabel, setThirdButtonLabel] = useState("Open link");
  const [requireFollow, setRequireFollow] = useState(false);
  const [followPromptMessage, setFollowPromptMessage] = useState("");
  const [followPromptButtonLabel, setFollowPromptButtonLabel] =
    useState("i'm following");
  const [followUpEnabled, setFollowUpEnabled] = useState(false);
  const [followUpMessage, setFollowUpMessage] = useState("");

  const [previewTab, setPreviewTab] = useState<PreviewTab>("dm");

  // CSV import queue. When present, each save advances to the next row instead
  // of returning to the campaigns list.
  const [importQueue, setImportQueue] = useState<ImportRow[] | null>(null);
  const [importTotal, setImportTotal] = useState(0);

  const keywords = useMemo(
    () =>
      keywordText
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean),
    [keywordText]
  );

  const parsedCatalogueTag = useMemo(
    () => (catnoTagInput.trim() ? parseCatnoTag(catnoTagInput) : null),
    [catnoTagInput]
  );
  const catalogueTag = parsedCatalogueTag?.ok
    ? parsedCatalogueTag.value
    : null;
  const catalogueDisplay = catalogueTag ? displayCatnoTag(catalogueTag) : null;
  const isCatalogueScope =
    triggerType === "COMMENT" && triggerScope === "catalogue";
  const status = campaignStatus({
    isActive,
    pendingNextReel:
      triggerType === "COMMENT" &&
      (triggerScope === "next" || triggerScope === "catalogue"),
    postId,
    catnoTag:
      triggerScope === "catalogue"
        ? catalogueTag
        : triggerScope === "specific"
          ? loadedCatnoTag
          : null,
    source: loadedSource,
    lifecycle: loadedLifecycle,
  });

  // Fetch the connected account's real avatar for the preview (cache-first so
  // it shows instantly on a return visit instead of a blank circle).
  useEffect(() => {
    if (!selectedAccountId) return;
    let cancelled = false;
    const cacheKey = `ig-avatar:${selectedAccountId}`;
    const cached = readCache<string | null>(cacheKey, 30 * 60 * 1000);
    // Hydrating state from cache is a legitimate effect use here.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (cached.data !== null) setAvatarUrl(cached.data);

    const params = new URLSearchParams({ instagramAccountId: selectedAccountId });
    fetch(`/api/instagram/profile?${params}`)
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return;
        const url = d.success ? d.data.profilePictureUrl ?? null : null;
        setAvatarUrl(url);
        writeCache(cacheKey, url);
      })
      .catch(() => {
        if (!cancelled && cached.data === null) setAvatarUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedAccountId]);

  // Load accounts (both modes need them for the preview username + selector).
  useEffect(() => {
    fetch("/api/dashboard/stats")
      .then((r) => r.json())
      .then((payload) => {
        if (!payload.success) return;
        const next: AccountOption[] = payload.data.instagramAccounts ?? [];
        setAccounts(next);
        setSelectedAccountId(
          (prev) => prev || payload.data.selectedInstagramAccountId || next[0]?.id || ""
        );
      })
      .catch(() => setAccounts([]));
  }, []);

  // Prefill when editing.
  useEffect(() => {
    if (mode !== "edit" || !campaignId) return;
    fetch("/api/automations", { cache: "no-store" })
      .then((r) => r.json())
      .then((payload) => {
        if (!payload.success) return setNotFound(true);
        const c = (payload.data as LoadedCampaign[]).find((x) => x.id === campaignId);
        if (!c) return setNotFound(true);
        setName(c.name);
        setSelectedAccountId(c.instagramAccountId);
        setTriggerType(c.triggerType ?? "COMMENT");
        setTriggerScope(
          c.catnoTag && c.pendingNextReel
            ? "catalogue"
            : c.matchAnyPost
              ? "any"
              : c.pendingNextReel
                ? "next"
                : "specific"
        );
        setCatnoTagInput(
          c.catnoTag ? (displayCatnoTag(c.catnoTag) ?? "") : ""
        );
        setLoadedCatnoTag(c.catnoTag ?? null);
        setLoadedSource(c.source ?? null);
        setLoadedLifecycle(c.lifecycle ?? null);
        setPostId(c.postId);
        setPostUrl(c.postUrl);
        setMatchMode(c.matchAnyWord ? "any" : "specific");
        setKeywordText(c.keywords.join(", "));
        setPublicReplyEnabled(c.publicReplyEnabled);
        setPublicReplyMessages(
          c.publicReplyMessages?.length
            ? c.publicReplyMessages
            : c.publicReplyMessage
              ? [c.publicReplyMessage]
              : [""]
        );
        setOpeningDmEnabled(c.openingDmEnabled);
        setOpeningDmMessage(c.openingDmMessage ?? "");
        setOpeningDmButtonLabel(c.openingDmButtonLabel ?? "");
        setDmMessage(c.dmMessage);
        setLinkButtonLabel(c.linkButtonLabel ?? "Open link");
        setIsActive(c.isActive);
        // Read EVERY button by its SLOT, never by array position. A campaign
        // holding slots 0 and 2 (secondary removed) has its third link at
        // index 1 of the compacted list; a campaign holding only slot 2 has it
        // at index 0. Loading either by index would put the same URL in two
        // fields, so the next save would create a duplicate row and the DM
        // would ship two identical buttons — and the moved link would lose the
        // /r/<slug> the DMs already sent point at.
        const slots = linksBySlot(c.trackedLinks ?? []);
        const link = slots.primary?.destinationUrl ?? "";
        setTrackedDestinationUrl(link);
        setLinkOpen(Boolean(link));
        setSecondaryDestinationUrl(slots.secondary?.destinationUrl ?? "");
        setSecondaryButtonLabel(slots.secondary?.label ?? "Open link");
        setSecondLinkOpen(Boolean(slots.secondary?.destinationUrl));
        setThirdDestinationUrl(slots.third?.destinationUrl ?? "");
        setThirdButtonLabel(slots.third?.label ?? "Open link");
        setThirdLinkOpen(Boolean(slots.third?.destinationUrl));
        setRequireFollow(c.requireFollow ?? false);
        setFollowPromptMessage(c.followPromptMessage ?? "");
        setFollowPromptButtonLabel(
          c.followPromptButtonLabel ?? "i'm following"
        );
        setFollowUpEnabled(c.followUpEnabled ?? false);
        setFollowUpMessage(c.followUpMessage ?? "");
      })
      .catch(() => setNotFound(true))
      .finally(() => setLoading(false));
  }, [mode, campaignId]);

  // Track which posts on the selected account are already assigned to an
  // automation, so the picker can highlight them. The campaign being edited is
  // excluded — its own post should read as selected, not "taken".
  useEffect(() => {
    if (!selectedAccountId) return;
    let cancelled = false;
    fetch("/api/automations", { cache: "no-store" })
      .then((r) => r.json())
      .then((payload) => {
        if (cancelled || !payload.success) return;
        const map: Record<string, string> = {};
        for (const a of payload.data as LoadedCampaign[]) {
          if (!a.postId) continue;
          if (a.instagramAccountId !== selectedAccountId) continue;
          if (mode === "edit" && a.id === campaignId) continue;
          map[a.postId] = a.name;
        }
        setUsedPosts(map);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selectedAccountId, mode, campaignId]);

  // Prefill the editable fields from one queued import row. The reel is left
  // unset so the user picks it per row.
  function prefillFromRow(row: ImportRow) {
    setName(row.name ?? "");
    setTriggerType("COMMENT");
    setTriggerScope("specific");
    setPostId(null);
    setPostUrl(null);
    setPostThumb(null);
    setPostCaption("");
    setCatnoTagInput("");
    const matcher = matcherFromKeywords(row.keywords ?? []);
    setMatchMode(matcher.matchMode);
    setKeywordText(matcher.keywordText);
    setDmMessage(row.dmMessage ?? "");
    setPublicReplyEnabled(Boolean(row.publicReply));
    setPublicReplyMessages(row.publicReply ? [row.publicReply] : [""]);
    const hasOpening = Boolean(row.openingDmMessage);
    setOpeningDmEnabled(hasOpening);
    setOpeningDmMessage(row.openingDmMessage ?? "");
    setOpeningDmButtonLabel(
      row.openingDmButtonLabel || (hasOpening ? "Send link" : "")
    );
    const link = row.trackedUrl ?? "";
    setTrackedDestinationUrl(link);
    setLinkOpen(Boolean(link));
    const second = row.secondaryUrl ?? "";
    setSecondaryDestinationUrl(second);
    setSecondaryButtonLabel(row.secondaryButtonLabel || "Open link");
    setSecondLinkOpen(Boolean(second));
    const third = row.thirdUrl ?? "";
    setThirdDestinationUrl(third);
    setThirdButtonLabel(row.thirdButtonLabel || "Open link");
    setThirdLinkOpen(Boolean(third));
    setError(null);
  }

  // Pick up a staged CSV import (new mode only) and prefill the first row.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (mode !== "new") return;
    try {
      const raw = window.localStorage.getItem(IMPORT_QUEUE_KEY);
      const acct = window.localStorage.getItem(IMPORT_ACCOUNT_KEY);
      if (!raw) return;
      const queue = JSON.parse(raw) as ImportRow[];
      if (!Array.isArray(queue) || queue.length === 0) return;
      setImportQueue(queue);
      setImportTotal(queue.length);
      if (acct) setSelectedAccountId(acct);
      prefillFromRow(queue[0]);
    } catch {
      // ignore a malformed queue
    }
  }, [mode]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const username =
    accounts.find((a) => a.id === selectedAccountId)?.username ?? "yourbrand";

  function handlePostSelect(
    id: string,
    url?: string,
    thumb?: string,
    caption?: string
  ) {
    setPostId(id);
    setPostUrl(url ?? null);
    setPostThumb(thumb ?? null);
    setPostCaption(caption ?? "");
  }

  function ensureLinkToken() {
    setDmMessage((cur) => (cur.includes("{link}") ? cur : `${cur.trim()} {link}`.trim()));
  }

  async function handleSubmit(activeValue: boolean) {
    setError(null);
    setConflictUrl(null);

    if (!selectedAccountId) return setError("Connect an Instagram account first.");
    if (triggerType === "COMMENT" && triggerScope === "specific" && !postId)
      return setError("Pick a post or reel to trigger the campaign.");
    if (isCatalogueScope) {
      if (!parsedCatalogueTag) {
        return setError("Enter the catalogue hashtag printed on the publication.");
      }
      if (!parsedCatalogueTag.ok) return setError(parsedCatalogueTag.message);
      if (!trackedDestinationUrl.trim()) {
        return setError(
          "Add the destination link for a future-publication campaign (required even for a draft)."
        );
      }
    }
    if (triggerType === "COMMENT" && matchMode === "specific" && keywords.length === 0)
      return setError("Add at least one keyword, or switch to any word.");
    if (triggerType === "INBOUND_DM" && keywords.length === 0)
      return setError("Add at least one exact inbound DM keyword.");
    if (!dmMessage.trim()) return setError("Add the DM with the link.");
    if (
      triggerType === "COMMENT" &&
      openingDmEnabled &&
      (!openingDmMessage.trim() || !openingDmButtonLabel.trim())
    )
      return setError("Your opening DM needs a message and a button label.");

    setSaving(true);

    const payload = {
      name: name.trim() || `Campaign for @${username}`,
      instagramAccountId: selectedAccountId,
      triggerType,
      postId:
        triggerType === "COMMENT" && triggerScope === "specific" ? postId : null,
      postUrl:
        triggerType === "COMMENT" && triggerScope === "specific" ? postUrl : null,
      matchAnyPost: triggerType === "COMMENT" && triggerScope === "any",
      pendingNextReel:
        triggerType === "COMMENT" &&
        (triggerScope === "next" || triggerScope === "catalogue"),
      catnoTag:
        triggerScope === "catalogue"
          ? catalogueTag
          : mode === "edit" && loadedCatnoTag && triggerScope === "specific"
            ? undefined
            : null,
      matchAnyWord: triggerType === "COMMENT" && matchMode === "any",
      keywords:
        triggerType === "COMMENT" && matchMode === "any" ? [] : keywords,
      dmMessage,
      openingDmEnabled: triggerType === "COMMENT" && openingDmEnabled,
      openingDmMessage:
        triggerType === "COMMENT" && openingDmEnabled ? openingDmMessage : null,
      openingDmButtonLabel:
        triggerType === "COMMENT" && openingDmEnabled
          ? openingDmButtonLabel
          : null,
      publicReplyEnabled: triggerType === "COMMENT" && publicReplyEnabled,
      publicReplyMessages: triggerType === "COMMENT" && publicReplyEnabled
        ? publicReplyMessages.map((m) => m.trim()).filter(Boolean)
        : [],
      trackedDestinationUrl: trackedDestinationUrl.trim() || "",
      linkButtonLabel: linkButtonLabel.trim() || "Open link",
      // The second link keeps exactly the payload it always sent: an emptied
      // field removes the link, so a campaign with two links is unchanged.
      secondaryDestinationUrl: secondaryDestinationUrl.trim() || "",
      secondaryButtonLabel: secondaryButtonLabel.trim() || "Open link",
      // The third link follows the same rule. Its panel only exists once it
      // has been opened, so an untouched campaign never creates one.
      thirdDestinationUrl: thirdDestinationUrl.trim() || "",
      thirdButtonLabel: thirdButtonLabel.trim() || "Open link",
      requireFollow: triggerType === "COMMENT" && requireFollow,
      followPromptMessage:
        triggerType === "COMMENT" && requireFollow
          ? followPromptMessage.trim()
          : "",
      followPromptButtonLabel: triggerType === "COMMENT" && requireFollow
        ? followPromptButtonLabel.trim() || "i'm following"
        : "",
      followUpEnabled: triggerType === "COMMENT" && followUpEnabled,
      followUpMessage:
        triggerType === "COMMENT" && followUpEnabled
          ? followUpMessage.trim()
          : "",
      isActive: activeValue,
    };

    try {
      const res =
        mode === "new"
          ? await fetch("/api/automations", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            })
          : await fetch(`/api/automations?id=${campaignId}`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            });
      const data = await res.json();
      if (data.success) {
        // The post we just assigned is now in use. Reflect it immediately so
        // the picker flags it on the next imported row — the fetch that builds
        // this map doesn't re-run while the builder stays mounted through the
        // import queue.
        if (triggerType === "COMMENT" && triggerScope === "specific" && postId) {
          const assignedPostId = postId;
          setUsedPosts((prev) => ({ ...prev, [assignedPostId]: payload.name }));
        }
        // Importing: advance to the next queued row instead of leaving.
        if (importQueue && importQueue.length > 1) {
          const remaining = importQueue.slice(1);
          try {
            window.localStorage.setItem(
              IMPORT_QUEUE_KEY,
              JSON.stringify(remaining)
            );
          } catch {
            // ignore
          }
          setImportQueue(remaining);
          prefillFromRow(remaining[0]);
          setSaving(false);
          if (typeof window !== "undefined") window.scrollTo({ top: 0 });
          return;
        }
        if (importQueue) {
          try {
            window.localStorage.removeItem(IMPORT_QUEUE_KEY);
            window.localStorage.removeItem(IMPORT_ACCOUNT_KEY);
          } catch {
            // ignore
          }
        }
        // refresh() busts the router cache so the list reflects the save
        // instead of landing on a stale (empty) campaigns page.
        router.push("/campaigns");
        router.refresh();
      } else {
        if (typeof data.conflictUrl === "string") {
          setConflictUrl(data.conflictUrl);
        }
        // Surface the specific field that failed validation instead of a
        // generic "Invalid input".
        const fieldErrors = data.details?.fieldErrors as
          | Record<string, string[]>
          | undefined;
        const firstField = fieldErrors && Object.keys(fieldErrors)[0];
        setError(
          firstField
            ? `${firstField}: ${fieldErrors[firstField][0]}`
            : data.error ?? "Failed to save campaign"
        );
        if (typeof window !== "undefined")
          window.scrollTo({ top: 0, behavior: "smooth" });
      }
    } catch {
      setError("Failed to save campaign");
    } finally {
      setSaving(false);
    }
  }

  // Skip the current imported row without saving a campaign for it, advancing
  // to the next one (or finishing the import if it was the last).
  function skipRow() {
    if (!importQueue) return;
    setError(null);
    if (importQueue.length > 1) {
      const remaining = importQueue.slice(1);
      try {
        window.localStorage.setItem(IMPORT_QUEUE_KEY, JSON.stringify(remaining));
      } catch {
        // ignore
      }
      setImportQueue(remaining);
      prefillFromRow(remaining[0]);
      if (typeof window !== "undefined") window.scrollTo({ top: 0 });
      return;
    }
    // Last row skipped — finish the import.
    try {
      window.localStorage.removeItem(IMPORT_QUEUE_KEY);
      window.localStorage.removeItem(IMPORT_ACCOUNT_KEY);
    } catch {
      // ignore
    }
    router.push("/campaigns");
    router.refresh();
  }

  if (loading) {
    return <div className="panel h-64 rounded" />;
  }

  if (notFound) {
    return (
      <div className="panel rounded p-8 text-center">
        <p className="text-sm text-muted">Campaign not found.</p>
        <button
          onClick={() => router.push("/campaigns")}
          className="mt-4 rounded border border-border px-4 py-2 text-sm text-muted hover:text-foreground"
        >
          Back to campaigns
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {importQueue && (
        <div className="rounded border border-accent/30 bg-accent/5 px-4 py-3 text-sm">
          <span className="font-medium text-foreground">
            Importing {importTotal - importQueue.length + 1} of {importTotal}.
          </span>{" "}
          <span className="text-muted">
            Fields are prefilled from your CSV. Pick the reel, edit anything, and
            save to load the next one — or Skip if you don&rsquo;t want this one.
          </span>
        </div>
      )}

      {/* Top bar */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          {mode === "edit" ? (
            <>
              <span className="truncate text-sm font-semibold text-foreground">
                {name || "Untitled campaign"}
              </span>
              <span
                className={`rounded px-2 py-0.5 text-xs font-semibold ${campaignStatusClass(
                  status.key
                )}`}
              >
                {status.label}
              </span>
            </>
          ) : (
            <span className="text-sm text-muted">New campaign</span>
          )}
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
          {importQueue && (
            <button
              type="button"
              onClick={skipRow}
              disabled={saving}
              className="rounded-lg border border-border px-4 py-2 text-sm font-medium text-muted hover:text-foreground disabled:opacity-50"
            >
              {importQueue.length > 1 ? "Skip" : "Skip & finish"}
            </button>
          )}
          {mode === "edit" &&
            (isActive ? (
              <button
                type="button"
                onClick={() => handleSubmit(false)}
                disabled={saving}
                className="rounded-lg border border-border px-4 py-2 text-sm font-medium text-muted hover:text-foreground disabled:opacity-50"
              >
                Pause
              </button>
            ) : (
              <button
                type="button"
                onClick={() => handleSubmit(true)}
                disabled={saving}
                className="rounded-lg border border-border px-4 py-2 text-sm font-medium text-muted hover:text-foreground disabled:opacity-50"
              >
                {isCatalogueScope ? "Validate for publication" : "Go Live"}
              </button>
              ))}
          {mode === "new" && (
            <button
              type="button"
              onClick={() => handleSubmit(false)}
              disabled={saving}
              className="rounded-lg border border-border px-4 py-2 text-sm font-medium text-muted hover:text-foreground disabled:opacity-50"
            >
              Save draft
            </button>
          )}
          <button
            type="button"
            onClick={() => handleSubmit(mode === "new" ? true : isActive)}
            disabled={saving}
            className="rounded-lg bg-accent px-5 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
          >
            {saving
              ? "Saving…"
              : mode === "new"
                ? isCatalogueScope ? "Validate for publication" : "Go Live"
                : isActive
                  ? "Save changes"
                  : "Save draft"}
          </button>
        </div>
      </div>

      <div className="grid gap-8 lg:grid-cols-[300px_1fr]">
      {/* Left: controls */}
      <div className="space-y-8">
        {error && (
          <div
            role="alert"
            className="rounded border border-error/20 bg-error/10 p-3 text-sm text-error"
          >
            {error}
            {conflictUrl && (
              <div className="mt-2">
                <Link
                  href={conflictUrl}
                  className="font-medium underline underline-offset-2"
                >
                  Open the conflicting campaign
                </Link>
              </div>
            )}
          </div>
        )}

        <div className="space-y-3">
          <label className="text-sm font-semibold text-foreground">
            Campaign name{" "}
            <span className="font-normal text-muted">(optional)</span>
          </label>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. YC referral"
            className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
            maxLength={100}
          />
          {accounts.length > 1 && (
            <div className="pt-2">
              <AccountSelect
                accounts={accounts}
                value={selectedAccountId}
                onChange={(id) => {
                  setSelectedAccountId(id);
                  setPostId(null);
                  setPostUrl(null);
                  setPostThumb(null);
                }}
                includeAll={false}
                label="Instagram account"
              />
            </div>
          )}
        </div>

        <Section title="Campaign trigger">
          <Radio
            checked={triggerType === "COMMENT"}
            onSelect={() => {
              setTriggerType("COMMENT");
              const matcher = nextMatcher(
                { matchMode, keywordText },
                { kind: "triggerType", triggerType: "COMMENT", from: triggerType },
                mode
              );
              setMatchMode(matcher.matchMode);
              setKeywordText(matcher.keywordText);
            }}
          >
            Comment on a post or reel
          </Radio>
          <Radio
            checked={triggerType === "INBOUND_DM"}
            onSelect={() => {
              setTriggerType("INBOUND_DM");
              const matcher = nextMatcher(
                { matchMode, keywordText },
                { kind: "triggerType", triggerType: "INBOUND_DM", from: triggerType },
                mode
              );
              setMatchMode(matcher.matchMode);
              setKeywordText(matcher.keywordText);
              setPreviewTab("dm");
            }}
          >
            Exact keyword sent by Instagram DM
          </Radio>
        </Section>

        {triggerType === "COMMENT" ? (
          <>
        <Section title="When someone comments on">
          <Radio
            checked={triggerScope === "specific"}
            onSelect={() => setTriggerScope("specific")}
          >
            a specific post or reel
          </Radio>
          {triggerScope === "specific" && (
            <div className="rounded-lg border border-border p-2">
              <PostPicker
                selectedPostId={postId}
                instagramAccountId={selectedAccountId}
                usedPostIds={usedPosts}
                onSelect={handlePostSelect}
              />
            </div>
          )}
          <Radio
            checked={triggerScope === "any"}
            onSelect={() => setTriggerScope("any")}
          >
            any post or reel
          </Radio>
          <Radio
            checked={triggerScope === "next"}
            onSelect={() => setTriggerScope("next")}
          >
            next post or reel
          </Radio>
          <Radio
            checked={triggerScope === "catalogue"}
            onSelect={() => setTriggerScope("catalogue")}
          >
            a future publication with a catalogue hashtag
          </Radio>
          {triggerScope === "catalogue" && (
            <div className="space-y-2 rounded-lg border border-border p-3">
              <label htmlFor="catalogue-tag" className="text-sm font-medium text-foreground">
                Catalogue hashtag
              </label>
              <input
                id="catalogue-tag"
                value={catnoTagInput}
                onChange={(e) => setCatnoTagInput(e.target.value)}
                placeholder="#ABC001"
                maxLength={51}
                className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
              />
              <p className="text-xs text-muted">
                Instagram cuts a hashtag at a dash, so LM-02 is published as
                #LM02.
              </p>
              <p className="text-xs text-muted">
                The hashtag printed on the release post (for example #ABC001).
                A campaign waits for the first feed post or reel published after
                you create this campaign whose caption carries this exact
                hashtag.
              </p>
              {catalogueDisplay && (
                <div className="flex flex-wrap items-center gap-2">
                  <code className="rounded bg-accent/10 px-2 py-1 text-sm font-semibold text-accent">
                    {catalogueDisplay}
                  </code>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(catalogueDisplay);
                        setCatnoCopied(true);
                        window.setTimeout(() => setCatnoCopied(false), 1500);
                      } catch {
                        // Clipboard access can be denied; the value stays
                        // visible and selectable.
                      }
                    }}
                    className="rounded border border-border px-2 py-1 text-xs font-medium text-muted hover:text-foreground"
                  >
                    {catnoCopied ? "Copied" : "Copy hashtag"}
                  </button>
                </div>
              )}
              {parsedCatalogueTag && !parsedCatalogueTag.ok && (
                <p className="text-xs text-error">{parsedCatalogueTag.message}</p>
              )}
              <p className="text-xs text-muted">
                Starting from a shop product?{" "}
                <Link
                  href="/campaigns/assistant"
                  className="underline hover:text-foreground"
                >
                  Prepare the campaign from a product
                </Link>{" "}
                and it fills the copy, the link and this hashtag for you.
              </p>
              {!trackedDestinationUrl.trim() && (
                <p className="text-xs text-amber-400">
                  A destination link is required for this scope, even when you
                  save it as a draft.
                </p>
              )}
            </div>
          )}
        </Section>

        <Section title="And this comment has">
          <Radio
            checked={matchMode === "any"}
            onSelect={() => setMatchMode("any")}
          >
            any word
          </Radio>
          <Radio
            checked={matchMode === "specific"}
            onSelect={() => setMatchMode("specific")}
          >
            a specific word or words
          </Radio>
          {matchMode === "specific" && (
            <div className="space-y-1">
              <input
                value={keywordText}
                onChange={(e) => setKeywordText(e.target.value)}
                placeholder="Enter a word or multiple"
                className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
              />
              <p className="text-xs text-muted">
                Use commas to separate words.
              </p>
            </div>
          )}
          <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
            <span className="text-sm text-foreground">
              reply to their comments under the post
            </span>
            <Toggle
              on={publicReplyEnabled}
              onToggle={() => setPublicReplyEnabled(!publicReplyEnabled)}
            />
          </div>
          {publicReplyEnabled && (
            <div className="space-y-2">
              {publicReplyMessages.map((msg, i) => (
                <div key={i} className="flex items-center gap-2">
                  <input
                    value={msg}
                    onChange={(e) =>
                      setPublicReplyMessages((prev) =>
                        prev.map((m, idx) => (idx === i ? e.target.value : m))
                      )
                    }
                    placeholder="Sent you a DM! 📩"
                    maxLength={1000}
                    className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
                  />
                  {publicReplyMessages.length > 1 && (
                    <button
                      type="button"
                      onClick={() =>
                        setPublicReplyMessages((prev) =>
                          prev.filter((_, idx) => idx !== i)
                        )
                      }
                      className="shrink-0 px-2 text-muted hover:text-error"
                      aria-label="Remove reply"
                    >
                      ✕
                    </button>
                  )}
                </div>
              ))}
              {publicReplyMessages.length < 10 && (
                <button
                  type="button"
                  onClick={() =>
                    setPublicReplyMessages((prev) => [...prev, ""])
                  }
                  className="text-xs font-medium text-accent hover:underline"
                >
                  + Add another reply
                </button>
              )}
              <p className="text-xs text-muted">
                One is picked at random each time, so replies don&apos;t look
                identical.
              </p>
            </div>
          )}
        </Section>
          </>
        ) : (
          <Section title="When someone sends this DM keyword">
            <div className="space-y-1">
              <label htmlFor="inbound-dm-keyword" className="sr-only">
                Exact inbound DM keyword
              </label>
              <input
                id="inbound-dm-keyword"
                value={keywordText}
                onChange={(e) => setKeywordText(e.target.value)}
                placeholder="MB059"
                className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
              />
              <p className="text-xs text-muted">
                Exact tokens only. Case, one leading #, and a final . ! ? are
                ignored. Normal messages are never auto-replied to.
              </p>
            </div>
          </Section>
        )}

        {triggerType === "COMMENT" && (
        <Section title="They will get">
          <div className="rounded-lg border border-border p-3">
            <div className="flex items-center justify-between">
              <span className="text-sm text-foreground">an opening DM</span>
              <Toggle
                on={openingDmEnabled}
                onToggle={() => setOpeningDmEnabled(!openingDmEnabled)}
              />
            </div>
            {openingDmEnabled && (
              <div className="mt-3 space-y-2">
                <textarea
                  value={openingDmMessage}
                  onChange={(e) => setOpeningDmMessage(e.target.value)}
                  placeholder="Hey there! I'm so happy you're here 😊"
                  rows={3}
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none resize-none"
                  maxLength={1000}
                />
                <input
                  value={openingDmButtonLabel}
                  onChange={(e) => setOpeningDmButtonLabel(e.target.value)}
                  placeholder="Send me the link"
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
                  maxLength={20}
                />
              </div>
            )}
          </div>
          <div className="mt-3 rounded-lg border border-border p-3">
            <div className="flex items-center justify-between">
              <span className="text-sm text-foreground">
                a follow requirement first
              </span>
              <Toggle
                on={requireFollow}
                onToggle={() => setRequireFollow(!requireFollow)}
              />
            </div>
            {requireFollow && (
              <div className="mt-3 space-y-2">
                <textarea
                  value={followPromptMessage}
                  onChange={(e) => setFollowPromptMessage(e.target.value)}
                  placeholder="quick favor before i send your link. i don't make any money from this, it's free. if you want to support me, just don't unfollow after, and star the repo on github if it helps you. tap the button once you're following and i'll send it over"
                  rows={3}
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none resize-none"
                  maxLength={1000}
                />
                <input
                  value={followPromptButtonLabel}
                  onChange={(e) => setFollowPromptButtonLabel(e.target.value)}
                  placeholder="i'm following"
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
                  maxLength={20}
                />
                <p className="text-xs text-muted">
                  We send the link only after they tap the button and Instagram
                  confirms the follow. If it can&apos;t be verified, we send it
                  anyway.
                </p>
              </div>
            )}
          </div>
        </Section>
        )}

        <Section title="And then, they will get">
          <div className="rounded-lg border border-border p-3 space-y-2">
            <span className="text-sm text-foreground">a DM with a link</span>
            <textarea
              value={dmMessage}
              onChange={(e) => setDmMessage(e.target.value)}
              placeholder="Write a message"
              rows={3}
              className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none resize-none"
              maxLength={1000}
            />
            {linkOpen || isCatalogueScope ? (
              <div className="space-y-2">
                {isCatalogueScope && <label htmlFor="catalogue-destination" className="text-sm text-foreground">Destination link</label>}
                <input
                  id="catalogue-destination"
                  value={trackedDestinationUrl}
                  onChange={(e) => setTrackedDestinationUrl(e.target.value)}
                  onBlur={ensureLinkToken}
                  placeholder="https://yourlink.com/offer"
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
                />
                <input
                  value={linkButtonLabel}
                  onChange={(e) => setLinkButtonLabel(e.target.value)}
                  placeholder="Button label (e.g. Open link)"
                  maxLength={20}
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
                />
                {secondLinkOpen ? (
                  <div className="space-y-2 border-t border-border pt-2">
                    <input
                      value={secondaryDestinationUrl}
                      onChange={(e) => setSecondaryDestinationUrl(e.target.value)}
                      placeholder="https://yourlink.com/second"
                      className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
                    />
                    <input
                      value={secondaryButtonLabel}
                      onChange={(e) => setSecondaryButtonLabel(e.target.value)}
                      placeholder="Second button label"
                      maxLength={20}
                      className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setSecondLinkOpen(true)}
                    className="w-full rounded-lg border border-border py-2 text-sm text-muted hover:text-foreground"
                  >
                    + Add A Second Link
                  </button>
                )}
                {/* The third link keeps its own panel: a campaign can carry one
                    without a second (the API only ever needs a destination). */}
                {thirdLinkOpen ? (
                  <div className="space-y-2 border-t border-border pt-2">
                    <input
                      value={thirdDestinationUrl}
                      onChange={(e) => setThirdDestinationUrl(e.target.value)}
                      placeholder="https://yourlink.com/third"
                      className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
                    />
                    <input
                      value={thirdButtonLabel}
                      onChange={(e) => setThirdButtonLabel(e.target.value)}
                      placeholder="Third button label"
                      maxLength={20}
                      className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none"
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setThirdLinkOpen(true)}
                    className="w-full rounded-lg border border-border py-2 text-sm text-muted hover:text-foreground"
                  >
                    + Add A Third Link
                  </button>
                )}
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setLinkOpen(true)}
                className="w-full rounded-lg border border-border py-2 text-sm text-muted hover:text-foreground"
              >
                + Add A Link
              </button>
            )}
            <p className="text-xs text-muted">
              {"{link}"} inserts the tracked link; {"{username}"} personalizes.
            </p>
          </div>
          {triggerType === "COMMENT" && (
          <div className="mt-3 rounded-lg border border-border p-3">
            <div className="flex items-center justify-between">
              <span className="text-sm text-foreground">
                a follow-up thank-you message
              </span>
              <Toggle
                on={followUpEnabled}
                onToggle={() => setFollowUpEnabled(!followUpEnabled)}
              />
            </div>
            {followUpEnabled && (
              <div className="mt-3 space-y-2">
                <textarea
                  value={followUpMessage}
                  onChange={(e) => setFollowUpMessage(e.target.value)}
                  placeholder="Btw just wanted to say thanks for following me, I appreciate the support 🙌"
                  rows={3}
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none resize-none"
                  maxLength={1000}
                />
                <p className="text-xs text-muted">
                  Sent right after the link, once they&apos;ve tapped through.
                  {" {username}"} personalizes it.
                </p>
              </div>
            )}
          </div>
          )}
        </Section>
      </div>

      {/* Right: preview */}
      <div>
        <p className="mb-4 text-sm text-muted">Preview</p>
        <div className="flex justify-center lg:sticky lg:top-6 lg:block">
          <CampaignPreview
            tab={previewTab}
            onTabChange={setPreviewTab}
            triggerType={triggerType}
            inboundKeyword={keywords[0] ?? ""}
            username={username}
            avatarUrl={avatarUrl}
            postThumb={postThumb}
            caption={postCaption}
            sampleComment={keywords[0] ?? ""}
            publicReplyEnabled={triggerType === "COMMENT" && publicReplyEnabled}
            publicReplyMessage={publicReplyMessages.find((m) => m.trim()) ?? ""}
            openingDmEnabled={triggerType === "COMMENT" && openingDmEnabled}
            openingDmMessage={openingDmMessage}
            openingDmButtonLabel={openingDmButtonLabel}
            revealMessage={dmMessage}
            hasLink={Boolean(trackedDestinationUrl.trim())}
            linkButtonLabel={linkButtonLabel || "Open link"}
            hasSecondLink={
              secondLinkOpen && Boolean(secondaryDestinationUrl.trim())
            }
            secondLinkButtonLabel={secondaryButtonLabel || "Open link"}
            hasThirdLink={thirdLinkOpen && Boolean(thirdDestinationUrl.trim())}
            thirdLinkButtonLabel={thirdButtonLabel || "Open link"}
            requireFollow={triggerType === "COMMENT" && requireFollow}
            followPromptMessage={followPromptMessage}
            followPromptButtonLabel={followPromptButtonLabel || "i'm following"}
            followUpEnabled={triggerType === "COMMENT" && followUpEnabled}
            followUpMessage={followUpMessage}
          />
        </div>
      </div>
      </div>
    </div>
  );
}
