import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseSnapshot } from "@/lib/payday/snapshot";
import { isCustomerEvidence, suggestOutcome, type ReviewMessage } from "@/lib/payday/queue";
import { getReview, listQueue, recordReview } from "@/lib/payday/service";
import { GET, POST } from "@/app/api/instagram/payday-review/route";

const { db, meta, active } = vi.hoisted(() => ({
  db: {
    dmLog: { findMany: vi.fn() },
    instagramAccount: { findFirst: vi.fn() },
    paydayReservationReview: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    savTransportItem: { findMany: vi.fn() },
    savConversationFence: { findUnique: vi.fn() },
    $transaction: vi.fn(),
  },
  meta: { getConversationForUser: vi.fn(), getConversationMessagesPage: vi.fn() },
  active: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({ prisma: db }));
vi.mock("@/lib/meta/client", () => meta);
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: () => "fake" }));
vi.mock("@/lib/sav/security", () => ({ decryptSavText: (x: string) => x }));
vi.mock("@/lib/workspace-access", () => ({
  getCurrentWorkspaceContext: active,
  canManageCampaigns: (r: string) => r === "EDITOR",
}));

const acct = {
  workspaceId: "workspace",
  id: "account",
  instagramId: "1000",
  accessToken: "fixture",
};
const fixture = {
  version: 1,
  instagramAccountId: "1000",
  cohort: ["111", "222"],
  priority: ["222"],
  accepted: ["333"],
  uncertain: ["111"],
  capturedAt: "2026-12-03T19:00:00Z",
};
const snapshot = () => parseSnapshot(JSON.stringify(fixture), acct.instagramId, 2);
const first = new Date("2026-12-01T14:00:00Z"),
  second = "2026-12-02T18:00:00Z";
const log = (id: string, c: string, mediaId: string) => ({
  commenterId: id,
  commenterName: null,
  commentId: c,
  mediaId,
  dmSentAt: first,
});
const logs = [
  log("111", "1234", "1"),
  log("111", "5678", "2"),
  log("222", "2345", "1"),
  log("111", "reveal_1", "1"),
  log("333", "3333", "1"),
];
const customer: ReviewMessage = {
  id: "evidence1",
  at: second,
  text: "Please release my PAYDAY",
  direction: "customer",
};

beforeEach(() => {
  vi.resetAllMocks();
  db.dmLog.findMany.mockImplementation(({ where }) =>
    Promise.resolve(logs.filter((l) => !where.commenterId || l.commenterId === where.commenterId)),
  );
  db.paydayReservationReview.findMany.mockResolvedValue([]);
  db.paydayReservationReview.findFirst.mockResolvedValue(null);
  db.savTransportItem.findMany.mockResolvedValue([]);
  db.savConversationFence.findUnique.mockResolvedValue({ revision: 1 });
  db.$transaction.mockImplementation((fn) => fn(db));
  db.paydayReservationReview.create.mockResolvedValue({ version: 1, outcome: "RELEASE" });
  meta.getConversationForUser.mockResolvedValue({ id: "thread1" });
  meta.getConversationMessagesPage.mockResolvedValue({
    data: [{ id: customer.id, from: { id: "111" }, message: customer.text, created_time: second }],
    nextCursor: null,
  });
});

