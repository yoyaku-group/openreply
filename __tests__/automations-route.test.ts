import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const {
  mockPrisma,
  mockGetMediaById,
  mockDecryptToken,
  mockAssertCommentCapability,
  mockAssertMessageCapability,
} = vi.hoisted(() => ({
  mockPrisma: {
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
    workspace: { findUnique: vi.fn() },
    instagramAccount: { findFirst: vi.fn() },
    automation: {
      findMany: vi.fn(),
      create: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
    },
    trackedLink: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
  },
  mockGetMediaById: vi.fn(),
  mockDecryptToken: vi.fn(),
  mockAssertCommentCapability: vi.fn(),
  mockAssertMessageCapability: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({ getCurrentWorkspaceId: vi.fn() }));
vi.mock("@/lib/workspace-access", () => ({
  getCurrentWorkspaceContext: vi.fn(async () => ({
    workspaceId: "workspace_1",
    role: "OWNER",
  })),
  canManageCampaigns: vi.fn(() => true),
}));
vi.mock("@/lib/meta/client", () => ({ getMediaById: mockGetMediaById }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: mockDecryptToken }));
vi.mock("@/lib/meta/capabilities", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/meta/capabilities")>();
  return {
    ...actual,
    assertInstagramCommentCapability: mockAssertCommentCapability,
    assertInstagramMessageCapability: mockAssertMessageCapability,
  };
});

import { PATCH, POST } from "@/app/api/automations/route";
import { InstagramCapabilityBlockedError } from "@/lib/meta/capabilities";
import { Prisma } from "@/app/generated/prisma/client";

