import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConversationIdentityError,
  getConversationForUser,
  getConversationMessages,
  getConversationMessagesPage,
  getConversations,
  getConversationsPage,
} from "@/lib/meta/client";
import { GET as list } from "@/app/api/instagram/conversations/route";
import { GET as thread } from "@/app/api/instagram/conversations/[id]/route";

const { workspace, account } = vi.hoisted(() => ({ workspace: vi.fn(), account: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getCurrentWorkspaceId: workspace }));
vi.mock("@/lib/instagram-accounts", () => ({ getWorkspaceInstagramAccount: account }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: () => "fixture-token" }));

const ig = "1001", contact = "1002", id = "thread-01";
const conversation = { id, participants: { data: [{ id: ig }, { id: contact }] } };
const graph = vi.fn<typeof fetch>();
const ok = (payload: unknown) => graph.mockResolvedValueOnce(Response.json(payload));
const request = (path = "") => new NextRequest(`https://test.local/api/instagram/conversations${path}`);
const options = { params: Promise.resolve({ id }) };
const url = (i: number) => new URL(String(graph.mock.calls[i][0]));
const paging = (after: string) => ({
  cursors: { after },
  next: `https://graph.instagram.com/v25.0/edge?after=${encodeURIComponent(after)}&access_token=provider-secret`,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", graph);
  vi.stubEnv("META_GRAPH_API_VERSION", "v25.0");
  workspace.mockResolvedValue("workspace");
  account.mockResolvedValue({ id:"account", instagramId:ig, username:"test", accessToken:"encrypted" });
});

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("paginated Instagram inbox reads", () => {
  it("keeps the existing first-page array helpers and authenticates on the fixed host", async () => {
    ok({ data: [conversation], paging: paging("next-page") });
    expect(await getConversations("token", ig)).toEqual([conversation]);
    expect(url(0).origin).toBe("https://graph.instagram.com");
    expect(url(0).searchParams.has("access_token")).toBe(false);
    expect(graph.mock.calls[0][1]).toMatchObject({ headers: { Authorization: "Bearer token" }, redirect: "error" });
    ok({ messages: { data: [{ id: "m" }] } });
    expect(await getConversationMessages("token", id)).toEqual([{ id: "m" }]);
  });

  it("looks up the IGSID directly and verifies both participants before returning it", async () => {
    ok({ data: [conversation] });
    expect(await getConversationForUser("token", ig, contact)).toEqual(conversation);
    expect(url(0).searchParams.get("user_id")).toBe(contact);
    ok({ data: [] });
    expect(await getConversationForUser("token", ig, contact)).toBeNull();
    ok({ data: [], paging: paging("filtered-page") });
    ok({ data: [conversation] });
    expect(await getConversationForUser("token", ig, contact)).toEqual(conversation);
    for (const participants of [[], [ig], [contact], [ig, "999"], [ig, contact, "999"]]) {
      ok({ data: [{ id, participants: { data: participants.map(id => ({ id })) } }] });
      await expect(getConversationForUser("token", ig, contact)).rejects.toBeInstanceOf(ConversationIdentityError);
    }
  });

  it("follows an advancing empty page and distinguishes repeated cursors from exhaustion", async () => {
    ok({ data: [conversation], paging: paging("b") });
    expect((await getConversationsPage("token", ig, { after: "a" })).nextCursor).toBe("b");
    expect(url(0).searchParams.get("after")).toBe("a");
    ok({ data: [], paging: paging("b") });
    expect(await getConversationsPage("token", ig)).toMatchObject({ nextCursor: "b", partial: false });
    ok({ data: [conversation], paging: paging("a") });
    expect(await getConversationsPage("token", ig, { after: "a" })).toMatchObject({ nextCursor: null, partial: true });
    ok({ data: [conversation], paging: { cursors: { after: "last" } } });
    expect((await getConversationsPage("token", ig)).nextCursor).toBeNull();
    ok({ data: [conversation], paging: { next: "https://example.test/not-instagram" } });
    await expect(getConversationsPage("token", ig)).rejects.toThrow("paging host");
    expect(graph).toHaveBeenCalledTimes(5);
  });

  it("reads older available messages on the same thread using only the cursor", async () => {
    ok({ messages: { data: [{ id: "latest" }], paging: paging("older+/=") } });
    const first = await getConversationMessagesPage("token", id);
    expect(first.nextCursor).toBe("older+/=");
    ok({ data: [{ id: "older" }] });
    const second = await getConversationMessagesPage("token", id, first.nextCursor);
    expect(url(1).pathname).toBe(`/v25.0/${id}/messages`);
    expect(url(1).searchParams.get("after")).toBe("older+/=");
    expect(second).toEqual({ data: [{ id: "older" }], nextCursor: null, partial: false });
    ok({ data: [{ id: "older" }], paging: paging("older+/=") });
    expect(await getConversationMessagesPage("token", id, first.nextCursor)).toMatchObject({ nextCursor: null, partial: true });
    ok({});
    await expect(getConversationMessagesPage("token", id)).rejects.toThrow("did not return");
  });
});