describe("PAYDAY reservation queue", () => {
  it("isolates immutable snapshot membership and fails closed on a malformed/wrong account file", async () => {
    expect(() => parseSnapshot(JSON.stringify(fixture), "999")).toThrow();
    expect(() =>
      parseSnapshot(JSON.stringify({ ...fixture, accepted: undefined }), "1000"),
    ).toThrow();
    expect(() => parseSnapshot(JSON.stringify(fixture), acct.instagramId)).toThrow();
    expect(() =>
      parseSnapshot(JSON.stringify({ ...fixture, cohort: undefined }), acct.instagramId, 2),
    ).toThrow();
    const contacts = await listQueue(acct, snapshot());
    expect(contacts.map((c) => [c.recipientId, c.posts])).toEqual([
      ["222", ["1"]],
      ["111", ["1", "2"]],
    ]);
    expect(contacts[1]).toMatchObject({ uncertain: true, outcome: "PENDING" });
    expect(db.dmLog.findMany.mock.calls[0][0].where).toMatchObject({
      workspaceId: "workspace",
      instagramAccountId: "account",
      status: "SENT",
      OR: [
        { automationId: "cmx4s052x0jw707rr2c76qa7i", mediaId: "17916937182489839" },
        { automationId: "cmx61wydx005o07lhcxjy7g9r", mediaId: "18007022697032529" },
      ],
    });
  });

  it("hides the operator test account from listing, direct review, and all actions", async () => {
    const testOnly = parseSnapshot(
      JSON.stringify({ ...fixture, internalTest: ["111"], accepted: ["333", "111"] }),
      acct.instagramId,
      2,
    );
    expect((await listQueue(acct, testOnly)).map((c) => c.recipientId)).toEqual(["222"]);
    await expect(getReview(acct, testOnly, "111", 1)).rejects.toMatchObject({ status: 404 });
    expect(testOnly.accepted.size).toBe(1);
  });

  it("keeps ambiguous, missing, pre-campaign and store messages out of customer decisions", () => {
    expect(suggestOutcome(customer)).toBe("RELEASE");
    expect(suggestOutcome({ ...customer, text: "Can you release it?" })).toBe("PENDING");
    expect(suggestOutcome({ ...customer, text: "I don't want to release it" })).toBe("PENDING");
    expect(suggestOutcome({ ...customer, text: "I want to keep it" })).toBe("KEEP");
    expect(suggestOutcome({ ...customer, text: "I've already purchased mine" })).toBe(
      "ALREADY_PURCHASED",
    );
    expect(isCustomerEvidence({ ...customer, text: "Unlock my PAYDAY" })).toBe(false);
    expect(isCustomerEvidence({ ...customer, direction: "store" })).toBe(false);
    expect(isCustomerEvidence(customer, "2026-12-03T00:00:00Z")).toBe(false);
    expect(suggestOutcome()).toBe("PENDING");
  });

  it("verifies the live thread, binds customer evidence and saves an append-only version", async () => {
    const { detail } = await getReview(acct, snapshot(), "111", 1);
    expect(detail.suggested).toBe("RELEASE");
    await recordReview(acct, snapshot(), "u1", {
      recipientId: "111",
      pages: 1,
      revision: detail.revision,
      outcome: "RELEASE",
      evidenceId: customer.id,
    });
    expect(meta.getConversationForUser).toHaveBeenCalledWith("fake", "1000", "111");
    expect(db.paydayReservationReview.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          workspaceId: "workspace",
          instagramAccountId: "account",
          version: 1,
          actorId: "u1",
          evidenceId: customer.id,
          evidenceKind: "instagram_inbound",
          outcome: "RELEASE",
        }),
      }),
    );
  });

  it("rejects foreign evidence and unknown or unreachable claims inferred from silence", async () => {
    const { detail } = await getReview(acct, snapshot(), "111", 1);
    for (const outcome of ["KEEP", "RELEASE", "ALREADY_PURCHASED", "UNREACHABLE"] as const) {
      await expect(
        recordReview(acct, snapshot(), "u", {
          recipientId: "111",
          pages: 1,
          revision: detail.revision,
          outcome,
          evidenceId: "foreign",
        }),
      ).rejects.toMatchObject({ status: 422 });
    }
    await expect(getReview(acct, snapshot(), "999", 1)).rejects.toMatchObject({ status: 404 });
    expect(db.paydayReservationReview.create).not.toHaveBeenCalled();
  });

  it("refreshes on provider, webhook, and concurrent decision changes", async () => {
    const { detail } = await getReview(acct, snapshot(), "111", 1);
    const input = {
      recipientId: "111",
      pages: 1,
      revision: detail.revision,
      outcome: "KEEP" as const,
      evidenceId: customer.id,
    };
    meta.getConversationMessagesPage.mockResolvedValueOnce({ data: [], nextCursor: null });
    await expect(recordReview(acct, snapshot(), "u", input)).rejects.toMatchObject({ status: 409 });
    db.savConversationFence.findUnique
      .mockResolvedValueOnce({ revision: 1 })
      .mockResolvedValueOnce({ revision: 2 });
    await expect(recordReview(acct, snapshot(), "u", input)).rejects.toMatchObject({ status: 409 });
    db.paydayReservationReview.findMany.mockResolvedValueOnce([
      { recipientId: "111", version: 1, outcome: "RELEASE" },
    ]);
    await expect(recordReview(acct, snapshot(), "u", input)).rejects.toMatchObject({ status: 409 });
    expect(db.paydayReservationReview.create).not.toHaveBeenCalled();
  });

  it("keeps local evidence available during provider failure without assigning UNREACHABLE", async () => {
    meta.getConversationForUser.mockRejectedValue(new Error("provider unavailable"));
    db.savTransportItem.findMany.mockResolvedValue([
      {
        metaMessageId: customer.id,
        messageCiphertext: customer.text,
        receivedAt: new Date(second),
      },
    ]);
    const { detail } = await getReview(acct, snapshot(), "111", 1);
    expect(detail).toMatchObject({
      history: "unavailable",
      conversationId: null,
      unreachableProven: false,
    });
    expect(detail.messages[0].id).toBe(customer.id);
    await expect(
      recordReview(acct, snapshot(), "u", {
        recipientId: "111",
        pages: 1,
        revision: detail.revision,
        outcome: "RELEASE",
        evidenceId: customer.id,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("scopes reads by workspace and requires an editor for writes", async () => {
    const url = "https://test.local/api/instagram/payday-review?instagramAccountId=account";
    active.mockResolvedValue(null);
    expect((await GET(new Request(url))).status).toBe(401);
    active.mockResolvedValue({ workspaceId: "other", userId: "u", role: "MEMBER" });
    db.instagramAccount.findFirst.mockResolvedValue(null);
    expect((await GET(new Request(url))).status).toBe(404);
    expect(db.instagramAccount.findFirst.mock.calls.at(-1)?.[0].where).toMatchObject({
      workspaceId: "other",
      id: "account",
    });
    expect(
      (
        await POST(
          new Request(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              instagramAccountId: "account",
              recipientId: "111",
              pages: 1,
              revision: "a".repeat(64),
              outcome: "PENDING",
            }),
          }),
        )
      ).status,
    ).toBe(403);
  });
});