function request(body: Record<string, unknown>) {
  return new Request("http://localhost/api/automations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function patchRequest(id: string, body: Record<string, unknown>) {
  return new NextRequest(`http://localhost/api/automations?id=${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const commentCampaign = {
  name: "Comment campaign",
  instagramAccountId: "account_1",
  postId: "media_1",
  keywords: ["LINK"],
  dmMessage: "Here is the link.",
  isActive: false,
};

const existingCommentCampaign = {
  id: "automation_existing",
  workspaceId: "workspace_1",
  instagramAccountId: "account_1",
  triggerType: "COMMENT",
  postId: "media_1",
  postUrl: "https://instagram.com/p/example/",
  pendingNextReel: false,
  matchAnyPost: false,
  keywords: ["LINK"],
  matchAnyWord: false,
  dmMessage: "Here is the link.",
  openingDmEnabled: false,
  openingDmMessage: null,
  openingDmButtonLabel: null,
  isActive: true,
  instagramAccount: {
    id: "account_1",
    username: "minibarmusic",
    workspaceId: "workspace_1",
    accessToken: "encrypted_token",
    archivedAt: null,
  },
  trackedLinks: [
    { destinationUrl: "https://yoyaku.io/release/abc001/" },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("ATTACH_NEXT_REEL_ENABLED", "true");
  mockPrisma.workspace.findUnique.mockResolvedValue({ id: "workspace_1" });
  mockPrisma.instagramAccount.findFirst.mockResolvedValue({
    id: "account_1",
    workspaceId: "workspace_1",
    username: "minibarmusic",
    accessToken: "encrypted_token",
    archivedAt: null,
  });
  mockPrisma.automation.findMany.mockResolvedValue([]);
  mockPrisma.automation.findFirst.mockResolvedValue(null);
  mockPrisma.automation.create.mockImplementation(async ({ data }) => ({
    id: "automation_new",
    ...data,
    trackedLinks: [],
  }));
  mockPrisma.automation.update.mockImplementation(async ({ data }) => ({
    ...existingCommentCampaign,
    ...data,
  }));
  // Link-slot resolution reads the campaign's links; nothing by default.
  mockPrisma.trackedLink.findMany.mockResolvedValue([]);
  mockPrisma.trackedLink.create.mockResolvedValue({ id: "link_created" });
  // The route awaits `.catch` on delete, so it needs a promise by default.
  mockPrisma.trackedLink.delete.mockResolvedValue({ id: "link_deleted" });
  mockPrisma.$executeRaw.mockResolvedValue(0);
  // Catalogue conflict checks run as normalized-SQL queries; no conflicts by
  // default, individual tests override per call.
  mockPrisma.$queryRaw.mockResolvedValue([]);
  mockPrisma.$transaction.mockImplementation(
    async (callback: (tx: typeof mockPrisma) => Promise<unknown>) =>
      callback(mockPrisma)
  );
  mockDecryptToken.mockReturnValue("decrypted_token");
  mockGetMediaById.mockResolvedValue({ id: "media_1" });
  mockAssertCommentCapability.mockResolvedValue(undefined);
  mockAssertMessageCapability.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/automations trigger modes", () => {
  it("keeps omitted triggerType backward-compatible with comments", async () => {
    const response = await POST(request(commentCampaign) as never);
    expect(response.status).toBe(201);
    expect(mockPrisma.automation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ triggerType: "COMMENT" }),
      })
    );
  });

  it("creates a paused inbound campaign and clears comment-only fields", async () => {
    const response = await POST(
      request({
        name: "MB059 DM keyword",
        instagramAccountId: "account_1",
        triggerType: "INBOUND_DM",
        keywords: ["MB059"],
        dmMessage: "MB059 is available to pre-order.",
        openingDmEnabled: true,
        openingDmMessage: "Opening",
        openingDmButtonLabel: "Continue",
        publicReplyEnabled: true,
        publicReplyMessages: ["Sent"],
        requireFollow: true,
        followUpEnabled: true,
        isActive: false,
      }) as never
    );

    expect(response.status).toBe(201);
    expect(mockPrisma.automation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          triggerType: "INBOUND_DM",
          postId: null,
          matchAnyPost: false,
          pendingNextReel: false,
          matchAnyWord: false,
          openingDmEnabled: false,
          publicReplyEnabled: false,
          requireFollow: false,
          followUpEnabled: false,
          isActive: false,
        }),
      })
    );
  });

  it("stores no catalogue reference on an inbound campaign", async () => {
    const response = await POST(
      request({
        name: "MB059 DM keyword",
        instagramAccountId: "account_1",
        triggerType: "INBOUND_DM",
        keywords: ["MB059"],
        // A comment-scope reference on an inbound trigger is meaningless; the
        // stored row must not carry it.
        pendingNextReel: true,
        catnoTag: "MB059",
        trackedDestinationUrl: "https://yoyaku.io/release/mb059/",
        dmMessage: "MB059 is available to pre-order.",
        isActive: false,
      }) as never
    );

    expect(response.status).toBe(201);
    expect(mockPrisma.automation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          triggerType: "INBOUND_DM",
          catnoTag: null,
          pendingNextReel: false,
        }),
      })
    );
  });

  it("rejects sentences and any-word matching for inbound campaigns", async () => {
    const response = await POST(
      request({
        name: "Unsafe inbound",
        instagramAccountId: "account_1",
        triggerType: "INBOUND_DM",
        keywords: ["send MB059"],
        matchAnyWord: true,
        dmMessage: "Link",
        isActive: false,
      }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.details.fieldErrors.keywords).toBeDefined();
    expect(payload.details.fieldErrors.matchAnyWord).toBeDefined();
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("returns 409 when an active inbound keyword overlaps", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { id: "existing", name: "Existing", keywords: ["#mb059."] },
    ]);

    const response = await POST(
      request({
        name: "MB059 DM keyword",
        instagramAccountId: "account_1",
        triggerType: "INBOUND_DM",
        keywords: ["MB059"],
        dmMessage: "Link",
        isActive: true,
      }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("INBOUND_KEYWORD_CONFLICT");
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("refuses activation when the selected account cannot read the post", async () => {
    mockGetMediaById.mockRejectedValue(new Error("Unsupported get request"));

    const response = await POST(
      request({ ...commentCampaign, isActive: true }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("POST_NOT_ACCESSIBLE");
    expect(payload.error).toContain("@minibarmusic");
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });
});

describe("POST /api/automations pending-next guard", () => {
  const pendingNextCampaign = {
    name: "Next post campaign",
    instagramAccountId: "account_1",
    pendingNextReel: true,
    keywords: ["LINK"],
    dmMessage: "Here is the link.",
    isActive: false,
  };

  it("creates the campaign when no other campaign waits for the next post", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(null);

    const response = await POST(request(pendingNextCampaign) as never);

    expect(response.status).toBe(201);
    expect(mockPrisma.$executeRaw).toHaveBeenCalled();
    expect(mockPrisma.automation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ pendingNextReel: true, postId: null }),
      })
    );
  });

  it("returns 409 when another campaign already waits for the next post", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({
      id: "other",
      name: "Elina instore",
    });

    const response = await POST(request(pendingNextCampaign) as never);
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("PENDING_NEXT_CONFLICT");
    expect(payload.error).toContain("Elina instore");
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/automations trigger safety", () => {
  it("does not re-check Meta for an unrelated edit to an active campaign", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(existingCommentCampaign);

    const response = await PATCH(
      patchRequest("automation_existing", { dmMessage: "Updated copy" }) as never
    );

    expect(response.status).toBe(200);
    expect(mockGetMediaById).not.toHaveBeenCalled();
    expect(mockPrisma.automation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ dmMessage: "Updated copy" }),
      })
    );
  });

  it("re-checks Meta when a paused specific-post campaign is activated", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...existingCommentCampaign,
      isActive: false,
    });
    mockGetMediaById.mockRejectedValue(new Error("Unsupported get request"));

    const response = await PATCH(
      patchRequest("automation_existing", { isActive: true }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("POST_NOT_ACCESSIBLE");
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("clears comment-only state when switching to inbound DM", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...existingCommentCampaign,
      isActive: false,
      keywords: [],
      matchAnyWord: true,
      openingDmEnabled: true,
      openingDmMessage: "Opening",
      openingDmButtonLabel: "Continue",
    });

    const response = await PATCH(
      patchRequest("automation_existing", {
        triggerType: "INBOUND_DM",
        keywords: ["MB059"],
      }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.automation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          triggerType: "INBOUND_DM",
          matchAnyWord: false,
          postId: null,
          pendingNextReel: false,
          openingDmEnabled: false,
        }),
      })
    );
  });

  it("serializes active inbound keyword writes and returns conflicts", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...existingCommentCampaign,
      triggerType: "INBOUND_DM",
      postId: null,
      postUrl: null,
      keywords: ["MB059"],
      isActive: false,
    });
    mockPrisma.automation.findMany.mockResolvedValue([
      { id: "other", name: "Other", keywords: ["#mb059."] },
    ]);

    const response = await PATCH(
      patchRequest("automation_existing", { isActive: true }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("INBOUND_KEYWORD_CONFLICT");
    expect(mockPrisma.$executeRaw).toHaveBeenCalled();
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("arms the next post or reel when no other campaign waits", async () => {
    mockPrisma.automation.findFirst
      .mockResolvedValueOnce(existingCommentCampaign)
      .mockResolvedValueOnce(null);

    const response = await PATCH(
      patchRequest("automation_existing", {
        pendingNextReel: true,
        postId: null,
      }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.automation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ pendingNextReel: true }),
      })
    );
  });

  it("returns 409 when another campaign already waits for the next post", async () => {
    mockPrisma.automation.findFirst
      .mockResolvedValueOnce(existingCommentCampaign)
      .mockResolvedValueOnce({ id: "other", name: "Elina instore" });

    const response = await PATCH(
      patchRequest("automation_existing", {
        pendingNextReel: true,
        postId: null,
      }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("PENDING_NEXT_CONFLICT");
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("refuses to re-arm a catalogue campaign that already bound", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce({
      ...existingCommentCampaign,
      catnoTag: "TO001",
      pendingNextReel: false,
      isActive: false,
    });

    const response = await PATCH(
      patchRequest("automation_existing", {
        pendingNextReel: true,
        postId: null,
      }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("CATALOGUE_REARM_BLOCKED");
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });
});

const cataloguePayload = (overrides: Record<string, unknown> = {}) => ({
  name: "ABC001 release",
  instagramAccountId: "account_1",
  triggerType: "COMMENT",
  pendingNextReel: true,
  postId: null,
  catnoTag: "#ABC001",
  keywords: ["LINK"],
  dmMessage: "Here is the link.",
  trackedDestinationUrl: "https://yoyaku.io/release/abc001/",
  isActive: false,
  ...overrides,
});

const waitingCatalogue = (overrides: Record<string, unknown> = {}) => ({
  ...existingCommentCampaign,
  postId: null,
  postUrl: null,
  pendingNextReel: true,
  catnoTag: "ABC001",
  isActive: false,
  ...overrides,
});

const attachedCatalogue = (overrides: Record<string, unknown> = {}) => ({
  ...existingCommentCampaign,
  pendingNextReel: false,
  catnoTag: "ABC001",
  isActive: true,
  ...overrides,
});

const calendarCampaign = (overrides: Record<string, unknown> = {}) => ({
  ...existingCommentCampaign,
  source: "CALENDAR",
  lifecycle: "READY",
  pendingNextReel: false,
  catnoTag: "ABC001",
  isActive: true,
  ...overrides,
});

describe("POST /api/automations catalogue scope", () => {
  it("round-trips a canonical catalogue tag and its destination link", async () => {
    const response = await POST(
      request(cataloguePayload({ catnoTag: "  #abc001  " })) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(201);
    expect(payload.data.catnoTag).toBe("ABC001");
    expect(mockPrisma.automation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          catnoTag: "ABC001",
          pendingNextReel: true,
          postId: null,
          isActive: false,
        }),
      })
    );
    const createArgs = mockPrisma.automation.create.mock.calls[0][0];
    expect(createArgs.data.trackedLinks.create).toEqual([
      expect.objectContaining({
        destinationUrl:
          "https://yoyaku.io/release/abc001/?utm_source=instagram&utm_medium=dm&utm_campaign=abc001",
      }),
    ]);
  });

  it("stores a separator reference in canonical form and tags its link", async () => {
    const response = await POST(
      request(cataloguePayload({ catnoTag: "LM-02", name: "LM02 release" })) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(201);
    expect(payload.data.catnoTag).toBe("LM02");
    expect(mockPrisma.automation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          catnoTag: "LM02",
          pendingNextReel: true,
        }),
      })
    );
    const createArgs = mockPrisma.automation.create.mock.calls[0][0];
    expect(createArgs.data.trackedLinks.create[0].destinationUrl).toBe(
      "https://yoyaku.io/release/abc001/?utm_source=instagram&utm_medium=dm&utm_campaign=lm02",
    );
  });

  it("rejects characters outside the accepted reference set", async () => {
    const response = await POST(
      request(cataloguePayload({ catnoTag: "#LM.02" })) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.details.fieldErrors.catnoTag).toBeDefined();
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("rejects a reference without a digit", async () => {
    const response = await POST(
      request(cataloguePayload({ catnoTag: "#VINYL" })) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.details.fieldErrors.catnoTag).toBeDefined();
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("requires a destination link even for a catalogue draft", async () => {
    const response = await POST(
      request(cataloguePayload({ trackedDestinationUrl: "" })) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.details.fieldErrors.trackedDestinationUrl).toBeDefined();
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("allows different catalogue references to wait together", async () => {
    const first = await POST(request(cataloguePayload()) as never);
    const second = await POST(
      request(cataloguePayload({ name: "ABC002 release", catnoTag: "ABC002" })) as never
    );

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(mockPrisma.automation.create).toHaveBeenCalledTimes(2);
  });

  it("rejects a normalized duplicate including when both are drafts", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([
      {
        id: "draft_abc001",
        name: "ABC001 draft",
        source: "MANUAL",
        lifecycle: "ACTIVE",
        isActive: false,
      },
    ]);

    const response = await POST(
      request(cataloguePayload({ catnoTag: "#abc001" })) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("CATALOGUE_REF_CONFLICT");
    expect(payload.conflict).toMatchObject({ id: "draft_abc001" });
    expect(payload.conflictUrl).toBe("/campaigns/draft_abc001");
    // The conflict query compares the canonical form of the STORED value, so
    // legacy rows holding separators conflict with the canonical request.
    const [template, ...params] = mockPrisma.$queryRaw.mock.calls[0];
    const sql = template.join("?");
    expect(sql).toContain(
      `upper(regexp_replace("catnoTag", '[^A-Za-z0-9]', '', 'g')) = ?`
    );
    expect(sql).toContain(`"pendingNextReel" = true`);
    expect(params).toContain("ABC001");
    expect(params).toContain("account_1");
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("rejects a Calendar campaign that is still unbound for the same reference", async () => {
    mockPrisma.$queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "calendar_abc001",
          name: "Calendar ABC001",
          source: "CALENDAR",
          lifecycle: "READY",
          isActive: false,
        },
      ]);

    const response = await POST(request(cataloguePayload()) as never);
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("CALENDAR_CAMPAIGN_CONFLICT");
    expect(payload.conflict.id).toBe("calendar_abc001");
    expect(payload.conflictUrl).toBe("/campaigns/calendar_abc001");
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("allows a draft but refuses to arm while the attach binder is disabled", async () => {
    vi.stubEnv("ATTACH_NEXT_REEL_ENABLED", "false");

    const draft = await POST(request(cataloguePayload()) as never);
    expect(draft.status).toBe(201);

    const armed = await POST(
      request(cataloguePayload({ isActive: true, name: "Armed ABC001" })) as never
    );
    const payload = await armed.json();

    expect(armed.status).toBe(409);
    expect(payload.code).toBe("CATALOGUE_BINDING_DISABLED");
  });

  it("refuses to arm when Instagram comment capability is blocked", async () => {
    mockAssertCommentCapability.mockRejectedValue(
      new InstagramCapabilityBlockedError(
        "account_1",
        "minibarmusic",
        "COMMENTS",
        ["missing instagram_business_manage_comments"]
      )
    );

    const response = await POST(
      request(cataloguePayload({ isActive: true })) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("INSTAGRAM_CAPABILITY_BLOCKED");
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/automations catalogue scope", () => {
  it("adds a catalogue tag and requires its destination link", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce({
      ...existingCommentCampaign,
      postId: null,
      postUrl: null,
      pendingNextReel: true,
      catnoTag: null,
      isActive: false,
      trackedLinks: [],
    });

    const response = await PATCH(
      patchRequest("automation_existing", {
        catnoTag: "#abc001",
        pendingNextReel: true,
        postId: null,
        trackedDestinationUrl: "https://yoyaku.io/release/abc001/",
      }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.automation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          catnoTag: "ABC001",
          pendingNextReel: true,
          postId: null,
        }),
      })
    );
  });

  it("clears the tag when switching away from a waiting catalogue target", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(waitingCatalogue());

    const response = await PATCH(
      patchRequest("automation_existing", {
        catnoTag: null,
        pendingNextReel: false,
        postId: "media_1",
      }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.automation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          catnoTag: null,
          pendingNextReel: false,
          postId: "media_1",
        }),
      })
    );
  });

  it("clears the tag when switching to generic next-post mode", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(waitingCatalogue());

    const response = await PATCH(
      patchRequest("automation_existing", {
        catnoTag: null,
        pendingNextReel: true,
        postId: null,
      }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.automation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          catnoTag: null,
          pendingNextReel: true,
        }),
      })
    );
    const genericConflictCheck = mockPrisma.automation.findFirst.mock.calls.find(
      ([args]) => args.where?.pendingNextReel === true && args.where?.catnoTag === null
    );
    expect(genericConflictCheck).toBeDefined();
  });

  it("preserves the tag on an ordinary edit and excludes self from conflicts", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(waitingCatalogue());

    const response = await PATCH(
      patchRequest("automation_existing", { dmMessage: "Updated copy" }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.automation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          dmMessage: "Updated copy",
          catnoTag: "ABC001",
        }),
      })
    );
    const [template, ...params] = mockPrisma.$queryRaw.mock.calls[0];
    const sql = template.join("?");
    expect(sql).toContain(`"pendingNextReel" = true`);
    expect(sql).toContain(`"lifecycle" <> 'ARCHIVED'`);
    expect(params).toContain("account_1");
    expect(params).toContain("ABC001");
    // The edited campaign itself is excluded from its own conflict check.
    expect(params).toContain("automation_existing");
  });

  it("keeps a bound catalogue campaign's tag on ordinary edits", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(attachedCatalogue());

    const response = await PATCH(
      patchRequest("automation_existing", { dmMessage: "Updated copy" }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.automation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ catnoTag: "ABC001" }),
      })
    );
    const updateArgs = mockPrisma.automation.update.mock.calls[0][0];
    expect(updateArgs.data.pendingNextReel).not.toBe(true);
  });

  it("refuses to re-arm a bound catalogue campaign", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(attachedCatalogue());

    const response = await PATCH(
      patchRequest("automation_existing", {
        pendingNextReel: true,
        postId: null,
      }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("CATALOGUE_REARM_BLOCKED");
  });

  it("refuses to change the reference of a bound catalogue campaign", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(attachedCatalogue());

    const response = await PATCH(
      patchRequest("automation_existing", { catnoTag: "ABC002" }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("CATALOGUE_TAG_IMMUTABLE");
  });

  it("keeps Calendar's publication binding immutable", async () => {
    for (const change of [
      { triggerType: "INBOUND_DM" },
      { postId: "media_2" },
      { catnoTag: "ABC002" },
      { trackedDestinationUrl: "https://example.com/other" },
    ]) {
      mockPrisma.automation.findFirst.mockResolvedValueOnce(calendarCampaign());
      const response = await PATCH(
        patchRequest("automation_existing", change) as never
      );
      const payload = await response.json();
      expect(response.status, JSON.stringify(change)).toBe(409);
      expect(payload.code).toBe("CALENDAR_BINDING_IMMUTABLE");
    }
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("writes a Calendar campaign's destination without UTM parameters", async () => {
    // Calendar owns the destination: sync-calendar-intents compares the
    // stored URL against the intent, so a UTM'd rewrite would deactivate the
    // campaign on the next sync. A copy edit resubmitting the unchanged URL
    // must store it byte for byte.
    mockPrisma.automation.findFirst.mockResolvedValueOnce(calendarCampaign());
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce([
      { id: "link_1", position: 0, createdAt: new Date("2026-01-01") },
    ]);

    const response = await PATCH(
      patchRequest("automation_existing", {
        trackedDestinationUrl: "https://yoyaku.io/release/abc001/",
      }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.trackedLink.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "link_1" },
        data: expect.objectContaining({
          destinationUrl: "https://yoyaku.io/release/abc001/",
        }),
      })
    );
    const updateData = mockPrisma.trackedLink.update.mock.calls[0][0].data;
    expect(updateData.destinationUrl).not.toContain("utm_");
  });

  it("accepts an any-word matcher on a Calendar campaign", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      calendarCampaign({ matchAnyWord: false, keywords: [] })
    );
    const response = await PATCH(
      patchRequest("automation_existing", {
        matchAnyWord: true,
        keywords: [],
      }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.automation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ matchAnyWord: true }),
      })
    );
  });

  it("refuses to activate a Calendar campaign where a manual campaign is already bound", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      calendarCampaign({ isActive: false, lifecycle: "READY" })
    );
    mockPrisma.$queryRaw.mockResolvedValueOnce([
      {
        id: "manual_abc001",
        name: "Manual ABC001",
        source: "MANUAL",
        lifecycle: "ACTIVE",
        isActive: true,
      },
    ]);

    const response = await PATCH(
      patchRequest("automation_existing", { isActive: true }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("CALENDAR_CAMPAIGN_CONFLICT");
    expect(payload.conflict.id).toBe("manual_abc001");
    expect(payload.conflictUrl).toBe("/campaigns/manual_abc001");
    const [template, ...params] = mockPrisma.$queryRaw.mock.calls[0];
    const sql = template.join("?");
    expect(sql).toContain(`"postId" = ?`);
    expect(sql).toContain(`"isActive" = true`);
    expect(params).toContain("media_1");
    expect(params).toContain("ABC001");
    expect(params).toContain("automation_existing");
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("still allows pausing a Calendar campaign", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(calendarCampaign());

    const response = await PATCH(
      patchRequest("automation_existing", { isActive: false }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.automation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isActive: false, catnoTag: "ABC001" }),
      })
    );
  });

  it("allows a draft edit while the binder is disabled", async () => {
    vi.stubEnv("ATTACH_NEXT_REEL_ENABLED", "false");
    mockPrisma.automation.findFirst.mockResolvedValueOnce(waitingCatalogue());

    const response = await PATCH(
      patchRequest("automation_existing", { dmMessage: "Updated copy" }) as never
    );

    expect(response.status).toBe(200);
  });

  it("still allows pausing when capability checks fail", async () => {
    mockAssertCommentCapability.mockRejectedValue(
      new InstagramCapabilityBlockedError(
        "account_1",
        "minibarmusic",
        "COMMENTS",
        ["missing permission"]
      )
    );
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      waitingCatalogue({ isActive: true })
    );

    const response = await PATCH(
      patchRequest("automation_existing", { isActive: false }) as never
    );

    expect(response.status).toBe(200);
    expect(mockAssertCommentCapability).not.toHaveBeenCalled();
  });

  it("refuses to arm a draft while the binder is disabled", async () => {
    vi.stubEnv("ATTACH_NEXT_REEL_ENABLED", "false");
    mockPrisma.automation.findFirst.mockResolvedValueOnce(waitingCatalogue());

    const response = await PATCH(
      patchRequest("automation_existing", { isActive: true }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("CATALOGUE_BINDING_DISABLED");
  });

  it("refuses to arm a draft when capability checks fail", async () => {
    mockAssertCommentCapability.mockRejectedValue(
      new InstagramCapabilityBlockedError(
        "account_1",
        "minibarmusic",
        "COMMENTS",
        ["missing permission"]
      )
    );
    mockPrisma.automation.findFirst.mockResolvedValueOnce(waitingCatalogue());

    const response = await PATCH(
      patchRequest("automation_existing", { isActive: true }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("INSTAGRAM_CAPABILITY_BLOCKED");
  });
});

function commentCampaignWith(
  overrides: Record<string, unknown> = {},
) {
  // `name` is what the DM UTM campaign falls back to when there is no
  // catalogue reference, so every fixture that writes a link needs one.
  return {
    name: "Comment campaign",
    ...existingCommentCampaign,
    ...overrides,
  };
}

describe("POST /api/automations link slots", () => {
  it("creates a campaign with a third link in slot 2", async () => {
    const response = await POST(
      request({
        ...commentCampaign,
        trackedDestinationUrl: "https://yoyaku.io/checkout/?payday=1",
        linkButtonLabel: "Get my PAYDAY",
        secondaryDestinationUrl: "https://yoyaku.io/pass-it-on/",
        secondaryButtonLabel: "Offer a PAYDAY",
        thirdDestinationUrl: "https://yoyaku.io/inhouse/",
        thirdButtonLabel: "Browse records",
      }) as never
    );

    expect(response.status).toBe(201);
    const createArgs = mockPrisma.automation.create.mock.calls[0][0];
    expect(createArgs.data.trackedLinks.create).toEqual([
      expect.objectContaining({
        label: "Primary campaign link",
        position: 0,
        destinationUrl:
          "https://yoyaku.io/checkout/?payday=1&utm_source=instagram&utm_medium=dm&utm_campaign=comment-campaign",
      }),
      expect.objectContaining({
        label: "Offer a PAYDAY",
        position: 1,
        destinationUrl:
          "https://yoyaku.io/pass-it-on/?utm_source=instagram&utm_medium=dm&utm_campaign=comment-campaign",
      }),
      expect.objectContaining({
        label: "Browse records",
        position: 2,
        destinationUrl:
          "https://yoyaku.io/inhouse/?utm_source=instagram&utm_medium=dm&utm_campaign=comment-campaign",
      }),
    ]);
  });

  it("creates exactly today's two links when no third link is supplied", async () => {
    const response = await POST(
      request({
        ...commentCampaign,
        trackedDestinationUrl: "https://yoyaku.io/checkout/?payday=1",
        linkButtonLabel: "Get my PAYDAY",
        secondaryDestinationUrl: "https://yoyaku.io/pass-it-on/",
        secondaryButtonLabel: "Offer a PAYDAY",
      }) as never
    );

    expect(response.status).toBe(201);
    const createArgs = mockPrisma.automation.create.mock.calls[0][0];
    expect(createArgs.data.trackedLinks.create).toHaveLength(2);
    expect(
      createArgs.data.trackedLinks.create.map((link: { position: number }) => link.position)
    ).toEqual([0, 1]);
  });

  it("rejects a third link that is not a URL", async () => {
    const response = await POST(
      request({
        ...commentCampaign,
        thirdDestinationUrl: "not a url",
      }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.details.fieldErrors.thirdDestinationUrl).toBeDefined();
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("rejects a third button title longer than Meta's 20 characters", async () => {
    const response = await POST(
      request({
        ...commentCampaign,
        thirdDestinationUrl: "https://yoyaku.io/inhouse/",
        thirdButtonLabel: "Browse every record we have",
      }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.details.fieldErrors.thirdButtonLabel).toBeDefined();
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/automations link slots", () => {
  const threeLinks = [
    { id: "link_1", position: 0, createdAt: new Date("2026-01-01"), destinationUrl: "https://yoyaku.io/checkout/" },
    { id: "link_2", position: 1, createdAt: new Date("2026-01-02"), destinationUrl: "https://yoyaku.io/pass-it-on/" },
    { id: "link_3", position: 2, createdAt: new Date("2026-01-03"), destinationUrl: "https://yoyaku.io/inhouse/" },
  ];

  it("adds the third link to a campaign that only had two", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: threeLinks.slice(0, 2) })
    );

    const response = await PATCH(
      patchRequest("automation_existing", {
        thirdDestinationUrl: "https://yoyaku.io/inhouse/",
        thirdButtonLabel: "Browse records",
      }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.trackedLink.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        automationId: "automation_existing",
        label: "Browse records",
        position: 2,
        destinationUrl:
          "https://yoyaku.io/inhouse/?utm_source=instagram&utm_medium=dm&utm_campaign=comment-campaign",
      }),
    });
  });

  it("keeps slot 2 on its own slug when a slots-0-and-2 campaign is saved unchanged", async () => {
    // The secondary link was removed earlier, so the campaign holds slots 0
    // and 2 only. The form reads slots through linksBySlot, sends slot 2 back
    // as the THIRD url and slot 1 as empty. Nothing about slot 2 changed, so
    // its row — and the /r/<slug> already-sent DMs point at — must survive
    // untouched: no new slug, no delete, no churn in its click history.
    // Stored rows already carry the DM UTM tags creation applied; the form
    // resubmits the untouched URL, which the route must recognise as unchanged.
    const gaps = [
      {
        id: "link_1",
        position: 0,
        createdAt: new Date("2026-01-01"),
        label: "Primary campaign link",
        destinationUrl:
          "https://yoyaku.io/checkout/?payday=1&utm_source=instagram&utm_medium=dm&utm_campaign=comment-campaign",
      },
      {
        id: "link_3",
        position: 2,
        createdAt: new Date("2026-01-03"),
        label: "Browse records",
        destinationUrl:
          "https://yoyaku.io/inhouse/?utm_source=instagram&utm_medium=dm&utm_campaign=comment-campaign",
      },
    ];
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: gaps })
    );
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce(gaps);

    const response = await PATCH(
      patchRequest("automation_existing", {
        trackedDestinationUrl: "https://yoyaku.io/checkout/?payday=1",
        secondaryDestinationUrl: "",
        thirdDestinationUrl: "https://yoyaku.io/inhouse/",
        thirdButtonLabel: "Browse records",
      }) as never
    );

    expect(response.status).toBe(200);
    // No link is recreated and none is deleted: both rows keep their slug.
    expect(mockPrisma.trackedLink.create).not.toHaveBeenCalled();
    expect(mockPrisma.trackedLink.delete).not.toHaveBeenCalled();
    // The unchanged slot-2 row is not even rewritten.
    expect(mockPrisma.trackedLink.update).not.toHaveBeenCalled();
  });

  it("does not rewrite a tracked link whose destination did not change", async () => {
    // Every field is resubmitted exactly as loaded. Writing the same URL back
    // is noise at best; here it is also the thing that would move slot 2 into
    // slot 1 and orphan its slug.
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: threeLinks })
    );
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce(threeLinks);

    const response = await PATCH(
      patchRequest("automation_existing", {
        trackedDestinationUrl: "https://yoyaku.io/checkout/",
        secondaryDestinationUrl: "https://yoyaku.io/pass-it-on/",
        secondaryButtonLabel: "Offer a PAYDAY",
        thirdDestinationUrl: "https://yoyaku.io/inhouse/",
        thirdButtonLabel: "Browse records",
      }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.trackedLink.create).not.toHaveBeenCalled();
    expect(mockPrisma.trackedLink.delete).not.toHaveBeenCalled();
  });

  it("removes the third link and deletes only its tracked link", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: threeLinks })
    );
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce(threeLinks);

    const response = await PATCH(
      patchRequest("automation_existing", { thirdDestinationUrl: "" }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.trackedLink.delete).toHaveBeenCalledTimes(1);
    expect(mockPrisma.trackedLink.delete).toHaveBeenCalledWith({
      where: { id: "link_3" },
    });
    // The primary and secondary links are untouched.
    expect(mockPrisma.trackedLink.update).not.toHaveBeenCalled();
  });

  it("leaves the third link in slot 2 when the secondary one is removed", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: threeLinks })
    );
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce(threeLinks);

    const response = await PATCH(
      patchRequest("automation_existing", { secondaryDestinationUrl: "" }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.trackedLink.delete).toHaveBeenCalledWith({
      where: { id: "link_2" },
    });
    // Slot 2 still belongs to link_3, so nothing is rewritten onto it.
    expect(mockPrisma.trackedLink.update).not.toHaveBeenCalled();
    expect(mockPrisma.trackedLink.create).not.toHaveBeenCalled();
  });

  it("updates a third link in place, keeping its tracked slug", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: threeLinks })
    );
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce(threeLinks);

    const response = await PATCH(
      patchRequest("automation_existing", {
        thirdDestinationUrl: "https://yoyaku.io/back-in-stock/",
        thirdButtonLabel: "More records",
      }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.trackedLink.update).toHaveBeenCalledWith({
      where: { id: "link_3" },
      data: {
        destinationUrl:
          "https://yoyaku.io/back-in-stock/?utm_source=instagram&utm_medium=dm&utm_campaign=comment-campaign",
        label: "More records",
        position: 2,
      },
    });
    expect(mockPrisma.trackedLink.create).not.toHaveBeenCalled();
  });

  it("answers 409 when a concurrent edit already claimed the slot", async () => {
    // The unique index on (automationId, position) is what refuses the second
    // writer; the route must turn that into a reloadable conflict, never a
    // 500 and never two links sharing one button.
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: threeLinks.slice(0, 2) })
    );
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce(threeLinks.slice(0, 2));
    mockPrisma.trackedLink.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("unique constraint", {
        code: "P2002",
        clientVersion: "test",
      })
    );

    const response = await PATCH(
      patchRequest("automation_existing", {
        thirdDestinationUrl: "https://yoyaku.io/inhouse/",
        thirdButtonLabel: "Browse records",
      }) as never
    );
    const payload = await response.json();

    expect(response.status).toBe(409);
    expect(payload.code).toBe("LINK_SLOT_CONFLICT");
  });

  it("pins the retained secondary to slot 1 when the legacy primary is cleared", async () => {
    // Legacy rows carry no position, so slots are inferred from creation order.
    // Clear the primary and leave the secondary alone: without persisting the
    // retained link's slot, the secondary would claim slot 0 on the next read
    // and the worker would put the campaign's PRIMARY title on it.
    const legacy = [
      {
        id: "legacy_primary",
        position: null,
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        label: "Primary campaign link",
        destinationUrl: "https://yoyaku.io/checkout/",
      },
      {
        id: "legacy_secondary",
        position: null,
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
        label: "Offer a PAYDAY",
        destinationUrl: "https://yoyaku.io/pass-it-on/",
      },
    ];
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: legacy })
    );
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce(legacy);

    const response = await PATCH(
      patchRequest("automation_existing", { trackedDestinationUrl: "" }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.trackedLink.delete).toHaveBeenCalledWith({
      where: { id: "legacy_primary" },
    });
    // The retained link is pinned to the slot it resolved into.
    expect(mockPrisma.trackedLink.update).toHaveBeenCalledWith({
      where: { id: "legacy_secondary" },
      data: { position: 1 },
    });
  });

  it("pins legacy slots even when no link is submitted at all", async () => {
    // An ordinary copy-only edit must still freeze the inferred slots.
    const legacy = [
      {
        id: "legacy_a",
        position: null,
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        label: "Primary campaign link",
        destinationUrl: "https://yoyaku.io/a/",
      },
      {
        id: "legacy_b",
        position: null,
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
        label: "Offer a PAYDAY",
        destinationUrl: "https://yoyaku.io/b/",
      },
    ];
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: legacy })
    );
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce(legacy);

    const response = await PATCH(
      patchRequest("automation_existing", { dmMessage: "New copy only." }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.trackedLink.update).toHaveBeenCalledWith({
      where: { id: "legacy_a" },
      data: { position: 0 },
    });
    expect(mockPrisma.trackedLink.update).toHaveBeenCalledWith({
      where: { id: "legacy_b" },
      data: { position: 1 },
    });
  });

  it("leaves the campaign row untouched when the slot write conflicts", async () => {
    // The campaign update and the link writes are one transaction. A lost slot
    // race must leave no copy behind, or a refused edit's DM text would go live
    // next to the other editor's buttons.
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: threeLinks.slice(0, 2) })
    );
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce(threeLinks.slice(0, 2));
    mockPrisma.trackedLink.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("unique constraint", {
        code: "P2002",
        clientVersion: "test",
      })
    );

    const response = await PATCH(
      patchRequest("automation_existing", {
        dmMessage: "New copy that must not go live.",
        thirdDestinationUrl: "https://yoyaku.io/inhouse/",
        thirdButtonLabel: "Browse records",
      }) as never
    );

    expect(response.status).toBe(409);
    // The campaign update ran inside the same transaction that rolled back, so
    // nothing was committed.
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("answers 200 when a concurrent edit already removed the link", async () => {
    // Two edits both read the same row and both decide to clear it. The loser
    // deletes nothing; the button is removed, which is what it asked for, so
    // that must not surface as a 500.
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: threeLinks })
    );
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce(threeLinks);
    mockPrisma.trackedLink.delete.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("record not found", {
        code: "P2025",
        clientVersion: "test",
      })
    );

    const response = await PATCH(
      patchRequest("automation_existing", { thirdDestinationUrl: "" }) as never
    );

    expect(response.status).toBe(200);
  });

  it("answers 409 when a concurrent edit removes the link being updated", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: threeLinks })
    );
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce(threeLinks);
    mockPrisma.trackedLink.update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("record not found", {
        code: "P2025",
        clientVersion: "test",
      })
    );

    const response = await PATCH(
      patchRequest("automation_existing", {
        thirdDestinationUrl: "https://yoyaku.io/back-in-stock/",
      }) as never
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "LINK_SLOT_CONFLICT" });
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("renames the third button without changing its destination", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: threeLinks })
    );
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce(threeLinks);

    const response = await PATCH(
      patchRequest("automation_existing", { thirdButtonLabel: "Find records" }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.trackedLink.update).toHaveBeenCalledWith({
      where: { id: "link_3" },
      data: { destinationUrl: threeLinks[2].destinationUrl, label: "Find records", position: 2 },
    });
  });

  it("keeps the third button label when just its destination changes", async () => {
    const links = [...threeLinks.slice(0, 2), { ...threeLinks[2], label: "Browse records" }];
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: links })
    );
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce(links);

    const response = await PATCH(
      patchRequest("automation_existing", {
        thirdDestinationUrl: "https://yoyaku.io/back-in-stock/",
      }) as never
    );

    expect(response.status).toBe(200);
    expect(mockPrisma.trackedLink.update).toHaveBeenCalledWith({
      where: { id: "link_3" },
      data: expect.objectContaining({ label: "Browse records", position: 2 }),
    });
  });

  it("writes exactly today's primary update when no third link is supplied", async () => {
    mockPrisma.automation.findFirst.mockResolvedValueOnce(
      commentCampaignWith({ trackedLinks: threeLinks.slice(0, 2) })
    );
    mockPrisma.trackedLink.findMany.mockResolvedValueOnce(threeLinks.slice(0, 2));

    const response = await PATCH(
      patchRequest("automation_existing", {
        trackedDestinationUrl: "https://yoyaku.io/checkout/?payday=1",
      }) as never
    );

    expect(response.status).toBe(200);
    // Only the primary slot is written: the two-link campaign keeps exactly
    // the two links it has.
    expect(mockPrisma.trackedLink.update).toHaveBeenCalledTimes(1);
    expect(mockPrisma.trackedLink.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "link_1" },
        data: expect.objectContaining({
          destinationUrl:
            "https://yoyaku.io/checkout/?payday=1&utm_source=instagram&utm_medium=dm&utm_campaign=comment-campaign",
        }),
      })
    );
    expect(mockPrisma.trackedLink.create).not.toHaveBeenCalled();
    expect(mockPrisma.trackedLink.delete).not.toHaveBeenCalled();
  });
});
