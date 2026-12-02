import { Worker, type Job } from "bullmq";
import {
  getDMQueue,
  getRedisConnection,
  INBOUND_MESSAGE_JOB_NAME,
  POSTBACK_JOB_NAME,
  type DmQueueJob,
  type ProcessCommentJob,
  type ProcessInboundMessageJob,
  type ProcessPostbackJob,
} from "./client";
import { prisma } from "@/lib/db/client";
import { Prisma } from "@/app/generated/prisma/client";
import {
  recordPrivateReplyCapability,
  recordPrivateReplyBlocked,
} from "@/lib/meta/capabilities";
import {
  MetaApiError,
  PermissionError,
  getUserFollowStatus,
  sendCommentReply,
  sendDirectMessage,
  sendDirectMessageWithButton,
  sendDirectMessageWithLinkButton,
  sendPrivateReply,
  sendPrivateReplyWithButton,
  sendPrivateReplyWithLinkButton,
} from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { matchKeywords } from "@/lib/utils/keyword-matcher";
import { matchInboundDmAutomations } from "@/lib/automations/inbound-dm";
import {
  MAX_LINK_POSITIONS,
  orderTrackedLinks,
  resolveLinkSlots,
} from "@/lib/automations/links";
import { bindPendingAutomationsForMedia } from "@/lib/release-sync/attach-pending-automations";
import { ingestSavInboundEvent } from "@/lib/sav/service";
import { reserveDMSlot } from "@/lib/utils/rate-limiter";
import {
  releaseWorkspaceDMReservation,
  reserveWorkspaceDMSend,
} from "@/lib/billing/usage";
import { recordWorkerAlert } from "@/lib/ops/worker-health";
import {
  buildTrackedUrl,
  renderMessageWithTracking,
  renderMessageWithoutLink,
} from "@/lib/tracking/message";
import { withAutomationDelivery, type DeliverySnapshot } from "@/lib/automations/delivery-guard";
import { tracePipeline } from "@/lib/observability/pipeline-trace";

const BACKOFF_DELAYS = [5 * 60 * 1000, 15 * 60 * 1000, 45 * 60 * 1000];
const INBOUND_CLAIM_LEASE_MS = 2 * 60 * 1000;

