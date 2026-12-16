import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, mockGetContext, mockGetWorkspaceId } = vi.hoisted(() => ({
  mockPrisma: {
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
    workspace: { findUnique: vi.fn() },
    workspaceMember: { findUnique: vi.fn() },
    instagramAccount: { findFirst: vi.fn(), findMany: vi.fn() },
    automation: {
      findMany: vi.fn(),
      create: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    trackedLink: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    campaignApiKey: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    campaignApiKeyAudit: { create: vi.fn(), count: vi.fn(), update: vi.fn() },
    dmLog: { groupBy: vi.fn() },
    linkClick: { groupBy: vi.fn() },
  },
  mockGetContext: vi.fn(),
  mockGetWorkspaceId: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({
  getCurrentWorkspaceId: mockGetWorkspaceId,
  getCurrentUserId: vi.fn(),
}));
vi.mock("@/lib/workspace-access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workspace-access")>();
  return { ...actual, getCurrentWorkspaceContext: mockGetContext };
});
vi.mock("@/lib/meta/client", () => ({ getMediaById: vi.fn() }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: vi.fn(() => "token") }));
vi.mock("@/lib/meta/capabilities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/meta/capabilities")>();
  return {
    ...actual,
    assertInstagramCommentCapability: vi.fn(),
    assertInstagramMessageCapability: vi.fn(),
  };
});

import {
  CAMPAIGN_API_KEY_PREFIX,
  MAX_ACTIVE_KEYS_PER_USER,
  RATE_LIMIT_MAX_REQUESTS,
  generateCampaignApiKey,
  hashCampaignApiKey,
  mintCampaignApiKey,
  resolveCampaignApiKey,
} from "@/lib/campaign-api-keys";
import { DELETE, GET, PATCH, POST } from "@/app/api/automations/route";
import { Prisma } from "@/app/generated/prisma/client";
import { GET as GET_ACCOUNTS } from "@/app/api/instagram/accounts/route";
import {
  DELETE as REVOKE_KEY,
  POST as MINT_KEY,
} from "@/app/api/campaign-keys/route";

const TOKEN = `${CAMPAIGN_API_KEY_PREFIX}${"a".repeat(43)}`;

const storedKey = {
  id: "key_1",
  workspaceId: "workspace_1",
  userId: "user_comm",
  name: "comm laptop",
  prefix: TOKEN.slice(0, 10),
  keyHash: hashCampaignApiKey(TOKEN),
  createdAt: new Date("2026-12-16T10:00:00Z"),
  lastUsedAt: null,
  expiresAt: new Date("2027-06-01T00:00:00Z"),
  revokedAt: null,
};

function keyRequest(
  method: string,
  path: string,
  body?: Record<string, unknown>,
  token = TOKEN,
) {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

const draftCampaign = {
  name: "API draft",
  instagramAccountId: "account_1",
  postId: "media_1",
  matchAnyWord: true,
  dmMessage: "Here is the link.",
};

const existingDraft = {
  id: "automation_draft",
  workspaceId: "workspace_1",
  instagramAccountId: "account_1",
  triggerType: "COMMENT",
  postId: "media_1",
  postUrl: null,
  pendingNextReel: false,
  matchAnyPost: false,
  keywords: [],
  matchAnyWord: true,
  dmMessage: "Here is the link.",
  openingDmEnabled: false,
  openingDmMessage: null,
  openingDmButtonLabel: null,
  isActive: false,
  lifecycle: "PLANNED",
  source: "MANUAL",
  instagramAccount: {
    id: "account_1",
    username: "yoyaku_fr",
    workspaceId: "workspace_1",
    accessToken: "encrypted",
    archivedAt: null,
  },
  trackedLinks: [],
};

/** Last audit row written (PENDING at authentication, or a direct DENIED). */
function lastAudit() {
  const calls = mockPrisma.campaignApiKeyAudit.create.mock.calls;
  return calls[calls.length - 1]?.[0]?.data;
}

/** How the handler settled the request's PENDING row. */
function settled() {
  const calls = mockPrisma.campaignApiKeyAudit.update.mock.calls;
  const last = calls[calls.length - 1]?.[0];
  return last ? { id: last.where.id, ...last.data } : undefined;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("CAMPAIGN_API_KEYS_ENABLED", "1");
  mockGetContext.mockResolvedValue(null);
  mockGetWorkspaceId.mockResolvedValue(null);
  mockPrisma.campaignApiKey.findUnique.mockImplementation(async ({ where }) =>
    where.keyHash === storedKey.keyHash ? { ...storedKey } : null,
  );
  mockPrisma.campaignApiKey.update.mockResolvedValue({});
  mockPrisma.campaignApiKeyAudit.create.mockResolvedValue({ id: "audit_1" });
  mockPrisma.campaignApiKeyAudit.update.mockResolvedValue({});
  mockPrisma.campaignApiKeyAudit.count.mockResolvedValue(0);
  mockPrisma.workspaceMember.findUnique.mockResolvedValue({ role: "EDITOR" });
  mockPrisma.workspace.findUnique.mockResolvedValue({ id: "workspace_1" });
  mockPrisma.instagramAccount.findFirst.mockResolvedValue({
    id: "account_1",
    workspaceId: "workspace_1",
    username: "yoyaku_fr",
    accessToken: "encrypted",
    archivedAt: null,
  });
  mockPrisma.instagramAccount.findMany.mockResolvedValue([
    { id: "account_1", username: "yoyaku_fr", instagramId: "1", name: "Y" },
  ]);
  mockPrisma.automation.findMany.mockResolvedValue([]);
  mockPrisma.automation.findFirst.mockResolvedValue(null);
  mockPrisma.automation.create.mockImplementation(async ({ data }) => ({
    id: "automation_new",
    ...data,
    trackedLinks: [],
  }));
  mockPrisma.trackedLink.findMany.mockResolvedValue([]);
  mockPrisma.dmLog.groupBy.mockResolvedValue([]);
  mockPrisma.linkClick.groupBy.mockResolvedValue([]);
  mockPrisma.$transaction.mockImplementation(async (arg: unknown) =>
    typeof arg === "function" ? arg(mockPrisma) : Promise.all(arg as []),
  );
});

