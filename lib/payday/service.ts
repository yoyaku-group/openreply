import { createHash } from "node:crypto";
import { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { getConversationForUser, getConversationMessagesPage } from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { decryptSavText } from "@/lib/sav/security";
import {
  isCustomerEvidence,
  paydayCampaigns,
  suggestOutcome,
  type PaydayOutcome,
  type QueueContact,
  type ReviewDetail,
  type ReviewMessage,
} from "./queue";
import { QueueError, type Snapshot } from "./snapshot";

export type ReviewAccount = {
  id: string;
  workspaceId: string;
  instagramId: string;
  accessToken: string;
};
const memberWhere = (account: ReviewAccount, recipientId?: string) => ({
  workspaceId: account.workspaceId,
  instagramAccountId: account.id,
  status: "SENT" as const,
  dmSentAt: { not: null },
  commenterId: recipientId,
  OR: paydayCampaigns.map(({ automationId, mediaId }) => ({ automationId, mediaId })),
});

function inSnapshot(snapshot: Snapshot, recipientId: string) {
  return snapshot.cohort.has(recipientId) && !snapshot.internalTest.has(recipientId);
}

export async function listQueue(account: ReviewAccount, snapshot: Snapshot, recipientId?: string) {
  const [logs, reviews] = await Promise.all([
    prisma.dmLog.findMany({
      where: memberWhere(account, recipientId),
      orderBy: [{ dmSentAt: "desc" }, { id: "asc" }],
      select: {
        commenterId: true,
        commenterName: true,
        commentId: true,
        mediaId: true,
        dmSentAt: true,
      },
    }),
    prisma.paydayReservationReview.findMany({
      where: { workspaceId: account.workspaceId, instagramAccountId: account.id, recipientId },
      orderBy: { version: "desc" },
      select: { recipientId: true, outcome: true, version: true },
    }),
  ]);
  const contacts = new Map<string, QueueContact>();
  for (const log of logs) {
    if (
      !log.dmSentAt ||
      !log.mediaId ||
      !/^\d+$/.test(log.commentId) ||
      !inSnapshot(snapshot, log.commenterId)
    )
      continue;
    const uid = log.commenterId;
    let contact = contacts.get(uid);
    if (!contact) {
      contact = {
        recipientId: uid,
        username: log.commenterName,
        posts: [],
        initialSentAt: log.dmSentAt.toISOString(),
        accepted: snapshot.accepted.has(uid),
        uncertain: snapshot.uncertain.has(uid),
        priority: snapshot.priority.has(uid),
        outcome: "PENDING",
        version: 0,
      };
      contacts.set(uid, contact);
    }
    contact.initialSentAt =
      contact.initialSentAt < log.dmSentAt.toISOString()
        ? contact.initialSentAt
        : log.dmSentAt.toISOString();
    if (!contact.posts.includes(log.mediaId))
      contact.posts = [...contact.posts, log.mediaId].sort();
  }
  for (const review of reviews) {
    const row = contacts.get(review.recipientId);
    if (row && review.version > row.version) {
      row.outcome = review.outcome as PaydayOutcome;
      row.version = review.version;
    }
  }
  return [...contacts.values()].sort(
    (a, b) =>
      Number(b.priority) - Number(a.priority) ||
      (a.username ?? a.recipientId).localeCompare(b.username ?? b.recipientId) ||
      a.recipientId.localeCompare(b.recipientId),
  );
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function getReview(
  account: ReviewAccount,
  snapshot: Snapshot,
  uid: string,
  pages: number,
) {
  const [contact] = await listQueue(account, snapshot, uid);
  if (!contact) throw new QueueError(404, "Contact is outside this PAYDAY queue.");
  const where = {
    workspaceId: account.workspaceId,
    instagramAccountId: account.id,
    senderInstagramId: uid,
  };
  const [local, fence, latestReview] = await Promise.all([
    prisma.savTransportItem.findMany({
      where,
      orderBy: { receivedAt: "desc" },
      take: 100,
      select: { metaMessageId: true, messageCiphertext: true, receivedAt: true },
    }),
    prisma.savConversationFence.findUnique({
      where: {
        instagramAccountId_senderInstagramId: {
          instagramAccountId: account.id,
          senderInstagramId: uid,
        },
      },
      select: { revision: true },
    }),
    prisma.paydayReservationReview.findFirst({
      where: { workspaceId: account.workspaceId, instagramAccountId: account.id, recipientId: uid },
      orderBy: { version: "desc" },
      select: { version: true, evidenceKind: true, evidenceId: true, createdAt: true },
    }),
  ]);
  if (contact.version !== (latestReview?.version ?? 0))
    throw new QueueError(409, "The review changed. Refresh the contact.");
  const messages = new Map<string, ReviewMessage>();
  for (const item of local) {
    messages.set(item.metaMessageId, {
      id: item.metaMessageId,
      text: decryptSavText(item.messageCiphertext),
      at: item.receivedAt.toISOString(),
      direction: "customer",
    });
  }
  let history: ReviewDetail["history"] = "unavailable";
  let conversationId: string | null = null;
  let more = false;
  try {
    const token = decryptToken(account.accessToken);
    const conversation = await getConversationForUser(token, account.instagramId, uid);
    if (conversation) {
      conversationId = conversation.id;
      let cursor: string | null = null;
      const cursors = new Set<string>();
      let truncated = false;
      for (let i = 0; i < pages; i++) {
        const page = await getConversationMessagesPage(token, conversation.id, cursor);
        for (const message of page.data) {
          if (!message.id) continue;
          const direction =
            message.from?.id === uid
              ? "customer"
              : message.from?.id === account.instagramId
                ? "store"
                : "unknown";
          if (direction === "unknown" && messages.has(message.id)) continue;
          messages.set(message.id, {
            id: message.id,
            text: message.message ?? messages.get(message.id)?.text ?? "",
            at: message.created_time ?? null,
            direction,
          });
        }
        cursor = page.nextCursor;
        more = !!cursor;
        if (page.partial || (cursor && cursors.has(cursor))) {
          truncated = true;
          more = false;
          break;
        }
        if (!cursor) break;
        cursors.add(cursor);
      }
      history = more || truncated ? "partial" : "verified";
    } else {
      history = "not_found";
    }
  } catch {
    // The local SAV records remain available. A provider failure never proves unreachability.
    history = "unavailable";
  }
  const sorted = [...messages.values()].sort(
    (a, b) =>
      (Date.parse(a.at ?? "") || 0) - (Date.parse(b.at ?? "") || 0) || a.id.localeCompare(b.id),
  );
  const inbound = sorted.filter((m) => m.direction === "customer");
  const latest = inbound.at(-1);
  const lastIncomingAt = latest?.at ? Date.parse(latest.at) : 0;
  const unreachableProven =
    snapshot.unreachable.has(uid) &&
    lastIncomingAt <= Date.parse(snapshot.capturedAt) &&
    lastIncomingAt <= Date.now() - 24 * 60 * 60 * 1000;
  const review = latestReview
    ? {
        kind: latestReview.evidenceKind,
        evidenceId: latestReview.evidenceId,
        createdAt: latestReview.createdAt.toISOString(),
      }
    : null;
  const revision = hash([
    contact,
    fence?.revision ?? 0,
    conversationId,
    history,
    more,
    unreachableProven,
    sorted.map((m) => [m.id, m.at, m.direction, hash(m.text)]),
  ]);
  const detail: ReviewDetail = {
    contact,
    messages: sorted,
    conversationId,
    history,
    more,
    revision,
    suggested:
      isCustomerEvidence(latest, contact.initialSentAt) &&
      (contact.accepted || /pay\s?day/i.test(latest?.text ?? ""))
        ? suggestOutcome(latest)
        : "PENDING",
    unreachableProven,
    review,
  };
  return { detail, fenceRevision: fence?.revision ?? 0 };
}

export async function recordReview(
  account: ReviewAccount,
  snapshot: Snapshot,
  actorId: string,
  input: {
    recipientId: string;
    revision: string;
    pages: number;
    outcome: PaydayOutcome;
    evidenceId?: string;
  },
) {
  const { detail, fenceRevision } = await getReview(
    account,
    snapshot,
    input.recipientId,
    input.pages,
  );
  if (detail.revision !== input.revision)
    throw new QueueError(409, "Conversation or review changed. Read the updated thread.");
  let evidenceKind = "operator_pending";
  let evidenceId: string | null = null;
  if (input.outcome === "UNREACHABLE") {
    if (!detail.unreachableProven)
      throw new QueueError(422, "Verified reachability evidence is required.");
    evidenceKind = "reachability_snapshot";
    evidenceId = snapshot.capturedAt;
  } else if (input.outcome !== "PENDING") {
    const message = detail.messages.find((m) => m.id === input.evidenceId);
    if (!isCustomerEvidence(message, detail.contact.initialSentAt) || !message)
      throw new QueueError(422, "Select an explicit written customer reply.");
    if (!detail.conversationId || !["verified", "partial"].includes(detail.history))
      throw new QueueError(
        409,
        "Live conversation context could not be verified. Keep this review pending.",
      );
    evidenceKind = "instagram_inbound";
    evidenceId = message.id;
  }
  const { recipientId, outcome } = input;
  try {
    return await prisma.$transaction(
      async (tx) => {
        const current = await tx.savConversationFence.findUnique({
          where: {
            instagramAccountId_senderInstagramId: {
              instagramAccountId: account.id,
              senderInstagramId: recipientId,
            },
          },
          select: { revision: true },
        });
        if ((current?.revision ?? 0) !== fenceRevision)
          throw new QueueError(409, "A new message arrived. Refresh the contact.");
        return tx.paydayReservationReview.create({
          data: {
            workspaceId: account.workspaceId,
            instagramAccountId: account.id,
            recipientId,
            version: detail.contact.version + 1,
            outcome,
            evidenceKind,
            evidenceId,
            actorId,
            reviewRevision: input.revision,
          },
          select: { version: true, outcome: true },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      ["P2002", "P2034"].includes(error.code)
    )
      throw new QueueError(409, "Another review was recorded. Refresh the contact.");
    throw error;
  }
}
