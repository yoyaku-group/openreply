import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { getWorkspaceInstagramAccount } from "@/lib/instagram-accounts";
import { generateReportShareSlug } from "@/lib/reports/share";
import { generateTrackedLinkSlug } from "@/lib/tracking/server";
import { withDmUtm } from "@/lib/tracking/utm";
import { linkSlotLabel } from "@/lib/automations/links";

/** An imported link column is used only when it looks like a web URL. */
function httpUrl(value: string | null | undefined): string | null {
  return value && /^https?:\/\//i.test(value) ? value : null;
}
import {
  canManageCampaigns,
  getCurrentWorkspaceContext,
} from "@/lib/workspace-access";

const campaignSchema = z.object({
  postId: z.string().min(1),
  postUrl: z.string().optional().nullable(),
  // An empty keyword column means any comment qualifies.
  keywords: z.array(z.string().min(1).max(50)).max(10).default([]),
  dmMessage: z.string().min(1).max(1000),
  name: z.string().max(100).optional().nullable(),
  goal: z.string().max(120).optional().nullable(),
  publicReplyMessage: z.string().max(1000).optional().nullable(),
  trackedUrl: z.string().optional().nullable(),
  // Optional extra DM buttons, imported exactly like the first link.
  secondaryUrl: z.string().optional().nullable(),
  secondaryButtonLabel: z.string().max(20).optional().nullable(),
  thirdUrl: z.string().optional().nullable(),
  thirdButtonLabel: z.string().max(20).optional().nullable(),
  wholeWordMatch: z.boolean().optional().default(true),
  isActive: z.boolean().optional().default(true),
});

const importSchema = z.object({
  instagramAccountId: z.string().min(1),
  campaigns: z.array(campaignSchema).min(1).max(200),
});

export async function POST(request: NextRequest) {
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }
  if (!canManageCampaigns(context.role)) {
    return NextResponse.json(
      { success: false, error: "Only editors, admins, and owners can import campaigns" },
      { status: 403 }
    );
  }

  const body = await request.json();
  const parsed = importSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: "Invalid import data" },
      { status: 400 }
    );
  }

  const account = await getWorkspaceInstagramAccount(
    context.workspaceId,
    parsed.data.instagramAccountId
  );
  if (!account) {
    return NextResponse.json(
      { success: false, error: "Instagram account not found" },
      { status: 400 }
    );
  }

  const existing = await prisma.automation.findMany({
    where: { instagramAccountId: account.id },
    select: { postId: true },
  });
  const usedPostIds = new Set(existing.map((a) => a.postId));

  const created: { name: string; postId: string }[] = [];
  const skipped: { row: number; reason: string }[] = [];

  let row = 0;
  for (const campaign of parsed.data.campaigns) {
    row++;
    if (usedPostIds.has(campaign.postId)) {
      skipped.push({ row, reason: "a campaign already exists for this post" });
      continue;
    }

    const validTrackedUrl = httpUrl(campaign.trackedUrl);
    // An empty keyword column means any comment, so every imported row without
    // a word lands on the same rule the builder now defaults to.
    const matchAnyWord = campaign.keywords.length === 0;
    const name =
      (campaign.name ?? "").trim().slice(0, 100) ||
      (matchAnyWord
        ? "Imported: any comment"
        : `Imported: ${campaign.keywords[0]}`);
    const publicReply = (campaign.publicReplyMessage ?? "").trim();
    // Imported rows carry no catalogue reference, so the UTM campaign is a
    // slug of the row name — the same tag every imported link gets.
    const secondaryUrl = httpUrl(campaign.secondaryUrl);
    const thirdUrl = httpUrl(campaign.thirdUrl);
    const linkCreates = [
      validTrackedUrl && {
        workspaceId: context.workspaceId,
        slug: generateTrackedLinkSlug(),
        label: "Primary campaign link",
        destinationUrl: withDmUtm(validTrackedUrl, name),
        position: 0,
      },
      secondaryUrl && {
        workspaceId: context.workspaceId,
        slug: generateTrackedLinkSlug(),
        label: linkSlotLabel(campaign.secondaryButtonLabel),
        destinationUrl: withDmUtm(secondaryUrl, name),
        position: 1,
      },
      thirdUrl && {
        workspaceId: context.workspaceId,
        slug: generateTrackedLinkSlug(),
        label: linkSlotLabel(campaign.thirdButtonLabel),
        destinationUrl: withDmUtm(thirdUrl, name),
        position: 2,
      },
    ].filter(<T>(link: T | null | undefined): link is T => Boolean(link));

    await prisma.automation.create({
      data: {
        name,
        goal: (campaign.goal ?? "").trim().slice(0, 120) || null,
        postId: campaign.postId,
        postUrl: campaign.postUrl ?? null,
        keywords: matchAnyWord ? [] : campaign.keywords,
        matchAnyWord,
        dmMessage: campaign.dmMessage.slice(0, 1000),
        publicReplyEnabled: Boolean(publicReply),
        publicReplyMessage: publicReply ? publicReply.slice(0, 1000) : null,
        isActive: campaign.isActive,
        wholeWordMatch: campaign.wholeWordMatch,
        workspaceId: context.workspaceId,
        instagramAccountId: account.id,
        reportShareSlug: generateReportShareSlug(),
        ...(linkCreates.length > 0
          ? { trackedLinks: { create: linkCreates } }
          : {}),
      },
    });

    usedPostIds.add(campaign.postId);
    created.push({ name, postId: campaign.postId });
  }

  return NextResponse.json({
    success: true,
    data: { created, skipped },
  });
}