describe("campaign API key resolution", () => {
  it("mints an orc_ token and stores only its hash", () => {
    const generated = generateCampaignApiKey();
    expect(generated.token.startsWith(CAMPAIGN_API_KEY_PREFIX)).toBe(true);
    expect(generated.token.length).toBeGreaterThan(40);
    expect(generated.keyHash).toBe(hashCampaignApiKey(generated.token));
    expect(generated.keyHash).not.toContain(generated.token);
    expect(generated.token.startsWith(generated.prefix)).toBe(true);
  });

  it("rejects every key with 503 while the kill switch is off", async () => {
    vi.stubEnv("CAMPAIGN_API_KEYS_ENABLED", "0");
    const result = await resolveCampaignApiKey(keyRequest("GET", "/api/automations"));
    expect(result).toMatchObject({ ok: false, status: 503 });
    expect(mockPrisma.campaignApiKey.findUnique).not.toHaveBeenCalled();
  });

  it("rejects a malformed or unknown token with 401", async () => {
    expect(
      await resolveCampaignApiKey(keyRequest("GET", "/api/automations", undefined, "nope")),
    ).toMatchObject({ ok: false, status: 401 });
    expect(
      await resolveCampaignApiKey(
        keyRequest("GET", "/api/automations", undefined, `${CAMPAIGN_API_KEY_PREFIX}unknown`),
      ),
    ).toMatchObject({ ok: false, status: 401 });
    expect(mockPrisma.campaignApiKeyAudit.create).not.toHaveBeenCalled();
  });

  it("denies and audits a revoked key", async () => {
    mockPrisma.campaignApiKey.findUnique.mockResolvedValue({
      ...storedKey,
      revokedAt: new Date("2026-12-16T11:00:00Z"),
    });
    const result = await resolveCampaignApiKey(keyRequest("GET", "/api/automations"));
    expect(result).toMatchObject({ ok: false, status: 401 });
    expect(lastAudit()).toMatchObject({ keyId: "key_1", outcome: "DENIED", reason: "revoked" });
  });

  it("denies and audits an expired key", async () => {
    mockPrisma.campaignApiKey.findUnique.mockResolvedValue({
      ...storedKey,
      expiresAt: new Date("2026-01-01T00:00:00Z"),
    });
    const result = await resolveCampaignApiKey(keyRequest("GET", "/api/automations"));
    expect(result).toMatchObject({ ok: false, status: 401 });
    expect(lastAudit()).toMatchObject({ outcome: "DENIED", reason: "expired" });
  });

  it("re-checks the membership role on every request", async () => {
    mockPrisma.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    const downgraded = await resolveCampaignApiKey(keyRequest("GET", "/api/automations"));
    expect(downgraded).toMatchObject({ ok: false, status: 403 });
    expect(lastAudit()).toMatchObject({ outcome: "DENIED", reason: "role:MEMBER" });

    mockPrisma.workspaceMember.findUnique.mockResolvedValue(null);
    const removed = await resolveCampaignApiKey(keyRequest("GET", "/api/automations"));
    expect(removed).toMatchObject({ ok: false, status: 403 });
    expect(lastAudit()).toMatchObject({ reason: "not-a-member" });
  });

  it("stops recording refusals of a looping revoked key", async () => {
    mockPrisma.campaignApiKey.findUnique.mockResolvedValue({
      ...storedKey,
      revokedAt: new Date("2026-12-16T11:00:00Z"),
    });
    mockPrisma.campaignApiKeyAudit.count.mockResolvedValue(RATE_LIMIT_MAX_REQUESTS);
    const result = await resolveCampaignApiKey(keyRequest("GET", "/api/automations"));
    expect(result).toMatchObject({ ok: false, status: 401 });
    expect(mockPrisma.campaignApiKeyAudit.create).not.toHaveBeenCalled();
  });

  it("rate limits a key and audits the refusal", async () => {
    // Under the limit before the insert, over it once concurrent rows land:
    // the request's own PENDING row is settled DENIED.
    mockPrisma.campaignApiKeyAudit.count
      .mockResolvedValueOnce(RATE_LIMIT_MAX_REQUESTS - 1)
      .mockResolvedValueOnce(RATE_LIMIT_MAX_REQUESTS + 1);
    const result = await resolveCampaignApiKey(keyRequest("GET", "/api/automations"));
    expect(result).toMatchObject({ ok: false, status: 429 });
    expect(lastAudit()).toMatchObject({ outcome: "PENDING" });
    expect(settled()).toMatchObject({ id: "audit_1", outcome: "DENIED", reason: "rate-limited" });

    // Already over the limit: answered without writing any row.
    vi.clearAllMocks();
    mockPrisma.campaignApiKey.findUnique.mockResolvedValue({ ...storedKey });
    mockPrisma.workspaceMember.findUnique.mockResolvedValue({ role: "EDITOR" });
    mockPrisma.campaignApiKeyAudit.count.mockResolvedValue(RATE_LIMIT_MAX_REQUESTS);
    expect(
      await resolveCampaignApiKey(keyRequest("GET", "/api/automations")),
    ).toMatchObject({ ok: false, status: 429 });
    expect(mockPrisma.campaignApiKeyAudit.create).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mockPrisma.campaignApiKey.findUnique.mockResolvedValue({ ...storedKey });
    mockPrisma.workspaceMember.findUnique.mockResolvedValue({ role: "EDITOR" });
    mockPrisma.campaignApiKeyAudit.create.mockResolvedValue({ id: "audit_2" });
    mockPrisma.campaignApiKey.update.mockResolvedValue({});
    mockPrisma.campaignApiKeyAudit.count.mockResolvedValue(RATE_LIMIT_MAX_REQUESTS - 1);
    expect(
      await resolveCampaignApiKey(keyRequest("GET", "/api/automations")),
    ).toMatchObject({ ok: true });
  });

  it("accepts a valid key and stamps lastUsedAt", async () => {
    const result = await resolveCampaignApiKey(keyRequest("GET", "/api/automations"));
    expect(result).toMatchObject({
      ok: true,
      context: {
        keyId: "key_1",
        workspaceId: "workspace_1",
        userId: "user_comm",
        auditId: "audit_1",
      },
    });
    expect(lastAudit()).toMatchObject({
      keyId: "key_1",
      method: "GET",
      path: "/api/automations",
      outcome: "PENDING",
    });
    expect(mockPrisma.campaignApiKey.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "key_1" } }),
    );
  });
});

