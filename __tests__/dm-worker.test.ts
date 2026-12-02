import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "@/app/generated/prisma/client";
import { PermissionError } from "@/lib/meta/client";

const {
  mockPrisma,
  mockSendPrivateReply,
  mockSendPrivateReplyWithLinkButton,
  mockSendPrivateReplyWithButton,
  mockGetUserFollowStatus,
  mockSendDirectMessageWithButton,
  mockSendDirectMessage,
  mockSendDirectMessageWithLinkButton,
  mockDecryptToken,
  mockMatchKeywords,
  mockReserveDMSlot,
  mockQueueAdd,
  mockReserveWorkspaceDMSend,
  mockReleaseWorkspaceDMReservation,
  mockIngestSavInboundEvent,
  mockBindPendingAutomationsForMedia,
} = vi.hoisted(() => ({
  mockPrisma: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    automation: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
    },
    dmLog: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn(),
    },
    instagramAccount: {
      findUnique: vi.fn(),
    },
    instagramCapability: {
      upsert: vi.fn(),
    },
    operationalEvent: {
      create: vi.fn(),
    },
  },
  mockSendPrivateReply: vi.fn(),
  mockSendPrivateReplyWithLinkButton: vi.fn(),
  mockSendPrivateReplyWithButton: vi.fn(),
  mockGetUserFollowStatus: vi.fn(),
  mockSendDirectMessageWithButton: vi.fn(),
  mockSendDirectMessage: vi.fn(),
  mockSendDirectMessageWithLinkButton: vi.fn(),
  mockDecryptToken: vi.fn(),
  mockMatchKeywords: vi.fn(),
  mockReserveDMSlot: vi.fn(),
  mockQueueAdd: vi.fn(),
  mockReserveWorkspaceDMSend: vi.fn(),
  mockReleaseWorkspaceDMReservation: vi.fn(),
  mockIngestSavInboundEvent: vi.fn(),
  mockBindPendingAutomationsForMedia: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/meta/client", () => ({
  // capabilities.ts (pulled in via recordPrivateReplyCapability) reads this at
  // module load to seed the registry, so the mock must provide it.
  INSTAGRAM_CAPABILITY_KINDS: [
    "BASIC",
    "COMMENTS",
    "MESSAGES",
    "INSIGHTS",
    "CONTENT_PUBLISH",
  ],
  sendPrivateReply: mockSendPrivateReply,
  sendPrivateReplyWithLinkButton: mockSendPrivateReplyWithLinkButton,
  sendPrivateReplyWithButton: mockSendPrivateReplyWithButton,
  getUserFollowStatus: mockGetUserFollowStatus,
  sendDirectMessageWithButton: mockSendDirectMessageWithButton,
  sendDirectMessage: mockSendDirectMessage,
  sendDirectMessageWithLinkButton: mockSendDirectMessageWithLinkButton,
  sendCommentReply: vi.fn(),
  MetaApiError: class MetaApiError extends Error {
    code: number;
    constructor(
      code: number,
      _subcode: number | undefined,
      _fbTraceId: string | undefined,
      message: string
    ) {
      super(message);
      this.code = code;
      this.name = "MetaApiError";
    }
  },
  PermissionError: class PermissionError extends Error {
    code = 100;
    constructor(message: string) {
      super(message);
      this.name = "PermissionError";
    }
  },
}));

vi.mock("@/lib/meta/oauth", () => ({
  decryptToken: mockDecryptToken,
}));

vi.mock("@/lib/utils/keyword-matcher", () => ({
  matchKeywords: mockMatchKeywords,
}));

vi.mock("@/lib/utils/rate-limiter", () => ({
  reserveDMSlot: mockReserveDMSlot,
}));

vi.mock("@/lib/billing/usage", () => ({
  reserveWorkspaceDMSend: mockReserveWorkspaceDMSend,
  releaseWorkspaceDMReservation: mockReleaseWorkspaceDMReservation,
}));

vi.mock("@/lib/ops/worker-health", () => ({
  recordWorkerAlert: vi.fn(),
}));

vi.mock("@/lib/sav/service", () => ({
  ingestSavInboundEvent: mockIngestSavInboundEvent,
}));

vi.mock("@/lib/release-sync/attach-pending-automations", () => ({
  bindPendingAutomationsForMedia: mockBindPendingAutomationsForMedia,
}));

vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({
    add: mockQueueAdd,
  }),
  getRedisConnection: vi.fn(),
  POSTBACK_JOB_NAME: "process-postback",
  INBOUND_MESSAGE_JOB_NAME: "process-inbound-message",
}));

vi.mock("bullmq", () => {
  function MockWorker(_name: string, processor: unknown) {
    (global as Record<string, unknown>).__dmWorkerProcessor = processor;
    return {
      on: vi.fn(),
      close: vi.fn(),
    };
  }
  return {
    Worker: MockWorker,
  };
});

import { createDMWorker } from "../lib/queue/dm-worker";
import { MetaApiError } from "../lib/meta/client";

const usagePeriodStart = new Date("2026-05-01T00:00:00.000Z");

