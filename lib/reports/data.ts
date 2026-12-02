import { prisma } from "@/lib/db/client";
import {
  normalizeTopKeywords,
  summarizeClicks,
  summarizeDmStatuses,
} from "@/lib/tracking/analytics";
import { buildReportUrl, isReportBranded } from "@/lib/reports/share";
import { orderTrackedLinks } from "@/lib/automations/links";

function getHostname(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function getDayWindow(daysAgo: number) {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  start.setDate(start.getDate() - daysAgo);

  const end = new Date(start);
  end.setDate(end.getDate() + 1);

  return { start, end };
}

export async function getCampaignReportBySlug(shareSlug: string) {
  const automation = await prisma.automation.findFirst({
    where: {
      reportShareSlug: shareSlug,
      reportShareEnabled: true,
    },
    select: {
      id: true,
      workspaceId: true,
      name: true,
      goal: true,
      triggerType: true,
      postUrl: true,
      keywords: true,
      isActive: true,
      createdAt: true,
      updatedAt: true,
      reportShareSlug: true,
      workspace: {
        select: {
          name: true,
        },
      },
      instagramAccount: {
        select: {
          username: true,
        },
      },
      trackedLinks: {
        select: {
          id: true,
          slug: true,
          destinationUrl: true,
          position: true,
          createdAt: true,
          _count: { select: { clicks: true } },
        },
        orderBy: { createdAt: "asc" },
      },
    },
  });

  if (!automation || !automation.reportShareSlug) {
    return null;
  }

  const [statusRows, clickCount, clickerRows, keywordRows, latestSentLog] =
    await Promise.all([
      prisma.dmLog.groupBy({
        by: ["status"],
        where: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
        },
        _count: { _all: true },
      }),
      prisma.linkClick.count({
        where: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
        },
      }),
      // Distinct DMs clicked = the report's rate numerator.
      prisma.linkClick.groupBy({
        by: ["dmLogId"],
        where: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          dmLogId: { not: null },
        },
        _count: { _all: true },
      }),
      prisma.dmLog.groupBy({
        by: ["matchedKeyword"],
        where: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          matchedKeyword: { not: null },
        },
        _count: { _all: true },
      }),
      prisma.dmLog.findFirst({
        where: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          status: "SENT",
        },
        orderBy: { dmSentAt: "desc" },
        select: { dmSentAt: true, createdAt: true },
      }),
    ]);

  const statusSummary = summarizeDmStatuses(
    statusRows.map((row) => ({
      status: row.status,
      _count: row._count._all,
    }))
  );
  const clickSummary = summarizeClicks(
    clickCount,
    clickerRows,
    statusSummary.sent
  );
  const topKeywords = normalizeTopKeywords(
    keywordRows.map((row) => ({
      matchedKeyword: row.matchedKeyword,
      _count: row._count._all,
    }))
  );
  const daily = await Promise.all(
    Array.from({ length: 7 }, async (_, index) => {
      const daysAgo = 6 - index;
      const { start, end } = getDayWindow(daysAgo);
      const [sent, clicks] = await Promise.all([
        prisma.dmLog.count({
          where: {
            workspaceId: automation.workspaceId,
            automationId: automation.id,
            status: "SENT",
            createdAt: { gte: start, lt: end },
          },
        }),
        prisma.linkClick.count({
          where: {
            workspaceId: automation.workspaceId,
            automationId: automation.id,
            createdAt: { gte: start, lt: end },
          },
        }),
      ]);

      return {
        date: start.toLocaleDateString("en-US", {
          month: "short",
          day: "numeric",
        }),
        sent,
        clicks,
      };
    })
  );

  return {
    shareSlug: automation.reportShareSlug,
    reportUrl: buildReportUrl(automation.reportShareSlug),
    generatedAt: new Date(),
    branded: isReportBranded(),
    workspace: {
      name: automation.workspace.name,
    },
    campaign: {
      name: automation.name,
      goal: automation.goal,
      triggerType: automation.triggerType,
      postUrl: automation.postUrl,
      keywords: automation.keywords,
      isActive: automation.isActive,
      createdAt: automation.createdAt,
      updatedAt: automation.updatedAt,
      instagramUsername: automation.instagramAccount.username,
    },
    metrics: {
      sent: statusSummary.sent,
      skipped: statusSummary.skipped,
      failed: statusSummary.failed,
      clicks: clickSummary.clicks,
      uniqueClickers: clickSummary.uniqueClickers,
      ctr: clickSummary.ctr,
      latestSentAt: latestSentLog?.dmSentAt ?? latestSentLog?.createdAt ?? null,
    },
    topKeywords,
    daily,
    // Button order, primary first — each link's clicks stay attributed to the
    // link that was actually tapped.
    trackedLinks: orderTrackedLinks(automation.trackedLinks).map((link) => ({
      slug: link.slug,
      destinationHost: getHostname(link.destinationUrl),
      clicks: link._count.clicks,
    })),
  };
}