describe("minting", () => {
  it("refuses while the kill switch is off", async () => {
    vi.stubEnv("CAMPAIGN_API_KEYS_ENABLED", "");
    await expect(
      mintCampaignApiKey({ workspaceId: "workspace_1", userId: "u", name: "x" }),
    ).rejects.toMatchObject({ status: 503 });
  });

  it("refuses a member who can not manage campaigns", async () => {
    mockPrisma.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    await expect(
      mintCampaignApiKey({ workspaceId: "workspace_1", userId: "u", name: "x" }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("caps active keys per person", async () => {
    mockPrisma.campaignApiKey.count.mockResolvedValue(MAX_ACTIVE_KEYS_PER_USER);
    await expect(
      mintCampaignApiKey({ workspaceId: "workspace_1", userId: "u", name: "x" }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("stores the hash, never the clear token", async () => {
    mockPrisma.campaignApiKey.count.mockResolvedValue(0);
    mockPrisma.campaignApiKey.create.mockImplementation(async ({ data }) => ({
      id: "key_new",
      name: data.name,
      prefix: data.prefix,
      createdAt: new Date(),
      expiresAt: data.expiresAt,
    }));
    const minted = await mintCampaignApiKey({
      workspaceId: "workspace_1",
      userId: "u",
      name: "comm laptop",
    });
    const stored = mockPrisma.campaignApiKey.create.mock.calls[0][0].data;
    expect(stored.keyHash).toBe(hashCampaignApiKey(minted.token));
    expect(JSON.stringify(stored)).not.toContain(minted.token);
    expect(stored.expiresAt).toBeInstanceOf(Date);
  });
});

describe("automations route with an API key", () => {
  it("creates the campaign inactive even when the body asks for active", async () => {
    const response = await POST(
      keyRequest("POST", "/api/automations", { ...draftCampaign, isActive: true }),
    );
    expect(response.status).toBe(201);
    const created = mockPrisma.automation.create.mock.calls[0][0].data;
    expect(created.isActive).toBe(false);
    expect(created.lifecycle).toBe("PLANNED");
    expect(created.publicReplyEnabled).toBe(false);
    expect(lastAudit()).toMatchObject({
      keyId: "key_1",
      method: "POST",
      path: "/api/automations",
      outcome: "PENDING",
    });
    expect(settled()).toMatchObject({
      id: "audit_1",
      outcome: "ALLOWED",
      automationId: "automation_new",
    });
  });

  it("refuses a public reply under comments", async () => {
    const response = await POST(
      keyRequest("POST", "/api/automations", {
        ...draftCampaign,
        publicReplyEnabled: true,
      }),
    );
    expect(response.status).toBe(403);
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
    expect(settled()).toMatchObject({ outcome: "DENIED" });
    expect(settled()?.reason).toContain("API_KEY_FORBIDDEN");
  });

  it("never falls back to the session when the key is bad", async () => {
    mockGetContext.mockResolvedValue({
      userId: "owner",
      workspaceId: "workspace_1",
      role: "OWNER",
    });
    mockGetWorkspaceId.mockResolvedValue("workspace_1");
    const response = await POST(
      keyRequest("POST", "/api/automations", draftCampaign, `${CAMPAIGN_API_KEY_PREFIX}bad`),
    );
    expect(response.status).toBe(401);
    expect(mockGetContext).not.toHaveBeenCalled();
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("refuses to activate a campaign", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({ ...existingDraft });
    const response = await PATCH(
      keyRequest("PATCH", "/api/automations?id=automation_draft", { isActive: true }),
    );
    expect(response.status).toBe(403);
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
    expect(settled()).toMatchObject({
      outcome: "DENIED",
      automationId: "automation_draft",
    });
  });

  it("refuses to edit an active campaign", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...existingDraft,
      isActive: true,
      lifecycle: "ACTIVE",
    });
    const response = await PATCH(
      keyRequest("PATCH", "/api/automations?id=automation_draft", { name: "Renamed" }),
    );
    expect(response.status).toBe(403);
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("refuses to delete", async () => {
    const response = await DELETE(
      keyRequest("DELETE", "/api/automations?id=automation_draft"),
    );
    expect(response.status).toBe(403);
    expect(mockPrisma.automation.delete).not.toHaveBeenCalled();
    expect(lastAudit()).toMatchObject({ method: "DELETE", outcome: "PENDING" });
    expect(settled()).toMatchObject({ outcome: "DENIED" });
  });

  it("lists campaigns of the key workspace and audits the read", async () => {
    const response = await GET(keyRequest("GET", "/api/automations"));
    expect(response.status).toBe(200);
    expect(mockPrisma.automation.findMany.mock.calls[0][0].where).toMatchObject({
      workspaceId: "workspace_1",
    });
    expect(mockGetWorkspaceId).not.toHaveBeenCalled();
    expect(settled()).toMatchObject({ outcome: "ALLOWED" });
  });

  it("refuses to edit a calendar draft the cron could auto-activate", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...existingDraft,
      source: "CALENDAR",
      lifecycle: "READY",
    });
    const response = await PATCH(
      keyRequest("PATCH", "/api/automations?id=automation_draft", { dmMessage: "Changed" }),
    );
    expect(response.status).toBe(403);
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("writes the draft guard into the update and answers 409 if it lost a race", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({ ...existingDraft });
    mockPrisma.automation.update.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("No record", {
        code: "P2025",
        clientVersion: "test",
      }),
    );
    const response = await PATCH(
      keyRequest("PATCH", "/api/automations?id=automation_draft", { name: "Renamed" }),
    );
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("API_KEY_DRAFT_CHANGED");
    expect(mockPrisma.automation.update.mock.calls[0][0].where).toMatchObject({
      id: "automation_draft",
      isActive: false,
      lifecycle: "PLANNED",
      source: "MANUAL",
    });
  });

  it("refuses to edit a paused campaign that already ran", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...existingDraft,
      isActive: false,
      lifecycle: "PAUSED",
    });
    const response = await PATCH(
      keyRequest("PATCH", "/api/automations?id=automation_draft", { dmMessage: "Changed" }),
    );
    expect(response.status).toBe(403);
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("records the changed field names when a draft is edited", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({ ...existingDraft });
    mockPrisma.automation.update.mockImplementation(async ({ data }) => ({
      ...existingDraft,
      ...data,
    }));
    const response = await PATCH(
      keyRequest("PATCH", "/api/automations?id=automation_draft", {
        name: "Renamed",
        dmMessage: "New copy.",
      }),
    );
    expect(response.status).toBe(200);
    expect(settled()).toMatchObject({
      outcome: "ALLOWED",
      automationId: "automation_draft",
      reason: "fields:dmMessage,name",
    });
  });

  it("keeps the session path for a non-Bearer Authorization header", async () => {
    mockGetWorkspaceId.mockResolvedValue("workspace_1");
    const response = await GET(
      new NextRequest("http://localhost/api/automations", {
        headers: { Authorization: "Basic dXNlcjpwYXNz" },
      }),
    );
    expect(response.status).toBe(200);
    expect(mockGetWorkspaceId).toHaveBeenCalled();
    expect(mockPrisma.campaignApiKey.findUnique).not.toHaveBeenCalled();
  });

  it("does not fail a created draft when the audit settle fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockPrisma.campaignApiKeyAudit.update.mockRejectedValue(new Error("db down"));
    const response = await POST(keyRequest("POST", "/api/automations", draftCampaign));
    expect(response.status).toBe(201);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("AUDIT SETTLE FAILED"),
      expect.any(Error),
    );
    errorSpy.mockRestore();
  });

  it("settles the audit as denied when the handler throws", async () => {
    mockPrisma.automation.findFirst.mockRejectedValue(new Error("boom"));
    await expect(
      PATCH(keyRequest("PATCH", "/api/automations?id=automation_draft", { name: "x" })),
    ).rejects.toThrow("boom");
    expect(settled()).toMatchObject({
      outcome: "DENIED",
      reason: "status:500 exception",
    });
  });

  it("lets a key read the Instagram account list", async () => {
    const response = await GET_ACCOUNTS(keyRequest("GET", "/api/instagram/accounts"));
    expect(response.status).toBe(200);
    expect(lastAudit()).toMatchObject({ path: "/api/instagram/accounts" });
    expect(settled()).toMatchObject({ outcome: "ALLOWED" });
  });
});

describe("key management route", () => {
  it("refuses to mint with a key", async () => {
    const response = await MINT_KEY(keyRequest("POST", "/api/campaign-keys", { name: "x" }));
    expect(response.status).toBe(403);
    expect(mockPrisma.campaignApiKey.create).not.toHaveBeenCalled();
  });

  it("mints from a session and returns the token once", async () => {
    mockGetContext.mockResolvedValue({
      userId: "user_comm",
      workspaceId: "workspace_1",
      role: "EDITOR",
    });
    mockPrisma.campaignApiKey.count.mockResolvedValue(0);
    mockPrisma.campaignApiKey.create.mockImplementation(async ({ data }) => ({
      id: "key_new",
      name: data.name,
      prefix: data.prefix,
      createdAt: new Date(),
      expiresAt: data.expiresAt,
    }));
    const response = await MINT_KEY(
      new NextRequest("http://localhost/api/campaign-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "comm laptop" }),
      }),
    );
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body.data.token.startsWith(CAMPAIGN_API_KEY_PREFIX)).toBe(true);
  });

  it("lets an editor revoke only their own key", async () => {
    mockGetContext.mockResolvedValue({
      userId: "someone_else",
      workspaceId: "workspace_1",
      role: "EDITOR",
    });
    mockPrisma.campaignApiKey.findFirst.mockResolvedValue({
      id: "key_1",
      userId: "user_comm",
      revokedAt: null,
    });
    const response = await REVOKE_KEY(
      new NextRequest("http://localhost/api/campaign-keys?id=key_1", { method: "DELETE" }),
    );
    expect(response.status).toBe(404);
    expect(mockPrisma.campaignApiKey.update).not.toHaveBeenCalled();
  });
});