const mockAutomation = {
  id: "auto_789",
  triggerType: "COMMENT",
  workspaceId: "workspace_123",
  instagramAccountId: "ig_account_row_1",
  postId: "media_101",
  keywords: ["LINK", "PRICE"],
  dmMessage: "Hey {username}! Here is the link: https://example.com",
  isActive: true,
  wholeWordMatch: true,
  matchAnyPost: false,
  matchAnyWord: false,
  openingDmEnabled: false,
  openingDmMessage: null,
  openingDmButtonLabel: null,
  linkButtonLabel: null,
  publicReplyEnabled: false,
  publicReplyMessage: null,
  publicReplyMessages: [],
  instagramAccount: {
    id: "ig_account_row_1",
    instagramId: "ig_456",
    accessToken: "encrypted_token_abc",
  },
  workspace: {
    id: "workspace_123",
  },
  trackedLinks: [],
};

const mockInboundAutomation = {
  ...mockAutomation,
  id: "auto_inbound",
  triggerType: "INBOUND_DM",
  postId: null,
  keywords: ["MB059"],
  dmMessage: "Sweely's Le chat botté e.p. (MB059) is available to pre-order on YOYAKU.",
  linkButtonLabel: "Pre-order MB059",
  trackedLinks: [
    {
      slug: "mb059-link",
      label: "Primary campaign link",
      destinationUrl: "https://yoyaku.io/release/mb059/",
    },
  ],
};

const mockJobData = {
  instagramAccountId: "ig_456",
  commentId: "comment_555",
  commentText: "I want the LINK!",
  commenterId: "commenter_999",
  commenterName: "commenter_user",
  mediaId: "media_101",
};

function getProcessor(): (job: {
  name?: string;
  data: typeof mockJobData | Record<string, unknown>;
  id: string;
  attemptsMade: number;
}) => Promise<void> {
  createDMWorker();
  return (global as Record<string, unknown>).__dmWorkerProcessor as (job: {
    name?: string;
    data: typeof mockJobData | Record<string, unknown>;
    id: string;
    attemptsMade: number;
  }) => Promise<void>;
}

function createMockJob(
  data: typeof mockJobData | Record<string, unknown> = mockJobData
) {
  return {
    data,
    id: "job_001",
    attemptsMade: 0,
  };
}

function createMockPostbackJob(
  data: Record<string, unknown> = {
    instagramAccountId: "ig_456",
    userId: "commenter_999",
    payload: "reveal:auto_789",
  }
) {
  return {
    name: "process-postback",
    data,
    id: "postback_job_001",
    attemptsMade: 0,
  };
}

function createMockInboundJob(overrides: Record<string, unknown> = {}) {
  return {
    name: "process-inbound-message",
    data: {
      instagramAccountId: "ig_456",
      senderInstagramId: "commenter_999",
      senderUsername: "commenter_user",
      metaMessageId: "mid_mb059",
      text: "MB059",
      hasAttachments: false,
      receivedAt: new Date().toISOString(),
      automationId: "auto_inbound",
      matchedKeyword: "MB059",
      ...overrides,
    },
    id: "inbound_job_001",
    attemptsMade: 0,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.$transaction.mockImplementation((fn) => fn(mockPrisma));
  mockPrisma.$queryRaw.mockResolvedValue([]);
  mockPrisma.automation.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => {
    const first = await mockPrisma.automation.findFirst.mock.results.at(-1)?.value;
    if (first?.id === where.id) return first;
    const many = await mockPrisma.automation.findMany.mock.results.at(-1)?.value;
    return many?.find((row: { id: string }) => row.id === where.id) ?? null;
  });

  mockPrisma.automation.findMany.mockResolvedValue([mockAutomation]);
  mockPrisma.automation.findFirst.mockResolvedValue(null);
  mockPrisma.dmLog.findUnique.mockResolvedValue(null);
  mockPrisma.dmLog.create.mockResolvedValue({});
  mockPrisma.dmLog.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.dmLog.findFirst.mockImplementation(async (args?: {
    where?: { status?: string };
  }) => {
    // Per-user/media idempotence probe (filters status: "SENT"): default is
    // "no prior trigger" so a first comment still sends.
    if (args?.where?.status === "SENT") return null;
    // Opening-DM personalization probe.
    return { commenterName: "commenter_user" };
  });
  mockPrisma.dmLog.upsert.mockResolvedValue({});
  mockPrisma.dmLog.update.mockResolvedValue({});
  mockPrisma.instagramAccount.findUnique.mockResolvedValue({
    workspaceId: "workspace_123",
  });
  mockPrisma.instagramCapability.upsert.mockResolvedValue({});
  mockPrisma.operationalEvent.create.mockResolvedValue({});
  mockDecryptToken.mockReturnValue("decrypted_token");
  mockMatchKeywords.mockReturnValue({ matched: true, matchedKeyword: "LINK" });
  mockReserveWorkspaceDMSend.mockResolvedValue({
    allowed: true,
    reserved: true,
    remaining: 100,
    limit: 2000,
    periodStart: usagePeriodStart,
  });
  mockReserveDMSlot.mockResolvedValue({
    allowed: true,
    currentCount: 11,
    remainingDMs: 179,
    shouldRequeue: false,
    requeueDelayMs: 0,
    shouldSkip: false,
    reserved: true,
  });
  mockReleaseWorkspaceDMReservation.mockResolvedValue({ count: 1 });
  mockIngestSavInboundEvent.mockResolvedValue({
    status: "created",
    id: "sav_item_1",
  });
  mockBindPendingAutomationsForMedia.mockResolvedValue(0);
  mockSendPrivateReply.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_001",
  });
  mockSendPrivateReplyWithLinkButton.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_002",
  });
  mockSendPrivateReplyWithButton.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_003",
  });
  mockSendDirectMessageWithButton.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_004",
  });
  mockSendDirectMessage.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_005",
  });
  mockSendDirectMessageWithLinkButton.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_006",
  });
  mockGetUserFollowStatus.mockResolvedValue(true);
});