function formatError(error: unknown): string {
  if (error instanceof MetaApiError) {
    return `Meta API Error ${error.code}: ${error.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "Unknown error";
}

function canFallbackFromButtonTemplate(error: unknown): boolean {
  // A Meta API rejection means the template was not accepted, so a plain-text
  // retry is safe. A transport/network error has an unknown delivery outcome;
  // trying a second format could send the campaign twice.
  return error instanceof MetaApiError;
}

type WorkerTrackedLink = {
  id: string;
  slug: string;
  label: string | null;
  destinationUrl: string;
  position?: number | null;
  createdAt: Date | string;
};

/**
 * Build the tappable link buttons for a DM, in button order: primary,
 * secondary, third. The primary uses the campaign's `linkButtonLabel`; each
 * additional link uses its own stored `label`. Capped at Meta's 3-button limit
 * for a button template.
 */
function buildLinkButtons(
  trackedLinks: WorkerTrackedLink[],
  primaryLabel: string | null,
  dmLogId?: string | null
): { title: string; url: string }[] {
  // Which link is the primary comes from its SLOT, never from its rank in this
  // array: a campaign can carry a third link without a second one, and the
  // first button sent would then not be slot 0. Reading position 0 keeps the
  // campaign's own `linkButtonLabel` on the primary and every other button on
  // the title it stores.
  const slots = resolveLinkSlots(trackedLinks);
  const primary = slots.get(0);
  return orderTrackedLinks(trackedLinks)
    .slice(0, MAX_LINK_POSITIONS)
    .map((link) => ({
      url: buildTrackedUrl(link.slug, undefined, dmLogId),
      title:
        (primary && link === primary ? primaryLabel : null) ||
        link.label ||
        "Open link",
    }));
}

/**
 * Fallback text when Meta rejects the button template: render the primary link
 * inline, then append any extra tracked URLs on their own lines so no link is
 * lost.
 */
function buildInlineLinkFallback(
  message: string,
  commenterName: string | null | undefined,
  trackedLinks: WorkerTrackedLink[],
  bodyText: string,
  dmLogId?: string | null
): string {
  const ordered = orderTrackedLinks(trackedLinks);
  let base =
    renderMessageWithTracking({ message, commenterName, trackedLinks: ordered }) ||
    bodyText;
  const primaryUrl = ordered[0]
    ? buildTrackedUrl(ordered[0].slug, undefined, dmLogId)
    : null;
  if (primaryUrl && !base.includes(primaryUrl)) {
    base = `${base}\n${primaryUrl}`;
  }
  const extraUrls = ordered.slice(1).map((link) => buildTrackedUrl(link.slug, undefined, dmLogId));
  return extraUrls.length > 0 ? `${base}\n${extraUrls.join("\n")}` : base;
}

type DirectDeliveryAutomation = DeliverySnapshot & {
  dmMessage: string;
  linkButtonLabel: string | null;
  trackedLinks: WorkerTrackedLink[];
  instagramAccount: { instagramId: string };
};

/** Shared direct-message delivery for postbacks and inbound keyword jobs. */
async function sendDirectCampaignDelivery(input: {
  accessToken: string;
  automation: DirectDeliveryAutomation;
  userId: string;
  commenterName: string | null | undefined;
  context: string;
  dmLogId?: string | null;
}) {
  const { accessToken, automation, userId, commenterName, context, dmLogId = null } = input;
  if (automation.trackedLinks.length > 0) {
    const bodyText =
      renderMessageWithoutLink({
        message: automation.dmMessage,
        commenterName,
      }) || "Here's your link:";
    const buttons = buildLinkButtons(
      automation.trackedLinks,
      automation.linkButtonLabel,
      dmLogId
    );

    try {
      await withAutomationDelivery(automation, () => sendDirectMessageWithLinkButton(
        accessToken,
        automation.instagramAccount.instagramId,
        userId,
        bodyText,
        buttons
      ));
    } catch (buttonError) {
      if (!canFallbackFromButtonTemplate(buttonError)) throw buttonError;
      console.log(
        `[DM Worker] Button template rejected in ${context}, falling back to inline link:`,
        formatError(buttonError)
      );
      await withAutomationDelivery(automation, () => sendDirectMessage(
        accessToken,
        automation.instagramAccount.instagramId,
        userId,
        buildInlineLinkFallback(
          automation.dmMessage,
          commenterName,
          automation.trackedLinks,
          bodyText,
          dmLogId
        )
      ));
    }
    return;
  }

  await withAutomationDelivery(automation, () => sendDirectMessage(
    accessToken,
    automation.instagramAccount.instagramId,
    userId,
    renderMessageWithTracking({
      message: automation.dmMessage,
      commenterName,
      trackedLinks: automation.trackedLinks,
    })
  ));
}

// Safety net for the P1-2b PENDING->SENDING claim: any uncaught failure between
// the claim and a terminal status MUST revert the row, or the commenter is
// permanently blocked on this media — SENDING is in the reserved set of the
// partial unique index DmLog_reservation_unique, so a stuck SENDING makes every
// later comment from that commenter hit P2002 and be silently SKIPPED_DEDUP
// forever. Scoped to status='SENDING' via updateMany, so it's a no-op when a
// nearer handler already moved the row to a terminal state (FAILED, SKIPPED_*).
async function revertSendingClaim(
  automationId: string,
  commentId: string,
  error: unknown
): Promise<void> {
  await prisma.dmLog.updateMany({
    where: { automationId, commentId, status: "SENDING" },
    data: { status: "FAILED", errorMessage: formatError(error) },
  });
}

async function findCommentAutomations(
  instagramAccountId: string,
  mediaId: string
) {
  return prisma.automation.findMany({
    where: {
      // Match campaigns bound to this specific post, plus any-post campaigns.
      OR: [{ postId: mediaId }, { matchAnyPost: true }],
      triggerType: "COMMENT",
      isActive: true,
      instagramAccount: {
        instagramId: instagramAccountId,
      },
    },
    include: {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        select: {
          id: true,
          slug: true,
          label: true,
          destinationUrl: true,
          position: true,
          createdAt: true,
        },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: { createdAt: "asc" },
  });
}

async function processComment(job: Job<ProcessCommentJob>): Promise<void> {
  const {
    instagramAccountId,
    commentId,
    commentText,
    commenterId,
    commenterName,
    mediaId,
    adId,
    adTitle,
  } = job.data;
  const requeueAttempt = job.data.requeueAttempt ?? 0;

  let automations = await findCommentAutomations(instagramAccountId, mediaId);

  // Just-in-time bind: the post may have just been published under a "next
  // post or reel" campaign that the poll has not attached yet (Instagram sends
  // no new-media webhook). Try even when an any-post campaign already matched:
  // otherwise the first eligible comment would be consumed before the new
  // catalogue-specific campaign could bind, and it would miss the comment.
  try {
    const bound = await bindPendingAutomationsForMedia({
      instagramAccountId,
      mediaId,
    });
    if (bound > 0) {
      automations = await findCommentAutomations(instagramAccountId, mediaId);
    }
  } catch (error) {
    console.error(
      "[DM Worker] Just-in-time next post or reel binding failed:",
      error instanceof Error ? error.message : "Unknown error"
    );
  }

  if (automations.length === 0) {
    const account = await prisma.instagramAccount.findUnique({
      where: { instagramId: instagramAccountId },
      select: { workspaceId: true },
    });
    await tracePipeline({
      source: "WORKER",
      workspaceId: account?.workspaceId ?? null,
      message: "Comment processed: no active campaign for this post",
      payload: { commentId, mediaId, instagramAccountId },
    });
    return;
  }

  let matchedAnyCampaign = false;
  for (const automation of automations) {
    // "Any word" campaigns fire on every comment; otherwise require a keyword hit.
    const matchResult = automation.matchAnyWord
      ? { matched: true, matchedKeyword: null }
      : matchKeywords(
          commentText,
          automation.keywords,
          automation.wholeWordMatch
        );

    if (!matchResult.matched) {
      continue;
    }
    matchedAnyCampaign = true;

    const existingLog = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId,
        },
      },
    });

    const alreadyDmd = existingLog?.status === "SENT";
    const alreadyPublicReplied = Boolean(existingLog?.publicReplySentAt);
    const needsDm = !alreadyDmd;

    // Skip only when there is genuinely nothing left to do. A comment whose DM
    // already sent but whose public reply never posted (e.g. it hit a rate
    // limit) must still come back so the public reply can be retried.
    if (existingLog?.status === "SKIPPED_PLAN_LIMIT") continue;
    if (alreadyDmd && (alreadyPublicReplied || !automation.publicReplyEnabled)) {
      continue;
    }

    // Per-user/media idempotence: a commenter only triggers a DM on their FIRST
    // comment under a post (Instagram/ManyChat trigger semantics). If this
    // person was already DM'd for this automation+media via an earlier comment,
    // record this new comment as a dedup skip and never DM them twice per post.
    // Only fires for a genuinely new comment (existingLog handles same-comment
    // reprocessing above).
    //
    // This read-then-act check is a cheap fast-path for the common (sequential)
    // case. The race-proof guarantee is the atomic PENDING->SENDING claim below
    // (before the send), enforced by the partial unique index
    // `DmLog_reservation_unique` on (automationId, mediaId, commenterId) WHERE
    // status IN ('SENDING','SENT') — see the claim block further down.
    if (!existingLog) {
      const priorTrigger = await prisma.dmLog.findFirst({
        where: {
          automationId: automation.id,
          mediaId,
          commenterId,
          status: "SENT",
        },
        select: { id: true },
      });
      if (priorTrigger) {
        await prisma.dmLog.create({
          data: {
            workspaceId: automation.workspaceId,
            automationId: automation.id,
            instagramAccountId: automation.instagramAccountId,
            commenterId,
            commenterName,
            commentText,
            commentId,
            mediaId,
            adId: adId ?? null,
            adTitle: adTitle ?? null,
            matchedKeyword: matchResult.matchedKeyword,
            status: "SKIPPED_DEDUP",
          },
        });
        continue;
      }
    }

    if (!automation.instagramAccount.accessToken) {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        create: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          mediaId,
          adId: adId ?? null,
          adTitle: adTitle ?? null,
          matchedKeyword: matchResult.matchedKeyword,
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
        update: {
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
      });
      continue;
    }

    let accessToken: string;
    try {
      accessToken = decryptToken(automation.instagramAccount.accessToken);
    } catch {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        create: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          mediaId,
          adId: adId ?? null,
          adTitle: adTitle ?? null,
          matchedKeyword: matchResult.matchedKeyword,
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
        update: {
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
      });
      continue;
    }

    // Ensure a log row exists before the public reply leg (which updates it).
    // Only (re)set PENDING when the DM will actually be attempted, so a prior
    // SENT is never clobbered while we come back just to retry the public reply.
    if (!existingLog) {
      await prisma.dmLog.create({
        data: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          mediaId,
          adId: adId ?? null,
          adTitle: adTitle ?? null,
          matchedKeyword: matchResult.matchedKeyword,
          status: "PENDING",
          attempts: job.attemptsMade + 1,
        },
      });
    } else if (needsDm) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: { automationId: automation.id, commentId },
        },
        data: {
          status: "PENDING",
          attempts: job.attemptsMade + 1,
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: null,
          // Only ever enrich: a retry caught by polling carries no ad context
          // and must not erase what the original webhook recorded.
          ...(adId ? { adId } : {}),
          ...(adTitle ? { adTitle } : {}),
        },
      });
    }

    // Public reply leg — decoupled from the DM and posted first so a DM failure
    // (e.g. a non-follower whose messaging is restricted) never suppresses it.
    // Idempotent across retries via publicReplySentAt.
    const replyPool =
      automation.publicReplyMessages.length > 0
        ? automation.publicReplyMessages
        : automation.publicReplyMessage
          ? [automation.publicReplyMessage]
          : [];
    if (
      automation.publicReplyEnabled &&
      replyPool.length > 0 &&
      !existingLog?.publicReplySentAt
    ) {
      try {
        const chosen = replyPool[Math.floor(Math.random() * replyPool.length)];
        const publicReply = renderMessageWithTracking({
          message: chosen,
          commenterName,
          trackedLinks: automation.trackedLinks,
        });
        await withAutomationDelivery(automation, () => sendCommentReply(accessToken, commentId, publicReply));
        await prisma.dmLog.update({
          where: {
            automationId_commentId: { automationId: automation.id, commentId },
          },
          data: { publicReplySentAt: new Date(), publicReplyError: null },
        });
      } catch (error) {
        console.error(
          "[DM Worker] Public comment reply failed:",
          formatError(error)
        );
        await prisma.dmLog
          .update({
            where: {
              automationId_commentId: { automationId: automation.id, commentId },
            },
            data: { publicReplyError: formatError(error) },
          })
          .catch(() => {});
      }
    }

    // DM already sent on an earlier pass; the public reply retry above was all
    // this run needed. Don't re-send the DM.
    if (!needsDm) continue;

    // Atomic per-user/media claim (P1-2b) — the race-proof backstop to the
    // read-then-act pre-filter above. Transition this row PENDING -> SENDING,
    // guarded by the partial unique index `DmLog_reservation_unique` on
    // (automationId, mediaId, commenterId) WHERE status IN ('SENDING','SENT').
    // If a concurrent comment from the same commenter on the same post already
    // holds the live reservation, this UPDATE raises P2002: we mark the row
    // SKIPPED_DEDUP and skip the send entirely. Placed after the public-reply
    // leg and before any budget reservation so a losing comment costs no quota.
    // (mediaId NULL — inbound-DM / legacy rows — never collides: NULLs are
    // distinct in a Postgres unique index, so those flows are unaffected.)
    try {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: { automationId: automation.id, commentId },
        },
        data: { status: "SENDING" },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        await prisma.dmLog.update({
          where: {
            automationId_commentId: { automationId: automation.id, commentId },
          },
          data: {
            status: "SKIPPED_DEDUP",
            errorMessage:
              "Commenter already has a live DM reservation for this post (concurrent trigger)",
          },
        });
        continue;
      }
      throw error;
    }

    let usage: Awaited<ReturnType<typeof reserveWorkspaceDMSend>>;
    try {
      usage = await reserveWorkspaceDMSend(automation.workspaceId);
    } catch (error) {
      // Guard the SENDING claim: reserveWorkspaceDMSend throwing would otherwise
      // strand the row in SENDING (see revertSendingClaim).
      await revertSendingClaim(automation.id, commentId, error);
      throw error;
    }
    if (!usage.allowed) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "SKIPPED_PLAN_LIMIT",
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: `Monthly DM limit reached (${usage.limit})`,
        },
      });
      continue;
    }

    let rateLimit;
    try {
      rateLimit = await reserveDMSlot(instagramAccountId, requeueAttempt);
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );
      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
      });
      throw error;
    }

    if (!rateLimit.allowed) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );

      if (rateLimit.shouldSkip) {
        await prisma.dmLog.update({
          where: {
            automationId_commentId: {
              automationId: automation.id,
              commentId,
            },
          },
          data: {
            status: "SKIPPED_RATE_LIMIT",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: "Hourly Instagram DM rate limit reached",
          },
        });
        continue;
      }

      if (rateLimit.shouldRequeue) {
        await prisma.dmLog.update({
          where: {
            automationId_commentId: {
              automationId: automation.id,
              commentId,
            },
          },
          data: {
            status: "PENDING",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: "Hourly rate limit hit; retry scheduled",
          },
        });

        await getDMQueue().add(
          "process-comment",
          {
            ...job.data,
            requeueAttempt: requeueAttempt + 1,
          },
          {
            delay: rateLimit.requeueDelayMs,
            jobId: `comment_${instagramAccountId}_${commentId}_retry_${requeueAttempt + 1}`,
          }
        );
        continue;
      }
    }

    // With an opening DM, the private reply is a button message; tapping it
    // fires a postback that delivers the reveal (see processPostback). Without
    // one, we send the reveal text directly as today.
    const useOpeningDm =
      automation.openingDmEnabled &&
      Boolean(automation.openingDmMessage) &&
      Boolean(automation.openingDmButtonLabel);

    // Follow-gating: the link is revealed only after a follow. When an opening
    // DM is enabled it comes FIRST, and its button routes into the follow check
    // (opening DM → follow gate → link). Without an opening DM, we check follow
    // status at comment time: confirmed followers get the link now, everyone
    // else gets the "follow me first" prompt (re-verified on tap).
    let sendFollowPrompt = false;
    if (automation.requireFollow && !useOpeningDm) {
      let alreadyFollows: Awaited<ReturnType<typeof getUserFollowStatus>>;
      try {
        alreadyFollows = await getUserFollowStatus(accessToken, commenterId);
      } catch (error) {
        // Guard the SENDING claim: getUserFollowStatus (a Meta API call, the
        // realistic persistent-failure source) throwing would otherwise strand
        // the row in SENDING. Release the budget already reserved above too.
        await releaseWorkspaceDMReservation(
          automation.workspaceId,
          usage.periodStart
        );
        await revertSendingClaim(automation.id, commentId, error);
        throw error;
      }
      sendFollowPrompt = alreadyFollows !== true;
    }

    try {
      if (useOpeningDm) {
        const openingText = renderMessageWithTracking({
          message: automation.openingDmMessage as string,
          commenterName,
          trackedLinks: [],
        });
        await withAutomationDelivery(automation, () => sendPrivateReplyWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          openingText,
          automation.openingDmButtonLabel as string,
          automation.requireFollow
            ? `followcheck:${automation.id}`
            : `reveal:${automation.id}`
        ));
      } else if (sendFollowPrompt) {
        const promptText = renderMessageWithoutLink({
          message:
            automation.followPromptMessage ||
            "quick favor before i send your link. i don't make any money from this, it's free. if you want to support me, just don't unfollow after, and star the repo on github if it helps you. tap the button once you're following and i'll send it over",
          commenterName,
        });
        await withAutomationDelivery(automation, () => sendPrivateReplyWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          promptText,
          automation.followPromptButtonLabel || "i'm following",
          `followcheck:${automation.id}`
        ));
      } else if (automation.trackedLinks.length > 0) {
        // Try button template first; if Meta rejects it, fall back to inline links.
        const bodyText =
          renderMessageWithoutLink({
            message: automation.dmMessage,
            commenterName,
          }) || "Here's your link:";
        const buttons = buildLinkButtons(
          automation.trackedLinks,
          automation.linkButtonLabel
        );

        try {
          await withAutomationDelivery(automation, () => sendPrivateReplyWithLinkButton(
            accessToken,
            automation.instagramAccount.instagramId,
            commentId,
            bodyText,
            buttons
          ));
        } catch (buttonError) {
          if (!canFallbackFromButtonTemplate(buttonError)) throw buttonError;
          // Button template rejected; send as text with inline links instead.
          console.log(
            "[DM Worker] Button template rejected, falling back to inline link:",
            formatError(buttonError)
          );
          const fallbackMessage = buildInlineLinkFallback(
            automation.dmMessage,
            commenterName,
            automation.trackedLinks,
            bodyText
          );
          await withAutomationDelivery(automation, () => sendPrivateReply(
            accessToken,
            automation.instagramAccount.instagramId,
            commentId,
            fallbackMessage
          ));
        }
      } else {
        const dmMessage = renderMessageWithTracking({
          message: automation.dmMessage,
          commenterName,
          trackedLinks: automation.trackedLinks,
        });
        await withAutomationDelivery(automation, () => sendPrivateReply(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          dmMessage
        ));
      }

      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "SENT",
          dmSentAt: new Date(),
          errorMessage: null,
        },
      });

      // Record the proven private-reply transport capability (P1-3a,
      // event-sourced). Best-effort: an observability write must never fail a
      // DM that already sent, so its own catch swallows any error rather than
      // reaching the send catch below (which would wrongly mark this SENT row
      // FAILED).
      try {
        await recordPrivateReplyCapability(automation.instagramAccountId, {
          via: "comment_private_reply",
          commentId,
          mediaId: mediaId ?? null,
        });
      } catch (capError) {
        console.error(
          "[DM Worker] recordPrivateReplyCapability failed:",
          formatError(capError)
        );
        // P1-3a-bis: surface a systematic capability-write failure instead of
        // only logging it (bounded worker-alerts buffer). Best-effort.
        await recordWorkerAlert({
          level: "warning",
          message: `PRIVATE_REPLY capability write failed: ${formatError(capError)}`,
          jobId: job.id,
          instagramAccountId: automation.instagramAccountId,
          commentId,
        }).catch(() => {});
      }
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );

      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
      });

      // P1-3a-bis: a PermissionError (Meta code 10/100/200) on the private reply
      // is an account-level capability denial, not a per-recipient error, so
      // record PRIVATE_REPLY=BLOCKED for operator visibility. Observability only
      // — not a gate blocker (that would deadlock recovery). Best-effort, and
      // scoped to PermissionError so a per-recipient failure never blocks the
      // whole account.
      if (error instanceof PermissionError) {
        try {
          await recordPrivateReplyBlocked(automation.instagramAccountId, {
            via: "comment_private_reply",
            commentId,
            code: error.code,
            message: error.message,
          });
        } catch (capError) {
          console.error(
            "[DM Worker] recordPrivateReplyBlocked failed:",
            formatError(capError)
          );
        }
      }
      throw error;
    }
  }

  if (!matchedAnyCampaign) {
    await tracePipeline({
      source: "WORKER",
      workspaceId: automations[0]?.workspaceId ?? null,
      message: "Comment processed: keyword matched no campaign",
      payload: {
        commentId,
        commentText: commentText.slice(0, 80),
        candidateCampaignCount: automations.length,
      },
    });
  }
}

/**
 * Respond once per campaign/user to a user-initiated exact DM keyword.
 * Classification is repeated here so a configuration race fails closed.
 */
async function processInboundMessage(
  job: Job<ProcessInboundMessageJob>
): Promise<void> {
  const {
    instagramAccountId,
    senderInstagramId,
    senderUsername,
    text,
    hasAttachments,
    automationId,
  } = job.data;
  const requeueAttempt = job.data.requeueAttempt ?? 0;

  const automations = await prisma.automation.findMany({
    where: {
      triggerType: "INBOUND_DM",
      isActive: true,
      instagramAccount: { instagramId: instagramAccountId },
    },
    include: {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        select: {
          id: true,
          slug: true,
          label: true,
          destinationUrl: true,
          position: true,
          createdAt: true,
        },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: { createdAt: "asc" },
  });
  const matches = matchInboundDmAutomations(
    automations,
    text,
    hasAttachments
  );
  const match = matches.length === 1 ? matches[0] : null;

  if (!match || match.automation.id !== automationId) {
    await ingestSavInboundEvent({
      instagramAccountId,
      senderInstagramId,
      senderUsername,
      conversationId: `${instagramAccountId}:${senderInstagramId}`,
      metaMessageId: job.data.metaMessageId,
      text,
      receivedAt: new Date(job.data.receivedAt),
      hasAttachments,
    });
    const account = await prisma.instagramAccount.findUnique({
      where: { instagramId: instagramAccountId },
      select: { workspaceId: true },
    });
    await prisma.operationalEvent.create({
      data: {
        workspaceId: account?.workspaceId ?? null,
        source: "WORKER",
        level: "WARNING",
        message:
          "Inbound Instagram DM campaign classification changed; auto-send blocked",
        payload: {
          jobAutomationId: automationId,
          matchingAutomationIds: matches.map((item) => item.automation.id),
          instagramAccountId,
          metaMessageId: job.data.metaMessageId,
        },
      },
    });
    return;
  }

  const automation = match.automation;
  const dedupeId = `inbound:${senderInstagramId}`;
  const logWhere = {
    automationId_commentId: {
      automationId: automation.id,
      commentId: dedupeId,
    },
  };
  const existingLog = await prisma.dmLog.findUnique({ where: logWhere });
  if (
    existingLog?.status === "SENT" ||
    existingLog?.status === "SENDING"
  ) {
    return;
  }
  // PENDING is a short preflight lease. Once the Meta request starts the row
  // moves to SENDING, which is intentionally never retried automatically: its
  // external delivery outcome may be unknown. A stale PENDING lease is safe to
  // reclaim because the final PENDING -> SENDING transition is a CAS on the
  // monotonically increasing attempts value.
  const pendingUpdatedAt = existingLog?.updatedAt
    ? new Date(existingLog.updatedAt).getTime()
    : Number.NaN;
  const pendingLeaseIsFresh =
    existingLog?.status === "PENDING" &&
    (Number.isNaN(pendingUpdatedAt) ||
      Date.now() - pendingUpdatedAt < INBOUND_CLAIM_LEASE_MS);
  if (pendingLeaseIsFresh) {
    const pendingAge = Number.isNaN(pendingUpdatedAt)
      ? 0
      : Math.max(0, Date.now() - pendingUpdatedAt);
    const claimRecoveryAttempt = job.data.claimRecoveryAttempt ?? 0;
    await getDMQueue().add(
      INBOUND_MESSAGE_JOB_NAME,
      { ...job.data, claimRecoveryAttempt: claimRecoveryAttempt + 1 },
      {
        delay: Math.max(1_000, INBOUND_CLAIM_LEASE_MS - pendingAge + 1_000),
        jobId: `inbound_${instagramAccountId}_${senderInstagramId}_${automation.id}_${job.data.metaMessageId.replace(/:/g, "_")}_claim_recovery_${claimRecoveryAttempt + 1}`,
      }
    );
    return;
  }

  const receivedAt = new Date(job.data.receivedAt);
  const isExpired =
    Number.isNaN(receivedAt.getTime()) ||
    Date.now() - receivedAt.getTime() > 24 * 60 * 60 * 1000;
  if (isExpired) {
    await prisma.dmLog.upsert({
      where: logWhere,
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: senderInstagramId,
        commenterName: senderUsername,
        commentText: "(inbound DM keyword)",
        commentId: dedupeId,
        matchedKeyword: match.matchedKeyword,
        status: "SKIPPED_WINDOW_EXPIRED",
        errorMessage: "Instagram 24-hour messaging window expired",
      },
      update: {
        status: "SKIPPED_WINDOW_EXPIRED",
        errorMessage: "Instagram 24-hour messaging window expired",
      },
    });
    return;
  }

  let claimAttempt: number;
  if (existingLog) {
    claimAttempt = existingLog.attempts + 1;
    const claim = await prisma.dmLog.updateMany({
      where: {
        id: existingLog.id,
        status: existingLog.status,
        attempts: existingLog.attempts,
      },
      data: {
        status: "PENDING",
        attempts: { increment: 1 },
        matchedKeyword: match.matchedKeyword,
        errorMessage: null,
      },
    });
    if (claim.count !== 1) return;
  } else {
    claimAttempt = 1;
    try {
      await prisma.dmLog.create({
        data: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId: senderInstagramId,
          commenterName: senderUsername,
          commentText: "(inbound DM keyword)",
          commentId: dedupeId,
          matchedKeyword: match.matchedKeyword,
          status: "PENDING",
          attempts: claimAttempt,
        },
      });
    } catch (error) {
      // A concurrent keyword event won the unique automation/user insert.
      const concurrentLog = await prisma.dmLog.findUnique({ where: logWhere });
      if (concurrentLog) return;
      throw error;
    }
  }

  if (!automation.instagramAccount.accessToken) {
    await prisma.dmLog.update({
      where: logWhere,
      data: {
        status: "FAILED",
        errorMessage: "No Instagram access token available",
      },
    });
    return;
  }

  let accessToken: string;
  try {
    accessToken = decryptToken(automation.instagramAccount.accessToken);
  } catch {
    await prisma.dmLog.update({
      where: logWhere,
      data: {
        status: "FAILED",
        errorMessage: "Failed to decrypt Instagram access token",
      },
    });
    return;
  }

  let usage;
  try {
    usage = await reserveWorkspaceDMSend(automation.workspaceId);
  } catch (error) {
    await prisma.dmLog.update({
      where: logWhere,
      data: { status: "FAILED", errorMessage: formatError(error) },
    });
    throw error;
  }
  if (!usage.allowed) {
    await prisma.dmLog.update({
      where: logWhere,
      data: {
        status: "SKIPPED_PLAN_LIMIT",
        errorMessage: `Monthly DM limit reached (${usage.limit})`,
      },
    });
    return;
  }

  let rateLimit;
  try {
    rateLimit = await reserveDMSlot(instagramAccountId, requeueAttempt);
  } catch (error) {
    await releaseWorkspaceDMReservation(automation.workspaceId, usage.periodStart);
    await prisma.dmLog.update({
      where: logWhere,
      data: { status: "FAILED", errorMessage: formatError(error) },
    });
    throw error;
  }

  if (!rateLimit.allowed) {
    await releaseWorkspaceDMReservation(automation.workspaceId, usage.periodStart);
    if (rateLimit.shouldRequeue) {
      await prisma.dmLog.update({
        where: logWhere,
        data: {
          status: "FAILED",
          errorMessage: "Hourly rate limit hit; retry scheduled",
        },
      });
      await getDMQueue().add(
        INBOUND_MESSAGE_JOB_NAME,
        { ...job.data, requeueAttempt: requeueAttempt + 1 },
        {
          delay: rateLimit.requeueDelayMs,
          jobId: `inbound_${instagramAccountId}_${senderInstagramId}_${automation.id}_${job.data.metaMessageId.replace(/:/g, "_")}_retry_${requeueAttempt + 1}`,
        }
      );
      return;
    }

    await prisma.dmLog.update({
      where: logWhere,
      data: {
        status: "SKIPPED_RATE_LIMIT",
        errorMessage: "Hourly Instagram DM rate limit reached",
      },
    });
    return;
  }

  const sendingClaim = await prisma.dmLog.updateMany({
    where: {
      automationId: automation.id,
      commentId: dedupeId,
      status: "PENDING",
      attempts: claimAttempt,
    },
    data: { status: "SENDING", errorMessage: null },
  });
  if (sendingClaim.count !== 1) {
    await releaseWorkspaceDMReservation(
      automation.workspaceId,
      usage.periodStart
    );
    return;
  }

  try {
    const dmRow = await prisma.dmLog
      .findUnique({ where: logWhere, select: { id: true } })
      .catch(() => null);
    await sendDirectCampaignDelivery({
      accessToken,
      automation,
      userId: senderInstagramId,
      commenterName: senderUsername,
      context: "inbound DM keyword",
      dmLogId: dmRow?.id || null,
    });
    await prisma.dmLog.update({
      where: logWhere,
      data: { status: "SENT", dmSentAt: new Date(), errorMessage: null },
    });
  } catch (error) {
    if (error instanceof MetaApiError) {
      // Meta explicitly rejected the request, so no DM was accepted and a
      // later retry is safe. Release the monthly reservation as well.
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );
      await prisma.dmLog.update({
        where: logWhere,
        data: { status: "FAILED", errorMessage: formatError(error) },
      });
    } else {
      // A network/transport failure can happen after Meta accepted the DM.
      // Keep both the SENDING fence and quota reservation to guarantee that an
      // automatic retry cannot produce a duplicate or under-count usage.
      await prisma.dmLog.update({
        where: logWhere,
        data: {
          status: "SENDING",
          errorMessage: `Delivery outcome unknown: ${formatError(error)}`,
        },
      });
    }
    throw error;
  }
}

/**
 * Deliver the reveal message after a user taps an opening DM's button.
 * The postback payload is `reveal:<automationId>`; the sender is the user's
 * IGSID (same id as their comment author id), which we DM directly.
 */
async function processPostback(job: Job<ProcessPostbackJob>): Promise<void> {
  const { instagramAccountId, userId, payload, fallback } = job.data;

  const isFollowCheck = payload.startsWith("followcheck:");
  if (!isFollowCheck && !payload.startsWith("reveal:")) return;
  const automationId = payload.slice(
    isFollowCheck ? "followcheck:".length : "reveal:".length
  );

  const automation = await prisma.automation.findFirst({
    where: { id: automationId, isActive: true },
    include: {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        select: {
          id: true,
          slug: true,
          label: true,
          destinationUrl: true,
          position: true,
          createdAt: true,
        },
        orderBy: { createdAt: "asc" },
      },
    },
  });

  if (
    !automation ||
    automation.instagramAccount.instagramId !== instagramAccountId ||
    !automation.instagramAccount.accessToken
  ) {
    return;
  }

  // Duplicate sends are enabled: every button tap re-sends the reveal
  // instead of only firing once per person.
  const dedupeId = `reveal:${userId}`;

  if (fallback) {
    const existingReveal = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId: dedupeId,
        },
      },
    });
    if (existingReveal?.status === "SENT") return;
  }

  // Personalize {username} from the opening DM log for this user, if present.
  const openingLog = await prisma.dmLog.findFirst({
    where: { automationId: automation.id, commenterId: userId },
    select: { commenterName: true },
  });
  const commenterName = openingLog?.commenterName ?? null;

  let accessToken: string;
  try {
    accessToken = decryptToken(automation.instagramAccount.accessToken);
  } catch {
    return;
  }

  // Follow-gate: before revealing the link, verify the user follows. On a
  // `followcheck:` tap a non-follower gets the prompt again (no quota spent);
  // on a read fallback a non-follower is silently skipped — the gate must not
  // be bypassable by just reading the DM and waiting. Following, or
  // unverifiable (null), falls through and delivers the link — fail-open so a
  // real follower is never trapped.
  if ((isFollowCheck || fallback) && automation.requireFollow) {
    const follows = await getUserFollowStatus(accessToken, userId);
    if (follows === false) {
      if (fallback) return;
      const promptText = renderMessageWithoutLink({
        message:
          automation.followPromptMessage ||
          "quick favor before i send your link. i don't make any money from this, it's free. if you want to support me, just don't unfollow after, and star the repo on github if it helps you. tap the button once you're following and i'll send it over",
        commenterName,
      });
      try {
        await withAutomationDelivery(automation, () => sendDirectMessageWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          userId,
          promptText,
          automation.followPromptButtonLabel || "i'm following",
          `followcheck:${automation.id}`
        ));
      } catch (error) {
        console.log(
          "[DM Worker] Failed to re-send follow prompt:",
          formatError(error)
        );
      }
      return;
    }
  }

  const usage = await reserveWorkspaceDMSend(automation.workspaceId);
  if (!usage.allowed) {
    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "SKIPPED_PLAN_LIMIT",
        errorMessage: `Monthly DM limit reached (${usage.limit})`,
      },
      update: { status: "SKIPPED_PLAN_LIMIT" },
    });
    return;
  }

  try {
    const dmRow = await prisma.dmLog
      .findUnique({ where: { automationId_commentId: { automationId: automation.id, commentId: dedupeId } }, select: { id: true } })
      .catch(() => null);
    await sendDirectCampaignDelivery({
      accessToken,
      automation,
      userId,
      commenterName,
      context: "postback",
      dmLogId: dmRow?.id || null,
    });
    // Optional appreciation follow-up: once the link has been delivered on a
    // confirmed follow, send a short thank-you. Best-effort — a failure here
    // must not flip the reveal (already sent) to a failed state.
    if (automation.followUpEnabled && automation.followUpMessage?.trim()) {
      try {
        await withAutomationDelivery(automation, () => sendDirectMessage(
          accessToken,
          automation.instagramAccount.instagramId,
          userId,
          renderMessageWithoutLink({
            message: automation.followUpMessage as string,
            commenterName,
          })
        ));
      } catch (followUpError) {
        console.log(
          "[DM Worker] Failed to send follow-up message:",
          formatError(followUpError)
        );
      }
    }
    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "SENT",
        dmSentAt: new Date(),
      },
      update: { status: "SENT", dmSentAt: new Date(), errorMessage: null },
    });
  } catch (error) {
    await releaseWorkspaceDMReservation(automation.workspaceId, usage.periodStart);
    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "FAILED",
        errorMessage: formatError(error),
      },
      update: { status: "FAILED", errorMessage: formatError(error) },
    });
    throw error;
  }
}

async function processJob(job: Job<DmQueueJob>): Promise<void> {
  if (job.name === POSTBACK_JOB_NAME) {
    return processPostback(job as Job<ProcessPostbackJob>);
  }
  if (job.name === INBOUND_MESSAGE_JOB_NAME) {
    return processInboundMessage(job as Job<ProcessInboundMessageJob>);
  }
  return processComment(job as Job<ProcessCommentJob>);
}

async function recordWorkerFailure(
  job: Job<DmQueueJob> | undefined,
  error: Error
) {
  try {
    const instagramAccountId = job?.data.instagramAccountId;
    const commentId = job
      ? "commentId" in job.data
        ? job.data.commentId
        : "senderInstagramId" in job.data
          ? `inbound:${job.data.senderInstagramId}`
          : null
      : null;
    const account = instagramAccountId
      ? await prisma.instagramAccount.findUnique({
          where: { instagramId: instagramAccountId },
          select: { workspaceId: true },
        })
      : null;

    await prisma.operationalEvent.create({
      data: {
        workspaceId: account?.workspaceId ?? null,
        source: "WORKER",
        level: "ERROR",
        message: `DM worker job ${job?.id ?? "unknown"} failed: ${error.message}`,
        payload: {
          jobId: job?.id ?? null,
          attemptsMade: job?.attemptsMade ?? null,
          instagramAccountId: instagramAccountId ?? null,
          commentId,
        },
      },
    });

    await recordWorkerAlert({
      level: "error",
      message: error.message,
      jobId: job?.id,
      instagramAccountId,
      commentId: commentId ?? undefined,
    });
  } catch (recordError) {
    console.error(
      "[DM Worker] Failed to record worker failure:",
      formatError(recordError)
    );
  }
}

export function createDMWorker(): Worker<DmQueueJob> {
  const worker = new Worker<DmQueueJob>(
    "dm-processing",
    processJob,
    {
      connection: getRedisConnection(),
      concurrency: 5,
      settings: {
        backoffStrategy: (attemptsMade: number) =>
          BACKOFF_DELAYS[Math.min(attemptsMade - 1, BACKOFF_DELAYS.length - 1)],
      },
    }
  );

  worker.on("completed", (job) => {
    console.log(`[DM Worker] Job ${job.id} completed`);
    void tracePipeline({
      source: "WORKER",
      message: "DM worker job completed",
      payload: {
        jobId: job.id,
        name: job.name,
        attemptsMade: job.attemptsMade,
      },
    });
  });

  worker.on("failed", (job, err) => {
    console.error(
      `[DM Worker] Job ${job?.id} failed (attempt ${job?.attemptsMade}):`,
      err.message
    );
    void recordWorkerFailure(job, err);
  });

  worker.on("error", (err) => {
    console.error("[DM Worker] Worker error:", err.message);
    void prisma.operationalEvent
      .create({
        data: {
          source: "WORKER",
          level: "ERROR",
          message: `DM worker process error: ${err.message}`,
          payload: { name: err.name },
        },
      })
      .catch((recordError) => {
        console.error(
          "[DM Worker] Failed to record worker process error:",
          formatError(recordError)
        );
      });
  });

  return worker;
}
