import { NextRequest, NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import {
  isCampaignApiKeyRequest,
  resolveCampaignApiKey,
  settleCampaignApiKeyAudit,
} from "@/lib/campaign-api-keys";
import { prisma } from "@/lib/db/client";

export const runtime = "nodejs";

/**
 * The workspace's connected Instagram accounts — just enough for an account
 * selector. This is a single indexed query, unlike /api/dashboard/stats which
 * runs the full analytics aggregation. Pages that only need the account list
 * (e.g. the inbox) should use this so they aren't gated on heavy stats.
 */
export async function GET(request: NextRequest) {
  // A campaign API key may read the account list (it needs the
  // instagramAccountId to create a campaign); see docs/api-keys-campaigns.md.
  let workspaceId: string | null;
  let auditId: string | null = null;
  if (isCampaignApiKeyRequest(request)) {
    const resolved = await resolveCampaignApiKey(request);
    if (!resolved.ok) {
      return NextResponse.json(
        { success: false, error: resolved.error },
        { status: resolved.status }
      );
    }
    workspaceId = resolved.context.workspaceId;
    auditId = resolved.context.auditId;
  } else {
    workspaceId = await getCurrentWorkspaceId();
  }
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  let instagramAccounts;
  try {
    instagramAccounts = await prisma.instagramAccount.findMany({
      where: { workspaceId },
      orderBy: { connectedAt: "desc" },
      select: { id: true, username: true, instagramId: true, name: true },
    });
  } catch (error) {
    if (auditId) {
      await settleCampaignApiKeyAudit(auditId, {
        outcome: "DENIED",
        reason: "status:500 exception",
      });
    }
    throw error;
  }
  if (auditId) {
    await settleCampaignApiKeyAudit(auditId, { outcome: "ALLOWED" });
  }

  return NextResponse.json({
    success: true,
    data: {
      instagramAccounts,
      selectedInstagramAccountId: instagramAccounts[0]?.id ?? null,
    },
  });
}