describe("DM Worker — Full Pipeline", () => {
  it("should send a private reply for a matching comment", async () => {
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockPrisma.automation.findMany).toHaveBeenCalledWith({
      where: {
        OR: [{ postId: "media_101" }, { matchAnyPost: true }],
        triggerType: "COMMENT",
        isActive: true,
        instagramAccount: { instagramId: "ig_456" },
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
    expect(mockMatchKeywords).toHaveBeenCalledWith(
      "I want the LINK!",
      ["LINK", "PRICE"],
      true
    );
    expect(mockReserveWorkspaceDMSend).toHaveBeenCalledWith("workspace_123");
    expect(mockReserveDMSlot).toHaveBeenCalledWith("ig_456", 0);
    expect(mockDecryptToken).toHaveBeenCalledWith("encrypted_token_abc");
    expect(mockSendPrivateReply).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Here is the link: https://example.com"
    );
    expect(mockReleaseWorkspaceDMReservation).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith({
      where: {
        automationId_commentId: {
          automationId: "auto_789",
          commentId: "comment_555",
        },
      },
      data: expect.objectContaining({ status: "SENT" }),
    });
    // P1-3a: a successful private reply records the proven PRIVATE_REPLY
    // transport capability (event-sourced).
    expect(mockPrisma.instagramCapability.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          instagramAccountId_kind: {
            instagramAccountId: "ig_account_row_1",
            kind: "PRIVATE_REPLY",
          },
        },
        create: expect.objectContaining({ status: "READY" }),
        update: expect.objectContaining({ status: "READY" }),
      })
    );
  });

  it("JIT-binds a catalogue campaign before choosing, even when an any-post campaign matches", async () => {
    const anyPostCampaign = {
      ...mockAutomation,
      id: "auto_any_post",
      postId: null,
      matchAnyPost: true,
      dmMessage: "Generic link",
    };
    const catalogueCampaign = {
      ...mockAutomation,
      id: "auto_catalogue",
      postId: "media_101",
      catnoTag: "ABC001",
      dmMessage: "Catalogue link",
    };
    mockPrisma.automation.findMany
      .mockResolvedValueOnce([anyPostCampaign])
      .mockResolvedValueOnce([anyPostCampaign, catalogueCampaign]);
    mockBindPendingAutomationsForMedia.mockResolvedValue(1);

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockBindPendingAutomationsForMedia).toHaveBeenCalledWith({
      instagramAccountId: "ig_456",
      mediaId: "media_101",
    });
    expect(mockPrisma.automation.findMany).toHaveBeenCalledTimes(2);
    expect(mockSendPrivateReply).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Catalogue link"
    );
    // Existing multi-campaign semantics are preserved: each matching campaign
    // keeps its own DM log and call to action.
    expect(mockSendPrivateReply).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Generic link"
    );
  });

  it("should skip when no automations match the media", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.upsert).not.toHaveBeenCalled();
  });

  it("should skip when keywords do not match", async () => {
    mockMatchKeywords.mockReturnValue({ matched: false, matchedKeyword: null });
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("should skip duplicate comments already sent", async () => {
    mockPrisma.dmLog.findUnique.mockResolvedValue({
      id: "existing_log",
      status: "SENT",
    });
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("persists the ad context carried by the job on the DM log", async () => {
    const processor = getProcessor();

    await processor(
      createMockJob({
        ...mockJobData,
        adId: "120210000000000001",
        adTitle: "Reel — restock 42",
      })
    );

    expect(mockPrisma.dmLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          commentId: "comment_555",
          adId: "120210000000000001",
          adTitle: "Reel — restock 42",
        }),
      })
    );
  });

  it("stores null ad context for an organic comment", async () => {
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockPrisma.dmLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          commentId: "comment_555",
          adId: null,
          adTitle: null,
        }),
      })
    );
  });

  it("still dedupes a repeated comment that carries ad context", async () => {
    mockPrisma.dmLog.findUnique.mockResolvedValue({
      id: "existing_log",
      status: "SENT",
    });
    const processor = getProcessor();

    await processor(
      createMockJob({
        ...mockJobData,
        adId: "120210000000000001",
        adTitle: "Reel — restock 42",
      })
    );

    expect(mockPrisma.dmLog.create).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("should skip a repeat commenter already DM'd for this post (per-user/media dedup)", async () => {
    // New comment (findUnique null) but this commenter already received a SENT
    // DM for this automation+media via an earlier comment → dedup, no re-send.
    mockPrisma.dmLog.findFirst.mockImplementation(
      async (args?: { where?: { status?: string } }) => {
        if (args?.where?.status === "SENT") return { id: "prior_sent_log" };
        return { commenterName: "commenter_user" };
      }
    );
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "SKIPPED_DEDUP",
          mediaId: "media_101",
        }),
      })
    );
  });

  it("should skip on a lost per-user/media claim race (concurrent trigger, P2002)", async () => {
    // Read-then-act pre-filter passes (findFirst SENT -> null, default), but a
    // concurrent comment from the same commenter already holds the SENDING/SENT
    // reservation, so the atomic PENDING->SENDING claim raises P2002. The row
    // must be recorded SKIPPED_DEDUP and NO DM sent (race-proof backstop, P1-2b).
    // Budget must not be reserved: the claim precedes reserveWorkspaceDMSend.
    mockPrisma.dmLog.update.mockImplementation(
      async (args?: { data?: { status?: string } }) => {
        if (args?.data?.status === "SENDING") {
          throw new Prisma.PrismaClientKnownRequestError(
            "Unique constraint failed on the fields: (`automationId`,`mediaId`,`commenterId`)",
            { code: "P2002", clientVersion: "7.0.0" }
          );
        }
        return {};
      }
    );
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SKIPPED_DEDUP" }),
      })
    );
  });

  it("reverts the SENDING claim to FAILED if a post-claim step throws (no orphan)", async () => {
    // After the PENDING->SENDING claim, a failing post-claim call (here
    // reserveWorkspaceDMSend) must revert the row out of SENDING, otherwise it
    // would sit in the reserved set forever and permanently block this commenter
    // on this media. The job still rethrows so BullMQ can retry.
    mockReserveWorkspaceDMSend.mockRejectedValue(new Error("db blip"));
    const processor = getProcessor();

    await expect(processor(createMockJob())).rejects.toThrow("db blip");

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "SENDING" }),
        data: expect.objectContaining({ status: "FAILED" }),
      })
    );
  });

  it("records PRIVATE_REPLY=BLOCKED when the send hits a PermissionError (P1-3a-bis)", async () => {
    // A permission denial (Meta code 10/100/200) is an account-level capability
    // problem, so record BLOCKED for visibility; the DmLog is FAILED and the job
    // rethrows. A per-recipient error (any non-PermissionError) must NOT block.
    mockSendPrivateReply.mockRejectedValue(new PermissionError("(#10) no perm"));
    const processor = getProcessor();

    await expect(processor(createMockJob())).rejects.toThrow();

    expect(mockPrisma.instagramCapability.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          instagramAccountId_kind: {
            instagramAccountId: "ig_account_row_1",
            kind: "PRIVATE_REPLY",
          },
        },
        create: expect.objectContaining({ status: "BLOCKED" }),
        update: expect.objectContaining({ status: "BLOCKED" }),
      })
    );
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "FAILED" }),
      })
    );
  });

  it("does NOT record BLOCKED for a non-permission send error (per-recipient)", async () => {
    mockSendPrivateReply.mockRejectedValue(new Error("recipient unavailable"));
    const processor = getProcessor();

    await expect(processor(createMockJob())).rejects.toThrow();

    // No BLOCKED write — only a PermissionError blocks the whole account.
    const blockedCalls = mockPrisma.instagramCapability.upsert.mock.calls.filter(
      (c) => c[0]?.create?.status === "BLOCKED"
    );
    expect(blockedCalls).toHaveLength(0);
  });

  it("should skip when monthly plan limit is reached", async () => {
    mockReserveWorkspaceDMSend.mockResolvedValue({
      allowed: false,
      reserved: false,
      remaining: 0,
      limit: 100,
      periodStart: usagePeriodStart,
    });

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockReserveDMSlot).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SKIPPED_PLAN_LIMIT" }),
      })
    );
  });

  it("should requeue and release monthly usage when rate limited", async () => {
    mockReserveDMSlot.mockResolvedValue({
      allowed: false,
      currentCount: 190,
      remainingDMs: 0,
      shouldRequeue: true,
      requeueDelayMs: 1800000,
      shouldSkip: false,
      reserved: false,
    });

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledWith(
      "workspace_123",
      usagePeriodStart
    );
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "process-comment",
      expect.objectContaining({
        commentId: "comment_555",
        requeueAttempt: 1,
      }),
      expect.objectContaining({
        delay: 1800000,
        jobId: "comment_ig_456_comment_555_retry_1",
      })
    );
  });

  it("should skip with SKIPPED_RATE_LIMIT after max requeue attempts", async () => {
    mockReserveDMSlot.mockResolvedValue({
      allowed: false,
      currentCount: 190,
      remainingDMs: 0,
      shouldRequeue: false,
      requeueDelayMs: 0,
      shouldSkip: true,
      reserved: false,
    });

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledWith(
      "workspace_123",
      usagePeriodStart
    );
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SKIPPED_RATE_LIMIT" }),
      })
    );
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("should log FAILED, release usage, and re-throw when private reply sending fails", async () => {
    const error = new Error("API Error");
    mockSendPrivateReply.mockRejectedValue(error);

    const processor = getProcessor();

    await expect(processor(createMockJob())).rejects.toThrow("API Error");
    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledWith(
      "workspace_123",
      usagePeriodStart
    );
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith({
      where: {
        automationId_commentId: {
          automationId: "auto_789",
          commentId: "comment_555",
        },
      },
      data: expect.objectContaining({
        status: "FAILED",
        errorMessage: "API Error",
      }),
    });
  });

  it("should handle missing access token", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        instagramAccount: {
          ...mockAutomation.instagramAccount,
          accessToken: null,
        },
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockPrisma.dmLog.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        }),
      })
    );
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("should use 'there' when commenter name is not available", async () => {
    const processor = getProcessor();
    const jobDataWithoutName = {
      instagramAccountId: mockJobData.instagramAccountId,
      commentId: mockJobData.commentId,
      commentText: mockJobData.commentText,
      commenterId: mockJobData.commenterId,
      mediaId: mockJobData.mediaId,
    };

    await processor(createMockJob(jobDataWithoutName as typeof mockJobData));

    expect(mockSendPrivateReply).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey there! Here is the link: https://example.com"
    );
  });

  it("should deliver tracked links as web_url buttons (one or two)", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        dmMessage: "Hey {username}! Here is the offer: {link}",
        linkButtonLabel: "Get offer",
        trackedLinks: [
          {
            slug: "abc123",
            label: "Primary campaign link",
            destinationUrl: "https://example.com",
          },
          {
            slug: "def456",
            label: "Book a call",
            destinationUrl: "https://example.com/book",
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    // Primary button title comes from linkButtonLabel; the second from its
    // own stored label. Both point at their tracked /r/<slug> URLs.
    expect(mockSendPrivateReplyWithLinkButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Here is the offer:",
      [
        { title: "Get offer", url: "http://localhost:3000/r/abc123" },
        { title: "Book a call", url: "http://localhost:3000/r/def456" },
      ]
    );
  });

  it("should deliver three tracked links as three web_url buttons, in slot order", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        dmMessage: "Hey {username}! Pick one: {link}",
        linkButtonLabel: "Get my PAYDAY",
        trackedLinks: [
          {
            slug: "aaa111",
            label: "Primary campaign link",
            destinationUrl: "https://yoyaku.io/checkout/?payday=1",
            position: 0,
            createdAt: new Date("2026-01-01"),
          },
          {
            slug: "bbb222",
            label: "Offer a PAYDAY",
            destinationUrl: "https://yoyaku.io/pass-it-on/",
            position: 1,
            createdAt: new Date("2026-01-02"),
          },
          {
            slug: "ccc333",
            label: "Browse records",
            destinationUrl: "https://yoyaku.io/inhouse/",
            position: 2,
            createdAt: new Date("2026-01-03"),
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    // Primary, secondary, third — each on its own tracked /r/<slug> URL.
    expect(mockSendPrivateReplyWithLinkButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Pick one:",
      [
        { title: "Get my PAYDAY", url: "http://localhost:3000/r/aaa111" },
        { title: "Offer a PAYDAY", url: "http://localhost:3000/r/bbb222" },
        { title: "Browse records", url: "http://localhost:3000/r/ccc333" },
      ]
    );
  });

  it("should keep the button order when the rows were created out of order", async () => {
    // A third link added later must not jump ahead of the primary because of
    // its creation time: the slot decides.
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        dmMessage: "Hey {username}! Pick one: {link}",
        linkButtonLabel: "Get my PAYDAY",
        trackedLinks: [
          {
            slug: "ccc333",
            label: "Browse records",
            destinationUrl: "https://yoyaku.io/inhouse/",
            position: 2,
            createdAt: new Date("2025-12-01"),
          },
          {
            slug: "aaa111",
            label: "Primary campaign link",
            destinationUrl: "https://yoyaku.io/checkout/?payday=1",
            position: 0,
            createdAt: new Date("2026-01-02"),
          },
          {
            slug: "bbb222",
            label: "Offer a PAYDAY",
            destinationUrl: "https://yoyaku.io/pass-it-on/",
            position: 1,
            createdAt: new Date("2026-01-03"),
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockSendPrivateReplyWithLinkButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Pick one:",
      [
        { title: "Get my PAYDAY", url: "http://localhost:3000/r/aaa111" },
        { title: "Offer a PAYDAY", url: "http://localhost:3000/r/bbb222" },
        { title: "Browse records", url: "http://localhost:3000/r/ccc333" },
      ]
    );
  });

  it("keeps the campaign's primary label on slot 0 when there is no second link", async () => {
    // A campaign can carry a third link without a second one. The first button
    // sent is then slot 2's link, and it must keep ITS OWN title — the
    // campaign's `linkButtonLabel` belongs to slot 0 alone.
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        dmMessage: "Hey {username}! Pick one: {link}",
        linkButtonLabel: "Get my PAYDAY",
        trackedLinks: [
          {
            slug: "aaa111",
            label: "Primary campaign link",
            destinationUrl: "https://yoyaku.io/checkout/?payday=1",
            position: 0,
            createdAt: new Date("2026-01-01"),
          },
          {
            slug: "ccc333",
            label: "Browse records",
            destinationUrl: "https://yoyaku.io/inhouse/",
            position: 2,
            createdAt: new Date("2026-01-03"),
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockSendPrivateReplyWithLinkButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Pick one:",
      [
        { title: "Get my PAYDAY", url: "http://localhost:3000/r/aaa111" },
        { title: "Browse records", url: "http://localhost:3000/r/ccc333" },
      ]
    );
  });

  it("does not put the primary label on a lower slot when slot 0 is absent", async () => {
    // Only slot 2 exists: the button must use its stored label, never the
    // campaign's primary label.
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        dmMessage: "Hey {username}! Pick one: {link}",
        linkButtonLabel: "Get my PAYDAY",
        trackedLinks: [
          {
            slug: "ccc333",
            label: "Browse records",
            destinationUrl: "https://yoyaku.io/inhouse/",
            position: 2,
            createdAt: new Date("2026-01-03"),
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockSendPrivateReplyWithLinkButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Pick one:",
      [{ title: "Browse records", url: "http://localhost:3000/r/ccc333" }]
    );
  });

  it("orders a legacy tied pair by id, the same order the dashboard shows", async () => {
    // Two rows with no position and the SAME createdAt. The dashboard resolves
    // them by id; the worker's query used to omit `id`, so nothing forced the
    // two paths to agree and the DM could ship the reverse order. Both now run
    // the same resolver.
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        dmMessage: "Hey {username}! Pick one: {link}",
        linkButtonLabel: "Get my PAYDAY",
        trackedLinks: [
          {
            id: "zzz",
            slug: "bbb222",
            label: "Offer a PAYDAY",
            destinationUrl: "https://yoyaku.io/pass-it-on/",
            position: null,
            createdAt: new Date("2026-01-01T00:00:00.000Z"),
          },
          {
            id: "aaa",
            slug: "aaa111",
            label: "Primary campaign link",
            destinationUrl: "https://yoyaku.io/checkout/?payday=1",
            position: null,
            createdAt: new Date("2026-01-01T00:00:00.000Z"),
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockSendPrivateReplyWithLinkButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Pick one:",
      [
        { title: "Get my PAYDAY", url: "http://localhost:3000/r/aaa111" },
        { title: "Offer a PAYDAY", url: "http://localhost:3000/r/bbb222" },
      ]
    );
  });

  it("should send a two-link campaign exactly as before (no third button)", async () => {
    // No `position` at all: these rows are written the way every existing
    // campaign's links were, and their creation order is the button order.
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        dmMessage: "Hey {username}! Here is the offer: {link}",
        linkButtonLabel: "Get offer",
        trackedLinks: [
          {
            slug: "abc123",
            label: "Primary campaign link",
            destinationUrl: "https://example.com",
            createdAt: new Date("2026-01-01"),
          },
          {
            slug: "def456",
            label: "Book a call",
            destinationUrl: "https://example.com/book",
            createdAt: new Date("2026-01-02"),
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockSendPrivateReplyWithLinkButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Here is the offer:",
      [
        { title: "Get offer", url: "http://localhost:3000/r/abc123" },
        { title: "Book a call", url: "http://localhost:3000/r/def456" },
      ]
    );
  });

  it("should send a follow-gate prompt when a non-follower comments", async () => {
    mockGetUserFollowStatus.mockResolvedValue(false); // not following yet
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        requireFollow: true,
        followPromptMessage: "Follow me first {username}, then tap 👇",
        followPromptButtonLabel: "I'm following ✅",
        trackedLinks: [
          {
            slug: "abc123",
            label: "Primary campaign link",
            destinationUrl: "https://example.com",
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    // The follow prompt goes out with a `followcheck:` postback button; the
    // link is NOT delivered yet.
    expect(mockSendPrivateReplyWithButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Follow me first commenter_user, then tap 👇",
      "I'm following ✅",
      "followcheck:auto_789"
    );
    expect(mockSendPrivateReplyWithLinkButton).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("should skip the prompt and send the link when the commenter already follows", async () => {
    mockGetUserFollowStatus.mockResolvedValue(true); // already following
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        requireFollow: true,
        followPromptMessage: "Follow me first, then tap 👇",
        followPromptButtonLabel: "I'm following ✅",
        dmMessage: "Hey {username}! Here is the offer: {link}",
        linkButtonLabel: "Get offer",
        trackedLinks: [
          {
            slug: "abc123",
            label: "Primary campaign link",
            destinationUrl: "https://example.com",
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    // Confirmed follower: no prompt, link delivered right away.
    expect(mockSendPrivateReplyWithButton).not.toHaveBeenCalled();
    expect(mockSendPrivateReplyWithLinkButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Here is the offer:",
      [{ title: "Get offer", url: "http://localhost:3000/r/abc123" }]
    );
  });

  it("should send the opening DM first (routing to the follow check) when both opening DM and follow-gate are on", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        openingDmEnabled: true,
        openingDmMessage: "Hey {username}, welcome!",
        openingDmButtonLabel: "Get the link",
        requireFollow: true,
        followPromptButtonLabel: "I'm following ✅",
        trackedLinks: [
          {
            slug: "abc123",
            label: "Primary campaign link",
            destinationUrl: "https://example.com",
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    // Opening DM goes out first; its button routes into the follow check.
    expect(mockSendPrivateReplyWithButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user, welcome!",
      "Get the link",
      "followcheck:auto_789"
    );
    // Follow status is verified on the tap, not at comment time.
    expect(mockGetUserFollowStatus).not.toHaveBeenCalled();
    expect(mockSendPrivateReplyWithLinkButton).not.toHaveBeenCalled();
  });

  it("should deliver the next DM from a read fallback when no button tap has sent it yet", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      trackedLinks: [],
    });

    const processor = getProcessor();
    await processor(
      createMockPostbackJob({
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        payload: "reveal:auto_789",
        fallback: true,
      })
    );

    expect(mockPrisma.dmLog.findUnique).toHaveBeenCalledWith({
      where: {
        automationId_commentId: {
          automationId: "auto_789",
          commentId: "reveal:commenter_999",
        },
      },
    });
    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
  });

  it("should not deliver a read fallback when the button tap already sent the reveal", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      trackedLinks: [],
    });
    mockPrisma.dmLog.findUnique.mockResolvedValue({
      id: "existing_reveal",
      status: "SENT",
    });

    const processor = getProcessor();
    await processor(
      createMockPostbackJob({
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        payload: "reveal:auto_789",
        fallback: true,
      })
    );

    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("should not let a read fallback bypass the follow gate", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      requireFollow: true,
      trackedLinks: [],
    });
    mockGetUserFollowStatus.mockResolvedValue(false); // still not following

    const processor = getProcessor();
    await processor(
      createMockPostbackJob({
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        payload: "reveal:auto_789",
        fallback: true,
      })
    );

    // Non-follower on a read fallback: no link, and no re-prompt spam either.
    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(mockSendDirectMessageWithButton).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("should deliver a follow-gated read fallback once the user follows", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      requireFollow: true,
      trackedLinks: [],
    });
    mockGetUserFollowStatus.mockResolvedValue(true);

    const processor = getProcessor();
    await processor(
      createMockPostbackJob({
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        payload: "reveal:auto_789",
        fallback: true,
      })
    );

    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
  });
});

describe("DM Worker — exact inbound keyword", () => {
  it("sends the tracked link as a direct-message button", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([mockInboundAutomation]);
    const processor = getProcessor();

    await processor(createMockInboundJob());

    expect(mockSendDirectMessageWithLinkButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      mockInboundAutomation.dmMessage,
      [
        {
          title: "Pre-order MB059",
          url: "http://localhost:3000/r/mb059-link",
        },
      ]
    );
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SENT" }),
      })
    );
  });

  it("falls back to a direct text message containing the tracked URL", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([mockInboundAutomation]);
    mockSendDirectMessageWithLinkButton.mockRejectedValueOnce(
      new MetaApiError(100, undefined, undefined, "template rejected")
    );
    const processor = getProcessor();

    await processor(createMockInboundJob());

    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      expect.stringContaining("http://localhost:3000/r/mb059-link")
    );
  });

  it("does not retry inline when the button delivery outcome is unknown", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([mockInboundAutomation]);
    mockSendDirectMessageWithLinkButton.mockRejectedValueOnce(
      new Error("network connection reset")
    );
    const processor = getProcessor();

    await expect(processor(createMockInboundJob())).rejects.toThrow(
      "network connection reset"
    );

    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(mockReleaseWorkspaceDMReservation).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "SENDING",
          errorMessage: expect.stringContaining("Delivery outcome unknown"),
        }),
      })
    );
  });

  it("skips jobs outside Meta's 24-hour window", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([mockInboundAutomation]);
    const receivedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const processor = getProcessor();

    await processor(createMockInboundJob({ receivedAt }));

    expect(mockPrisma.dmLog.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          status: "SKIPPED_WINDOW_EXPIRED",
        }),
      })
    );
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
  });

  it("does not send twice for the same campaign and user", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([mockInboundAutomation]);
    mockPrisma.dmLog.findUnique.mockResolvedValue({
      id: "existing_inbound",
      status: "SENT",
    });
    const processor = getProcessor();

    await processor(createMockInboundJob({ metaMessageId: "mid_repeat" }));

    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
  });

  it("does not retry an inbound delivery with an unknown outcome", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([mockInboundAutomation]);
    mockPrisma.dmLog.findUnique.mockResolvedValue({
      id: "existing_inbound",
      status: "SENDING",
    });
    const processor = getProcessor();

    await processor(createMockInboundJob({ metaMessageId: "mid_repeat" }));

    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
  });

  it("claims a failed delivery atomically before trying again", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([mockInboundAutomation]);
    mockPrisma.dmLog.findUnique.mockResolvedValue({
      id: "existing_inbound",
      status: "FAILED",
      attempts: 2,
      updatedAt: new Date(),
    });
    mockPrisma.dmLog.updateMany.mockResolvedValueOnce({ count: 0 });
    const processor = getProcessor();

    await processor(createMockInboundJob({ metaMessageId: "mid_concurrent" }));

    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
  });

  it("schedules recovery instead of wedging behind a fresh preflight claim", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([mockInboundAutomation]);
    mockPrisma.dmLog.findUnique.mockResolvedValue({
      id: "existing_inbound",
      status: "PENDING",
      attempts: 1,
      updatedAt: new Date(),
    });
    const processor = getProcessor();

    await processor(createMockInboundJob({ metaMessageId: "mid_recover" }));

    expect(mockQueueAdd).toHaveBeenCalledWith(
      "process-inbound-message",
      expect.objectContaining({ claimRecoveryAttempt: 1 }),
      expect.objectContaining({
        jobId: expect.stringContaining("claim_recovery_1"),
      })
    );
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
  });

  it("reclaims an expired preflight lease using compare-and-swap", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([mockInboundAutomation]);
    mockPrisma.dmLog.findUnique.mockResolvedValue({
      id: "existing_inbound",
      status: "PENDING",
      attempts: 1,
      updatedAt: new Date(Date.now() - 3 * 60 * 1000),
    });
    const processor = getProcessor();

    await processor(createMockInboundJob({ metaMessageId: "mid_stale" }));

    expect(mockPrisma.dmLog.updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({
          id: "existing_inbound",
          status: "PENDING",
          attempts: 1,
        }),
      })
    );
    expect(mockSendDirectMessageWithLinkButton).toHaveBeenCalledTimes(1);
  });

  it("honors the workspace DM quota", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([mockInboundAutomation]);
    mockReserveWorkspaceDMSend.mockResolvedValue({
      allowed: false,
      reserved: false,
      remaining: 0,
      limit: 100,
      periodStart: usagePeriodStart,
    });
    const processor = getProcessor();

    await processor(createMockInboundJob());

    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SKIPPED_PLAN_LIMIT" }),
      })
    );
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
  });

  it("requeues safely when the account rate limit is temporarily full", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([mockInboundAutomation]);
    mockReserveDMSlot.mockResolvedValue({
      allowed: false,
      currentCount: 190,
      remainingDMs: 0,
      shouldRequeue: true,
      requeueDelayMs: 1800000,
      shouldSkip: false,
      reserved: false,
    });
    const processor = getProcessor();

    await processor(createMockInboundJob());

    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledWith(
      "workspace_123",
      usagePeriodStart
    );
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "process-inbound-message",
      expect.objectContaining({ requeueAttempt: 1 }),
      expect.objectContaining({ delay: 1800000 })
    );
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
  });

  it("fails closed when active keyword ownership becomes ambiguous", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      mockInboundAutomation,
      { ...mockInboundAutomation, id: "auto_inbound_2" },
    ]);
    const processor = getProcessor();

    await processor(createMockInboundJob());

    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ level: "WARNING" }),
      })
    );
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
    expect(mockIngestSavInboundEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        metaMessageId: "mid_mb059",
        text: "MB059",
      })
    );
  });
});

