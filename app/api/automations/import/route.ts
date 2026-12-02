import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { getWorkspaceInstagramAccount } from "@/lib/instagram-accounts";
import { generateReportShareSlug } from "@/lib/reports/share";
import { generateTrackedLinkSlug } from "@/lib/tracking/server";
import { withDmUtm } from "@/lib/tracking/utm";
import { linkSlotLabel } from "@/lib/automations/links";

/**
 * An imported link column is used only when it is a real, openable web URL.
 *
 * A prefix test alone accepts `https://`, which has no host: that would publish
 * a DM button nobody can open. The schema's `z.string().url()` makes the same
 * demand on the dashboard path, so both entry points agree.
 */
function httpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.hostname ? value : null;
  } catch {
    return null;
  }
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
    const validThirdUrl = httpUrl(campaign.thirdUrl);
    if (campaign.thirdUrl?.trim() && !validThirdUrl) {
      skipped.push({ row, reason: "third link must be a valid HTTP or HTTPS URL" });
      continue;
    }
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
    const linkCreates = (
      [
        [0, validTrackedUrl, "Primary campaign link"] as const,
        [1, httpUrl(campaign.secondaryUrl), campaign.secondaryButtonLabel] as const,
        [2, validThirdUrl, campaign.thirdButtonLabel] as const,
      ] satisfies ReadonlyArray<
        readonly [number, string | null, string | null | undefined]
      >
    ).flatMap(([position, url, label]) =>
      url
        ? [
            {
              workspaceId: context.workspaceId,
              slug: generateTrackedLinkSlug(),
              label: position === 0 ? "Primary campaign link" : linkSlotLabel(label),
              destinationUrl: withDmUtm(url, name),
              position,
            },
          ]
        : [],
    );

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
