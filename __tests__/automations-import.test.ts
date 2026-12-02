import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    automation: { findMany: vi.fn(), create: vi.fn() },
  },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/workspace-access", () => ({
  getCurrentWorkspaceContext: vi.fn(async () => ({
    workspaceId: "workspace_1",
    role: "OWNER",
  })),
  canManageCampaigns: vi.fn(() => true),
}));
vi.mock("@/lib/instagram-accounts", () => ({
  getWorkspaceInstagramAccount: vi.fn(async () => ({
    id: "account_1",
    username: "minibarmusic",
  })),
}));
vi.mock("@/lib/reports/share", () => ({
  generateReportShareSlug: vi.fn(() => "share-slug"),
}));
vi.mock("@/lib/tracking/server", () => ({
  generateTrackedLinkSlug: vi.fn(() => "tracked-slug"),
}));

import { POST } from "@/app/api/automations/import/route";

function request(campaigns: Record<string, unknown>[]) {
  return new Request("http://localhost/api/automations/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ instagramAccountId: "account_1", campaigns }),
  });
}

const baseRow = {
  postId: "media_1",
  dmMessage: "Here is the link: {link}",
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.automation.findMany.mockResolvedValue([]);
  mockPrisma.automation.create.mockImplementation(async ({ data }) => ({
    id: "automation_new",
    ...data,
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/automations/import matcher", () => {
  it("treats an empty keyword column as any comment", async () => {
    const response = await POST(
      request([{ ...baseRow, keywords: [] }]) as never
    );
    expect(response.status).toBe(200);

    expect(mockPrisma.automation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        keywords: [],
        matchAnyWord: true,
      }),
    });
  });

  it("keeps a filled keyword column on a specific word", async () => {
    const response = await POST(
      request([{ ...baseRow, keywords: ["LINK", "SHOP"] }]) as never
    );
    expect(response.status).toBe(200);

    expect(mockPrisma.automation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        keywords: ["LINK", "SHOP"],
        matchAnyWord: false,
      }),
    });
  });

  it("accepts a row that simply omits the keyword column", async () => {
    const response = await POST(request([{ ...baseRow }]) as never);
    expect(response.status).toBe(200);

    expect(mockPrisma.automation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ keywords: [], matchAnyWord: true }),
    });
  });
});

describe("POST /api/automations/import link slots", () => {
  it("imports the three links in slot order", async () => {
    const response = await POST(
      request([
        {
          ...baseRow,
          name: "PAYDAY",
          trackedUrl: "https://yoyaku.io/checkout/?payday=1",
          secondaryUrl: "https://yoyaku.io/pass-it-on/",
          secondaryButtonLabel: "Offer a PAYDAY",
          thirdUrl: "https://yoyaku.io/inhouse/",
          thirdButtonLabel: "Browse records",
        },
      ]) as never
    );

    expect(response.status).toBe(200);
    const createArgs = mockPrisma.automation.create.mock.calls[0][0];
    expect(createArgs.data.trackedLinks.create).toEqual([
      expect.objectContaining({
        label: "Primary campaign link",
        position: 0,
        destinationUrl:
          "https://yoyaku.io/checkout/?payday=1&utm_source=instagram&utm_medium=dm&utm_campaign=payday",
      }),
      expect.objectContaining({
        label: "Offer a PAYDAY",
        position: 1,
        destinationUrl:
          "https://yoyaku.io/pass-it-on/?utm_source=instagram&utm_medium=dm&utm_campaign=payday",
      }),
      expect.objectContaining({
        label: "Browse records",
        position: 2,
        destinationUrl:
          "https://yoyaku.io/inhouse/?utm_source=instagram&utm_medium=dm&utm_campaign=payday",
      }),
    ]);
  });

  it("imports exactly one link when the row has no extra columns", async () => {
    const response = await POST(
      request([
        {
          ...baseRow,
          name: "PAYDAY",
          trackedUrl: "https://yoyaku.io/checkout/?payday=1",
        },
      ]) as never
    );

    expect(response.status).toBe(200);
    const createArgs = mockPrisma.automation.create.mock.calls[0][0];
    expect(createArgs.data.trackedLinks.create).toHaveLength(1);
    expect(createArgs.data.trackedLinks.create[0].position).toBe(0);
  });

  it("skips the campaign with a row error when its third URL is invalid", async () => {
    const response = await POST(
      request([
        {
          ...baseRow,
          name: "PAYDAY",
          trackedUrl: "https://yoyaku.io/checkout/?payday=1",
          thirdUrl: "browse the shop",
          thirdButtonLabel: "Browse records",
        },
      ]) as never
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { created: [], skipped: [{ row: 1, reason: expect.stringContaining("third link") }] },
    });
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("keeps a secondary link without a third one exactly as before", async () => {
    const response = await POST(
      request([
        {
          ...baseRow,
          name: "PAYDAY",
          trackedUrl: "https://yoyaku.io/checkout/?payday=1",
          secondaryUrl: "https://yoyaku.io/pass-it-on/",
          secondaryButtonLabel: "Offer a PAYDAY",
        },
      ]) as never
    );

    expect(response.status).toBe(200);
    const createArgs = mockPrisma.automation.create.mock.calls[0][0];
    expect(
      createArgs.data.trackedLinks.create.map(
        (link: { position: number }) => link.position
      )
    ).toEqual([0, 1]);
    expect(createArgs.data.trackedLinks.create[1].label).toBe("Offer a PAYDAY");
  });
});

describe("POST /api/automations/import destination shape", () => {
  it("rejects a destination with no host", async () => {
    // A prefix test alone accepts `https://`, which publishes a DM button
    // nobody can open. The dashboard path refuses it through z.string().url();
    // the import must agree.
    const response = await POST(
      request([
        {
          ...baseRow,
          name: "PAYDAY",
          trackedUrl: "https://",
          thirdUrl: "https://",
          thirdButtonLabel: "Browse records",
        },
      ]) as never
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { created: [], skipped: [{ row: 1 }] } });
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("rejects a non-http scheme even when it parses", async () => {
    const response = await POST(
      request([
        {
          ...baseRow,
          name: "PAYDAY",
          trackedUrl: "javascript:alert(1)",
          thirdUrl: "javascript:alert(1)",
        },
      ]) as never
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { created: [], skipped: [{ row: 1 }] } });
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("keeps a well-formed third link", async () => {
    const response = await POST(
      request([
        {
          ...baseRow,
          name: "PAYDAY",
          trackedUrl: "https://yoyaku.io/checkout/?payday=1",
          thirdUrl: "https://yoyaku.io/inhouse/",
          thirdButtonLabel: "Browse records",
        },
      ]) as never
    );

    expect(response.status).toBe(200);
    const createArgs = mockPrisma.automation.create.mock.calls[0][0];
    expect(createArgs.data.trackedLinks.create).toHaveLength(2);
    expect(createArgs.data.trackedLinks.create[1].position).toBe(2);
  });
});
