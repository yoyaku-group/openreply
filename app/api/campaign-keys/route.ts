import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  CampaignApiKeyMintError,
  isCampaignApiKeyRequest,
  mintCampaignApiKey,
} from "@/lib/campaign-api-keys";
import { prisma } from "@/lib/db/client";
import {
  canManageWorkspace,
  getCurrentWorkspaceContext,
} from "@/lib/workspace-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Manage your own campaign API keys (docs/api-keys-campaigns.md).
 * Browser session only: a key can never list, mint or revoke keys.
 */

const mintSchema = z.object({
  name: z.string().min(1).max(80),
  ttlDays: z.number().int().min(1).max(366).optional(),
});

function sessionOnly(): NextResponse {
  return NextResponse.json(
    {
      success: false,
      error: "API keys are managed from a signed-in session, not with a key",
    },
    { status: 403 },
  );
}

const keySelect = {
  id: true,
  userId: true,
  name: true,
  prefix: true,
  createdAt: true,
  lastUsedAt: true,
  expiresAt: true,
  revokedAt: true,
} as const;

export async function GET(request: NextRequest) {
  if (isCampaignApiKeyRequest(request)) return sessionOnly();
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 },
    );
  }
  const keys = await prisma.campaignApiKey.findMany({
    where: canManageWorkspace(context.role)
      ? { workspaceId: context.workspaceId }
      : { workspaceId: context.workspaceId, userId: context.userId },
    orderBy: { createdAt: "desc" },
    select: keySelect,
  });
  return NextResponse.json({ success: true, data: { keys } });
}

export async function POST(request: NextRequest) {
  if (isCampaignApiKeyRequest(request)) return sessionOnly();
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 },
    );
  }
  const parsed = mintSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      {
        success: false,
        error: "Invalid input",
        details: parsed.error.flatten(),
      },
      { status: 400 },
    );
  }
  try {
    const minted = await mintCampaignApiKey({
      workspaceId: context.workspaceId,
      userId: context.userId,
      name: parsed.data.name,
      ttlDays: parsed.data.ttlDays,
    });
    // The clear token is returned once and never stored.
    return NextResponse.json(
      { success: true, data: { token: minted.token, key: minted.key } },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof CampaignApiKeyMintError) {
      return NextResponse.json(
        { success: false, error: error.message },
        { status: error.status },
      );
    }
    throw error;
  }
}

export async function DELETE(request: NextRequest) {
  if (isCampaignApiKeyRequest(request)) return sessionOnly();
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 },
    );
  }
  const keyId = request.nextUrl.searchParams.get("id");
  if (!keyId) {
    return NextResponse.json(
      { success: false, error: "Missing key ID" },
      { status: 400 },
    );
  }
  const key = await prisma.campaignApiKey.findFirst({
    where: { id: keyId, workspaceId: context.workspaceId },
    select: { id: true, userId: true, revokedAt: true },
  });
  if (
    !key ||
    (key.userId !== context.userId && !canManageWorkspace(context.role))
  ) {
    return NextResponse.json(
      { success: false, error: "Key not found" },
      { status: 404 },
    );
  }
  if (!key.revokedAt) {
    await prisma.campaignApiKey.update({
      where: { id: key.id },
      data: { revokedAt: new Date() },
    });
  }
  return NextResponse.json({ success: true, data: { revoked: true } });
}