describe("dispatch activation recheck", () => {
  it("blocks an opening DM when staff pause after the initial queue read", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([{ ...mockAutomation,
      openingDmEnabled: true, openingDmMessage: "Open", openingDmButtonLabel: "Get link" }]);
    mockPrisma.automation.findUnique.mockResolvedValue({ ...mockAutomation, isActive: false });
    await expect(getProcessor()(createMockJob())).rejects.toThrow("inactive");
    expect(mockSendPrivateReplyWithButton).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });
  it("blocks a queued reveal when staff pause after the postback read", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(mockAutomation);
    mockPrisma.automation.findUnique.mockResolvedValue({ ...mockAutomation, isActive: false });
    await expect(getProcessor()(createMockPostbackJob())).rejects.toThrow("inactive");
    expect(mockSendDirectMessage).not.toHaveBeenCalled();
  });
  it("checks again before an appreciation follow-up", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({ ...mockAutomation,
      followUpEnabled: true, followUpMessage: "Thanks" });
    mockPrisma.automation.findUnique.mockResolvedValueOnce(mockAutomation)
      .mockResolvedValue({ ...mockAutomation, isActive: false });
    await getProcessor()(createMockPostbackJob());
    expect(mockSendDirectMessage).toHaveBeenCalledTimes(1);
  });
});
