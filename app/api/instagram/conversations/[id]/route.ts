import { NextRequest, NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { getWorkspaceInstagramAccount } from "@/lib/instagram-accounts";
import { getConversationForUser, getConversationMessagesPage, isInstagramScopedUserId } from "@/lib/meta/client";
import { inboxReadError } from "../read-error";
import { decryptToken } from "@/lib/meta/oauth";

export interface ThreadMessage {
  id: string;
  text: string;
  fromMe: boolean;
  fromUsername: string | null;
  fromId?: string | null;
  createdTime: string | null;
}

export interface ThreadResponse {
  messages: ThreadMessage[];
  nextCursor: string | null;
  partial: boolean;
}

type RouteProps = { params: Promise<{ id: string }> };

// One page of visible history per request, chronological within each page.
export async function GET(request: NextRequest, { params }: RouteProps) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const { id: conversationId } = await params;

  const account = await getWorkspaceInstagramAccount(
    workspaceId,
    request.nextUrl.searchParams.get("instagramAccountId")
  );
  if (!account || account.archivedAt) {
    return NextResponse.json(
      { success: false, error: "Instagram account not connected." },
      { status: 400 }
    );
  }

  const userId = request.nextUrl.searchParams.get("userId");
  if (userId !== null && (!isInstagramScopedUserId(userId) || userId === account.instagramId)) {
    return NextResponse.json({ success: false, error: "Invalid Instagram recipient ID." }, { status: 400 });
  }

  try {
    const accessToken = decryptToken(account.accessToken);
    if (userId !== null) {
      const match = await getConversationForUser(accessToken, account.instagramId, userId);
      if (match?.id !== conversationId) {
        return NextResponse.json({ success: false, error: "No verified conversation for this recipient." }, { status: 404 });
      }
    }
    const page = await getConversationMessagesPage(accessToken, conversationId, request.nextUrl.searchParams.get("after"));

    // The API returns newest-first; reverse to read top-to-bottom.
    const messages: ThreadMessage[] = page.data
      .map((m) => ({
        id: m.id,
        text: m.message ?? "",
        fromMe: m.from?.id === account.instagramId,
        fromUsername: m.from?.username ?? null,
        fromId: m.from?.id ?? null,
        createdTime: m.created_time ?? null,
      }))
      .reverse();

    const data: ThreadResponse = { messages, nextCursor: page.nextCursor, partial: page.partial };
    return NextResponse.json({ success: true, data });
  } catch (err) {
    return inboxReadError(err);
  }
}