describe("workspace inbox endpoints", () => {
  it("preserves the envelope and distinguishes an unreported owner from false", async () => {
    ok({ data: [conversation, { ...conversation, id: "other", is_owner: false }], paging: paging("page2") });
    const res = await list(request("?instagramAccountId=account"));
    expect(account).toHaveBeenCalledWith("workspace","account");
    const { data } = await res.json();
    expect(data.nextCursor).toBe("page2");
    expect(data.conversations.map((item:{isOwner: boolean | null}) => item.isOwner)).toEqual([null, false]);
    expect(JSON.stringify(data)).not.toContain("provider-secret");
  });

  it("keeps the inbox readable when the API version rejects the optional routing field", async () => {
    graph.mockResolvedValueOnce(Response.json(
      { error: { code: 100, message: "Tried accessing nonexisting field (is_owner) on node type" } },
      { status: 400 },
    ));
    ok({ data: [conversation] });
    const res = await list(request());
    expect(res.status).toBe(200);
    expect((await res.json()).data.conversations[0].isOwner).toBeNull();
    expect(url(1).searchParams.get("fields")).not.toContain("is_owner");

    graph.mockResolvedValueOnce(Response.json({ error: { code: 10, message: "Permission denied" } }, { status: 400 }));
    const denied = await list(request());
    expect(denied.status).toBe(403);
    expect(graph).toHaveBeenCalledTimes(3);
  });

  it("refuses a targeted thread mismatch without fetching message history", async () => {
    ok({ data: [{ ...conversation, id: "another-thread" }] });
    const res = await thread(request(`/${id}?userId=${contact}`), options);
    expect(res.status).toBe(404);
    expect(graph).toHaveBeenCalledTimes(1);
  });

  it("keeps earlier messages chronological within the page and retains provider IDs", async () => {
    ok({ data: [conversation] });
    ok({ data: [
      { id:"newer", message:"yes", created_time:"2026-12-03T11:00:00Z", from:{id:contact} },
      { id:"earlier", message:"question", created_time:"2026-12-03T10:00:00Z", from:{id:ig} },
    ] });
    const res = await thread(request(`/${id}?userId=${contact}&after=older`), options);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.messages.map((m:{id:string}) => m.id)).toEqual(["earlier","newer"]);
    expect(data.messages[1]).toMatchObject({ fromId:contact, fromMe:false, createdTime:"2026-12-03T11:00:00Z" });
  });

  it("treats a plain HTTP 429 and a Meta code 4 as throttling, preserving the cause", async () => {
    for (const [response, code] of [
      [new Response("", {status:429}), 429],
      [Response.json({error:{code:4,message:"quota"}}, {status:400}), 4],
    ] as const) {
      graph.mockResolvedValueOnce(response);
      const res = await list(request());
      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({ code:"META_RATE_LIMIT",metaCode:code });
    }
  });

  it("requires a workspace connection, a current account and a valid target", async () => {
    workspace.mockResolvedValueOnce(null);
    expect((await list(request())).status).toBe(401);
    account.mockResolvedValueOnce(null);
    expect((await list(request())).status).toBe(400);
    account.mockResolvedValueOnce({ archivedAt:new Date() });
    expect((await thread(request(), options)).status).toBe(400);
    expect((await list(request("?userId=invalid"))).status).toBe(400);
    expect(graph).not.toHaveBeenCalled();
  });
});
