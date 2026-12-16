import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@/app/generated/prisma/client";
import {
  createAutomationSchema,
  updateAutomationSchema,
} from "@/lib/automations/schema";
import type { TriggerType } from "@/lib/automations/schema";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { calculateCtr, normalizeTopKeywords } from "@/lib/tracking/analytics";
import { buildTrackedUrl } from "@/lib/tracking/message";
import { generateTrackedLinkSlug } from "@/lib/tracking/server";
import { withDmUtm } from "@/lib/tracking/utm";
import { buildReportUrl, generateReportShareSlug } from "@/lib/reports/share";
import { normalizeInboundDmKeywords } from "@/lib/automations/inbound-dm";
import {
  linkSlotLabel,
  orderTrackedLinks,
  resolveLinkSlots,
  type LinkPosition,
} from "@/lib/automations/links";
import {
  catnoTagsEqual,
  findActivePostCatalogueConflict,
  findPendingCatalogueConflict,
  findUnboundCalendarConflict,
  lockPendingAutomationAccount,
  normalizeCatnoTag,
  type PendingCatalogueConflict,
} from "@/lib/automations/catalogue";
import { isAttachBinderEnabled } from "@/lib/release-sync/attach-pending-automations";
import { getMediaById } from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import {
  InstagramCapabilityBlockedError,
  assertInstagramCommentCapability,
  assertInstagramMessageCapability,
  campaignRequiresMessageCapability,
} from "@/lib/meta/capabilities";
import {
  canManageCampaigns,
  getCurrentWorkspaceContext,
} from "@/lib/workspace-access";
import {
  isCampaignApiKeyRequest,
  resolveCampaignApiKey,
  settleCampaignApiKeyAudit,
} from "@/lib/campaign-api-keys";

// This list is read-your-writes (created/imported campaigns must show up
// immediately), so never cache it at the route or CDN layer.
export const dynamic = "force-dynamic";

interface AutomationConfiguration {
  triggerType: TriggerType;
  postId?: string | null;
  pendingNextReel: boolean;
  matchAnyPost: boolean;
  catnoTag?: string | null;
  keywords: string[];
  matchAnyWord: boolean;
  openingDmEnabled: boolean;
  openingDmMessage?: string | null;
  openingDmButtonLabel?: string | null;
}

interface ConfigurationIssue {
  path: string;
  message: string;
}

function validateAutomationConfiguration(
  configuration: AutomationConfiguration,
): ConfigurationIssue[] {
  const issues: ConfigurationIssue[] = [];

  if (configuration.triggerType === "INBOUND_DM") {
    if (configuration.matchAnyWord) {
      issues.push({
        path: "matchAnyWord",
        message: "Inbound DM campaigns require exact keywords",
      });
    }

    const normalized = normalizeInboundDmKeywords(configuration.keywords);
    if (configuration.keywords.length === 0) {
      issues.push({
        path: "keywords",
        message: "Add at least one exact inbound DM keyword",
      });
    } else if (normalized.invalid.length > 0) {
      issues.push({
        path: "keywords",
        message:
          "Inbound DM keywords must each be one exact word or catalogue token",
      });
    } else if (normalized.duplicates.length > 0) {
      issues.push({
        path: "keywords",
        message: "Inbound DM keywords must be unique after normalization",
      });
    }
    return issues;
  }

  if (
    !configuration.matchAnyPost &&
    !configuration.pendingNextReel &&
    !configuration.postId
  ) {
    issues.push({
      path: "postId",
      message: "Choose which post(s) trigger the campaign",
    });
  }
  if (configuration.pendingNextReel && configuration.matchAnyPost) {
    issues.push({
      path: "pendingNextReel",
      message: "Choose either the next post or any post, not both",
    });
  }
  if (configuration.catnoTag) {
    if (configuration.triggerType !== "COMMENT") {
      issues.push({
        path: "catnoTag",
        message: "Catalogue hashtags only apply to comment campaigns",
      });
    }
    if (!configuration.pendingNextReel && !configuration.postId) {
      issues.push({
        path: "catnoTag",
        message: "A catalogue hashtag is only valid while waiting for a future publication",
      });
    }
    if (
      configuration.pendingNextReel &&
      (configuration.matchAnyPost || configuration.postId)
    ) {
      issues.push({
        path: "catnoTag",
        message: "A catalogue hashtag cannot be combined with an existing post or any-post target",
      });
    }
  }
  if (!configuration.matchAnyWord && configuration.keywords.length === 0) {
    issues.push({
      path: "keywords",
      message: "Add at least one keyword, or match any word",
    });
  }
  if (
    configuration.openingDmEnabled &&
    (!configuration.openingDmMessage?.trim() ||
      !configuration.openingDmButtonLabel?.trim())
  ) {
    issues.push({
      path: "openingDmMessage",
      message: "Opening DM needs a message and a button label",
    });
  }
  return issues;
}

function configurationError(issues: ConfigurationIssue[]) {
  const fieldErrors: Record<string, string[]> = {};
  for (const issue of issues) {
    fieldErrors[issue.path] = [
      ...(fieldErrors[issue.path] ?? []),
      issue.message,
    ];
  }
  return NextResponse.json(
    {
      success: false,
      error: "Invalid input",
      details: { formErrors: [], fieldErrors },
    },
    { status: 400 },
  );
}

function inboundDmOnlyFields() {
  return {
    postId: null,
    postUrl: null,
    pendingNextReel: false,
    matchAnyPost: false,
    catnoTag: null,
    matchAnyWord: false,
    openingDmEnabled: false,
    openingDmMessage: null,
    openingDmButtonLabel: null,
    requireFollow: false,
    followPromptMessage: null,
    followPromptButtonLabel: null,
    followUpEnabled: false,
    followUpMessage: null,
    publicReplyEnabled: false,
    publicReplyMessage: null,
    publicReplyMessages: [] as string[],
  };
}

async function findInboundKeywordConflicts(
  input: {
    instagramAccountId: string;
    keywords: string[];
    excludeAutomationId?: string;
  },
  client: Pick<Prisma.TransactionClient, "automation"> = prisma,
) {
  const requested = new Set(
    normalizeInboundDmKeywords(input.keywords).normalized,
  );
  if (requested.size === 0) return [];

  const activeCampaigns = await client.automation.findMany({
    where: {
      instagramAccountId: input.instagramAccountId,
      triggerType: "INBOUND_DM",
      isActive: true,
      ...(input.excludeAutomationId
        ? { id: { not: input.excludeAutomationId } }
        : {}),
    },
    select: { id: true, name: true, keywords: true },
  });

  return activeCampaigns.flatMap((campaign) => {
    const overlap = normalizeInboundDmKeywords(
      campaign.keywords,
    ).normalized.filter((keyword) => requested.has(keyword));
    return overlap.length > 0 ? [{ ...campaign, overlap }] : [];
  });
}

type InboundKeywordConflicts = Awaited<
  ReturnType<typeof findInboundKeywordConflicts>
>;

function inboundKeywordConflictResponse(conflicts: InboundKeywordConflicts) {
  return NextResponse.json(
    {
      success: false,
      code: "INBOUND_KEYWORD_CONFLICT",
      error: `An active inbound DM campaign already uses: ${conflicts
        .flatMap((conflict) => conflict.overlap)
        .join(", ")}`,
      conflicts,
    },
    { status: 409 },
  );
}

async function lockInboundKeywordAccount(
  tx: Prisma.TransactionClient,
  instagramAccountId: string,
) {
  // Serialize active inbound-keyword writes per Instagram account. The
  // conflict check and the write happen under this transaction-scoped lock,
  // so two concurrent activations cannot both pass the check.
  // $executeRaw: the lock call returns void, which $queryRaw cannot deserialize (Prisma driver adapter).
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(
    hashtext('openreply:inbound-dm-keywords'),
    hashtext(${instagramAccountId})
  )`;
}

/**
 * A user-armed "next post or reel" campaign has no post to tell it apart from
 * its siblings, so exactly one may wait per Instagram account. Catalogue-tagged
 * campaigns (calendar releases) are exempt: they bind deterministically by
 * #catno caption match, so several can wait safely.
 */
async function findPendingNextConflict(
  input: { instagramAccountId: string; excludeAutomationId?: string },
  client: Pick<Prisma.TransactionClient, "automation"> = prisma,
) {
  return client.automation.findFirst({
    where: {
      instagramAccountId: input.instagramAccountId,
      pendingNextReel: true,
      catnoTag: null,
      ...(input.excludeAutomationId
        ? { id: { not: input.excludeAutomationId } }
        : {}),
    },
    select: { id: true, name: true },
  });
}

function pendingNextConflictResponse(conflict: { id: string; name: string }) {
  return NextResponse.json(
    {
      success: false,
      code: "PENDING_NEXT_CONFLICT",
      error: `"${conflict.name}" is already waiting for the next post or reel on this Instagram account. Bind it to a specific post or stop it before arming another one.`,
      conflict,
    },
    { status: 409 },
  );
}

function catalogueConflictResponse(
  conflict: PendingCatalogueConflict,
  catnoTag: string,
) {
  return NextResponse.json(
    {
      success: false,
      code: "CATALOGUE_REF_CONFLICT",
      error: `"${conflict.name}" is already waiting for #${catnoTag}. Open that campaign and change its target, or wait for it to attach to its publication before arming another one.`,
      conflict,
      conflictUrl: `/campaigns/${conflict.id}`,
    },
    { status: 409 },
  );
}

function calendarConflictResponse(conflict: PendingCatalogueConflict) {
  return NextResponse.json(
    {
      success: false,
      code: "CALENDAR_CAMPAIGN_CONFLICT",
      error: `Calendar is already planning this release as "${conflict.name}". Review that Calendar campaign instead of creating a second DM CTA.`,
      conflict,
      conflictUrl: `/campaigns/${conflict.id}`,
    },
    { status: 409 },
  );
}

function calendarPostConflictResponse(conflict: PendingCatalogueConflict) {
  return NextResponse.json(
    {
      success: false,
      code: "CALENDAR_CAMPAIGN_CONFLICT",
      error: `"${conflict.name}" is already active on this post for the same catalogue reference. Activating this Calendar campaign would send a second private message to every commenter. Pause the other campaign first.`,
      conflict,
      conflictUrl: `/campaigns/${conflict.id}`,
    },
    { status: 409 },
  );
}

function catalogueBinderDisabledResponse() {
  return NextResponse.json(
    {
      success: false,
      code: "CATALOGUE_BINDING_DISABLED",
      error:
        "Future-publication campaigns cannot be armed yet on this deployment. Save the campaign as a draft and contact an administrator before validating it for publication.",
    },
    { status: 409 },
  );
}

async function postAccessibilityError(
  account: {
    id: string;
    username: string;
    workspaceId: string;
    accessToken: string;
  },
  postId: string,
  triggerType: "COMMENT" | "INBOUND_DM" = "COMMENT",
) {
  try {
    const accessToken = decryptToken(account.accessToken);
    await getMediaById(accessToken, postId);
    if (triggerType === "COMMENT") {
      // COMMENT-trigger automations also need read access to the post's
      // comment stream — silently dead without instagram_business_manage_comments
      // (see logs-yoyaku-io/interventions/2026-08-27-openreply-slapfunk-reel-automation.md).
      await assertInstagramCommentCapability({
        accountId: account.id,
        workspaceId: account.workspaceId,
      });
    }
    return null;
  } catch (error) {
    if (error instanceof InstagramCapabilityBlockedError) {
      return NextResponse.json(
        {
          success: false,
          code: error.code,
          error: error.message,
          feature: error.feature,
          blockers: error.blockers,
          fixUrl: error.fixUrl,
          accountId: error.accountId,
          accountUsername: error.accountUsername,
          postId,
        },
        { status: 409 },
      );
    }
    return NextResponse.json(
      {
        success: false,
        code: "POST_NOT_ACCESSIBLE",
        error: `This post is not accessible from @${account.username}. Choose media published by this connected account or keep the campaign paused.`,
      },
      { status: 409 },
    );
  }
}

/**
 * Who is calling: a browser session, or a campaign API key
 * (docs/api-keys-campaigns.md). A request with an Authorization header is
 * always a key request and never falls back to the session cookie.
 */
type CampaignActor =
  | { kind: "session"; workspaceId: string }
  | { kind: "api-key"; workspaceId: string; keyId: string; auditId: string };

type ActorResolution = { actor: CampaignActor } | { response: NextResponse };

async function resolveCampaignActor(
  request: NextRequest,
  denyMessage: string | null,
): Promise<ActorResolution> {
  if (isCampaignApiKeyRequest(request)) {
    const resolved = await resolveCampaignApiKey(request);
    if (!resolved.ok) {
      return {
        response: NextResponse.json(
          { success: false, error: resolved.error },
          { status: resolved.status },
        ),
      };
    }
    return {
      actor: {
        kind: "api-key",
        workspaceId: resolved.context.workspaceId,
        keyId: resolved.context.keyId,
        auditId: resolved.context.auditId,
      },
    };
  }

  if (denyMessage === null) {
    const workspaceId = await getCurrentWorkspaceId();
    if (!workspaceId) {
      return {
        response: NextResponse.json(
          { success: false, error: "Unauthorized" },
          { status: 401 },
        ),
      };
    }
    return { actor: { kind: "session", workspaceId } };
  }

  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return {
      response: NextResponse.json(
        { success: false, error: "Unauthorized" },
        { status: 401 },
      ),
    };
  }
  if (!canManageCampaigns(context.role)) {
    return {
      response: NextResponse.json(
        { success: false, error: denyMessage },
        { status: 403 },
      ),
    };
  }
  return { actor: { kind: "session", workspaceId: context.workspaceId } };
}

function apiKeyForbidden(error: string): NextResponse {
  return NextResponse.json(
    { success: false, code: "API_KEY_FORBIDDEN", error },
    { status: 403 },
  );
}

/**
 * Run a handler and settle the key request's audit row with the final
 * status: the changed field names for an allowed PATCH, the campaign id for
 * a create, the error code for a refusal. A handler that throws is recorded
 * as DENIED before the error propagates.
 */
async function runAudited(
  request: NextRequest,
  actor: CampaignActor,
  handler: () => Promise<NextResponse>,
): Promise<NextResponse> {
  if (actor.kind !== "api-key") return handler();

  let fields: string | null = null;
  if (request.method === "PATCH") {
    const body = (await request
      .clone()
      .json()
      .catch(() => null)) as Record<string, unknown> | null;
    if (body && typeof body === "object") {
      fields = `fields:${Object.keys(body).sort().join(",")}`;
    }
  }

  let response: NextResponse;
  try {
    response = await handler();
  } catch (error) {
    await settleCampaignApiKeyAudit(actor.auditId, {
      outcome: "DENIED",
      reason: "status:500 exception",
      automationId: request.nextUrl.searchParams.get("id"),
    });
    throw error;
  }

  let automationId = request.nextUrl.searchParams.get("id");
  if (!automationId && request.method === "POST" && response.ok) {
    const body = (await response
      .clone()
      .json()
      .catch(() => null)) as { data?: { id?: unknown } } | null;
    automationId = typeof body?.data?.id === "string" ? body.data.id : null;
  }
  let reason: string | null = response.ok ? fields : null;
  if (!response.ok) {
    const body = (await response
      .clone()
      .json()
      .catch(() => null)) as { code?: unknown; error?: unknown } | null;
    const label =
      typeof body?.code === "string"
        ? body.code
        : typeof body?.error === "string"
          ? body.error
          : "";
    reason = `status:${response.status}${label ? ` ${label}` : ""}`;
  }
  await settleCampaignApiKeyAudit(actor.auditId, {
    outcome: response.ok ? "ALLOWED" : "DENIED",
    reason,
    automationId,
  });
  return response;
}

export async function GET(request: NextRequest) {
  const resolution = await resolveCampaignActor(request, null);
  if ("response" in resolution) return resolution.response;
  const { actor } = resolution;
  return runAudited(request, actor, () =>
    listCampaigns(request, actor.workspaceId),
  );
}

export async function POST(request: NextRequest) {
  const resolution = await resolveCampaignActor(
    request,
    "Only editors, admins, and owners can create campaigns",
  );
  if ("response" in resolution) return resolution.response;
  const { actor } = resolution;
  return runAudited(request, actor, () => createCampaign(request, actor));
}

export async function PATCH(request: NextRequest) {
  const resolution = await resolveCampaignActor(
    request,
    "Only editors, admins, and owners can update campaigns",
  );
  if ("response" in resolution) return resolution.response;
  const { actor } = resolution;
  return runAudited(request, actor, () => updateCampaign(request, actor));
}

export async function DELETE(request: NextRequest) {
  const resolution = await resolveCampaignActor(
    request,
    "Only editors, admins, and owners can delete campaigns",
  );
  if ("response" in resolution) return resolution.response;
  const { actor } = resolution;
  return runAudited(request, actor, () => deleteCampaign(request, actor));
}

async function listCampaigns(
  request: NextRequest,
  workspaceId: string,
): Promise<NextResponse> {
  const instagramAccountId =
    request.nextUrl.searchParams.get("instagramAccountId");
  const accountFilter =
    instagramAccountId && instagramAccountId !== "all"
      ? { instagramAccountId }
      : {};

  const automations = await prisma.automation.findMany({
    where: { workspaceId, lifecycle: { not: "ARCHIVED" }, ...accountFilter },
    include: {
      instagramAccount: {
        select: { username: true, instagramId: true },
      },
      _count: {
        select: { dmLogs: true },
      },
      trackedLinks: {
        select: {
          id: true,
          slug: true,
          label: true,
          destinationUrl: true,
          position: true,
          createdAt: true,
          _count: { select: { clicks: true } },
        },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  const automationsWithReports = await Promise.all(
    automations.map(async (automation) => {
      if (automation.reportShareSlug) return automation;

      const updated = await prisma.automation.update({
        where: { id: automation.id },
        data: { reportShareSlug: generateReportShareSlug() },
        select: { reportShareSlug: true },
      });

      return {
        ...automation,
        reportShareSlug: updated.reportShareSlug,
      };
    }),
  );

  const [statusCounts, clickCounts, clickerCounts, keywordCounts] =
    await Promise.all([
    prisma.dmLog.groupBy({
      by: ["automationId", "status"],
      where: { workspaceId },
      _count: { _all: true },
    }),
    // Raw clicks stay reported (repeat opens are real traffic), but they are
    // not a usable rate numerator: one person clicking five times is 500% of a
    // single send. The rate is computed from distinct clickers below.
    prisma.linkClick.groupBy({
      by: ["automationId"],
      where: { workspaceId },
      _count: { _all: true },
    }),
    // One row per (automation, dmLogId) group = distinct DMs that were clicked.
    prisma.linkClick.groupBy({
      by: ["automationId", "dmLogId"],
      where: { workspaceId, dmLogId: { not: null } },
      _count: { _all: true },
    }),
    prisma.dmLog.groupBy({
      by: ["automationId", "matchedKeyword"],
      where: { workspaceId, matchedKeyword: { not: null } },
      _count: { _all: true },
    }),
  ]);

  const analytics = new Map<
    string,
    {
      sent: number;
      skipped: number;
      failed: number;
      clicks: number;
      uniqueClickers: number;
      topKeywords: { keyword: string; count: number }[];
    }
  >();

  for (const automation of automationsWithReports) {
    analytics.set(automation.id, {
      sent: 0,
      skipped: 0,
      failed: 0,
      clicks: 0,
      uniqueClickers: 0,
      topKeywords: [],
    });
  }

  for (const row of statusCounts) {
    const item = analytics.get(row.automationId);
    if (!item) continue;
    const count = row._count._all;
    if (row.status === "SENT") item.sent += count;
    if (row.status === "FAILED") item.failed += count;
    if (row.status.startsWith("SKIPPED_")) item.skipped += count;
  }

  for (const row of clickCounts) {
    const item = analytics.get(row.automationId);
    if (item) item.clicks = row._count._all;
  }

  for (const row of clickerCounts) {
    const item = analytics.get(row.automationId);
    if (item) item.uniqueClickers += 1;
  }

  for (const automation of automationsWithReports) {
    const item = analytics.get(automation.id);
    if (!item) continue;
    item.topKeywords = normalizeTopKeywords(
      keywordCounts
        .filter((row) => row.automationId === automation.id)
        .map((row) => ({
          matchedKeyword: row.matchedKeyword,
          _count: row._count._all,
        })),
      3,
    );
  }

  return NextResponse.json(
    {
      success: true,
      data: automationsWithReports.map((automation) => {
        const item = analytics.get(automation.id) ?? {
          sent: 0,
          skipped: 0,
          failed: 0,
          clicks: 0,
          uniqueClickers: 0,
          topKeywords: [],
        };

        return {
          ...automation,
          // Button order, primary first, whatever the rows' creation order.
          trackedLinks: orderTrackedLinks(automation.trackedLinks).map(
            (link) => ({
              ...link,
              trackedUrl: buildTrackedUrl(link.slug),
            }),
          ),
          reportUrl: automation.reportShareSlug
            ? buildReportUrl(automation.reportShareSlug)
            : null,
          analytics: {
            ...item,
            ctr: calculateCtr(item.uniqueClickers, item.sent),
          },
        };
      }),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

function capabilityBlockedResponse(error: InstagramCapabilityBlockedError) {
  return NextResponse.json(
    {
      success: false,
      code: error.code,
      error: error.message,
      feature: error.feature,
      blockers: error.blockers,
      fixUrl: error.fixUrl,
      accountId: error.accountId,
      accountUsername: error.accountUsername,
    },
    { status: 409 },
  );
}

async function createCampaign(
  request: NextRequest,
  actor: CampaignActor,
): Promise<NextResponse> {
  const workspaceId = actor.workspaceId;

  const body = await request.json();
  const parsed = createAutomationSchema.safeParse(body);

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

  if (actor.kind === "api-key") {
    if (parsed.data.publicReplyEnabled) {
      return apiKeyForbidden(
        "House style: an API key never enables a public reply under comments",
      );
    }
    // A key only ever creates a draft: activation is a human dashboard click.
    parsed.data.isActive = false;
  }

  const configurationIssues = validateAutomationConfiguration(parsed.data);
  if (configurationIssues.length > 0) {
    return configurationError(configurationIssues);
  }

  const catnoTag = parsed.data.catnoTag ?? null;
  if (catnoTag && !parsed.data.pendingNextReel) {
    return configurationError([
      {
        path: "catnoTag",
        message:
          "A catalogue hashtag campaign must wait for a future publication",
      },
    ]);
  }
  if (catnoTag && !parsed.data.trackedDestinationUrl) {
    return configurationError([
      {
        path: "trackedDestinationUrl",
        message:
          "Add the destination link for a future-publication campaign (required even for a draft)",
      },
    ]);
  }

  const requestedInstagramAccountId =
    parsed.data.instagramAccountId && parsed.data.instagramAccountId !== "all"
      ? parsed.data.instagramAccountId
      : null;

  const [workspace, instagramAccount] = await Promise.all([
    prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true },
    }),
    requestedInstagramAccountId
      ? prisma.instagramAccount.findFirst({
          where: { id: requestedInstagramAccountId, workspaceId },
        })
      : prisma.instagramAccount.findFirst({
          where: { workspaceId },
          orderBy: { connectedAt: "desc" },
        }),
  ]);

  if (!workspace) {
    return NextResponse.json(
      { success: false, error: "Workspace not found" },
      { status: 404 },
    );
  }

  if (!instagramAccount) {
    return NextResponse.json(
      { success: false, error: "Connect Instagram before creating campaigns" },
      { status: 400 },
    );
  }

  const armingCatalogue =
    Boolean(catnoTag) && parsed.data.pendingNextReel && parsed.data.isActive;
  if (armingCatalogue && !isAttachBinderEnabled()) {
    return catalogueBinderDisabledResponse();
  }

  if (
    parsed.data.triggerType === "COMMENT" &&
    parsed.data.isActive &&
    instagramAccount.archivedAt === null
  ) {
    try {
      await assertInstagramCommentCapability({
        accountId: instagramAccount.id,
        workspaceId,
      });
    } catch (error) {
      if (error instanceof InstagramCapabilityBlockedError) {
        return capabilityBlockedResponse(error);
      }
      throw error;
    }
  }
  if (
    campaignRequiresMessageCapability(
      parsed.data.triggerType,
      parsed.data.openingDmEnabled,
    ) &&
    parsed.data.isActive &&
    instagramAccount.archivedAt === null
  ) {
    try {
      await assertInstagramMessageCapability({
        accountId: instagramAccount.id,
        workspaceId,
      });
    } catch (error) {
      if (error instanceof InstagramCapabilityBlockedError) {
        return capabilityBlockedResponse(error);
      }
      throw error;
    }
  }

  const isInboundDm = parsed.data.triggerType === "INBOUND_DM";
  const isSpecificPost =
    !isInboundDm && !parsed.data.pendingNextReel && !parsed.data.matchAnyPost;

  if (isSpecificPost && parsed.data.isActive && parsed.data.postId) {
    const inaccessible = await postAccessibilityError(
      instagramAccount,
      parsed.data.postId,
      parsed.data.triggerType,
    );
    if (inaccessible) return inaccessible;
  }

  const {
    trackedDestinationUrl,
    secondaryDestinationUrl,
    secondaryButtonLabel,
    thirdDestinationUrl,
    thirdButtonLabel,
  } = parsed.data;

  // Tracked-link destinations carry DM UTM tags (automation playbook rule 4):
  // the lower-case catalogue reference when there is one, otherwise the name.
  const dmUtmCampaign = catnoTag ?? parsed.data.name;

  // The primary link's button title comes from `linkButtonLabel`; each extra
  // link stores its own button title in the tracked link's `label` field, and
  // its slot (0/1/2) in `position` so the button order survives an edit.
  const linkCreates: {
    workspaceId: string;
    slug: string;
    label: string;
    destinationUrl: string;
    position: number;
  }[] = [];
  if (trackedDestinationUrl) {
    linkCreates.push({
      workspaceId,
      slug: generateTrackedLinkSlug(),
      label: "Primary campaign link",
      destinationUrl: withDmUtm(trackedDestinationUrl, dmUtmCampaign),
      position: 0,
    });
  }
  if (secondaryDestinationUrl) {
    linkCreates.push({
      workspaceId,
      slug: generateTrackedLinkSlug(),
      label: linkSlotLabel(secondaryButtonLabel),
      destinationUrl: withDmUtm(secondaryDestinationUrl, dmUtmCampaign),
      position: 1,
    });
  }
  if (thirdDestinationUrl) {
    linkCreates.push({
      workspaceId,
      slug: generateTrackedLinkSlug(),
      label: linkSlotLabel(thirdButtonLabel),
      destinationUrl: withDmUtm(thirdDestinationUrl, dmUtmCampaign),
      position: 2,
    });
  }

  const pendingNextReel = isInboundDm ? false : parsed.data.pendingNextReel;
  const matchAnyPost = isInboundDm ? false : parsed.data.matchAnyPost;
  const matchAnyWord = isInboundDm ? false : parsed.data.matchAnyWord;
  const openingDmEnabled = isInboundDm ? false : parsed.data.openingDmEnabled;
  const publicReplyList = (
    parsed.data.publicReplyMessages.length > 0
      ? parsed.data.publicReplyMessages
      : parsed.data.publicReplyMessage
        ? [parsed.data.publicReplyMessage]
        : []
  )
    .map((m) => m.trim())
    .filter(Boolean);

  const createArgs: Prisma.AutomationCreateArgs = {
    data: {
      name: parsed.data.name,
      goal: parsed.data.goal,
      triggerType: parsed.data.triggerType,
      // A next-reel campaign has no post yet; the cron binds it once a reel is posted.
      postId: isSpecificPost ? parsed.data.postId : null,
      postUrl: isSpecificPost ? parsed.data.postUrl : null,
      pendingNextReel,
      matchAnyPost,
      // Inbound DM campaigns carry no comment scope, so no catalogue reference.
      catnoTag: isInboundDm ? null : catnoTag,
      keywords: matchAnyWord ? [] : parsed.data.keywords,
      matchAnyWord,
      dmMessage: parsed.data.dmMessage,
      openingDmEnabled,
      openingDmMessage: openingDmEnabled
        ? parsed.data.openingDmMessage || null
        : null,
      openingDmButtonLabel: openingDmEnabled
        ? parsed.data.openingDmButtonLabel || null
        : null,
      linkButtonLabel: parsed.data.linkButtonLabel || null,
      requireFollow: isInboundDm ? false : parsed.data.requireFollow,
      followPromptMessage:
        !isInboundDm && parsed.data.requireFollow
          ? parsed.data.followPromptMessage || null
          : null,
      followPromptButtonLabel:
        !isInboundDm && parsed.data.requireFollow
          ? parsed.data.followPromptButtonLabel || null
          : null,
      followUpEnabled: isInboundDm ? false : parsed.data.followUpEnabled,
      followUpMessage:
        !isInboundDm && parsed.data.followUpEnabled
          ? parsed.data.followUpMessage || null
          : null,
      publicReplyEnabled: isInboundDm ? false : parsed.data.publicReplyEnabled,
      publicReplyMessages:
        !isInboundDm && parsed.data.publicReplyEnabled ? publicReplyList : [],
      publicReplyMessage:
        !isInboundDm && parsed.data.publicReplyEnabled
          ? (publicReplyList[0] ?? parsed.data.publicReplyMessage ?? null)
          : null,
      isActive: parsed.data.isActive,
      lifecycle: parsed.data.isActive ? "ACTIVE" : "PLANNED",
      wholeWordMatch: parsed.data.wholeWordMatch,
      workspaceId,
      instagramAccountId: instagramAccount.id,
      reportShareSlug: generateReportShareSlug(),
      ...(linkCreates.length > 0
        ? { trackedLinks: { create: linkCreates } }
        : {}),
    },
    include: {
      trackedLinks: true,
    },
  };

  let automation;
  if (isInboundDm && parsed.data.isActive) {
    const result = await prisma.$transaction(async (tx) => {
      await lockInboundKeywordAccount(tx, instagramAccount.id);
      const conflicts = await findInboundKeywordConflicts(
        {
          instagramAccountId: instagramAccount.id,
          keywords: parsed.data.keywords,
        },
        tx,
      );
      if (conflicts.length > 0) return { automation: null, conflicts };
      return {
        automation: await tx.automation.create(createArgs),
        conflicts: [] as InboundKeywordConflicts,
      };
    });
    if (!result.automation) {
      return inboundKeywordConflictResponse(result.conflicts);
    }
    automation = result.automation;
  } else if (pendingNextReel) {
    const result = await prisma.$transaction(async (tx) => {
      await lockPendingAutomationAccount(tx, instagramAccount.id);
      if (catnoTag) {
        const catalogueConflict = await findPendingCatalogueConflict(
          { instagramAccountId: instagramAccount.id, catnoTag },
          tx,
        );
        if (catalogueConflict) {
          return {
            automation: null,
            catalogueConflict,
            calendarConflict: null,
            conflict: null,
          } as const;
        }
        const calendarConflict = await findUnboundCalendarConflict(
          { instagramAccountId: instagramAccount.id, catnoTag },
          tx,
        );
        if (calendarConflict) {
          return {
            automation: null,
            catalogueConflict: null,
            calendarConflict,
            conflict: null,
          } as const;
        }
      } else {
        const conflict = await findPendingNextConflict(
          { instagramAccountId: instagramAccount.id },
          tx,
        );
        if (conflict) {
          return {
            automation: null,
            catalogueConflict: null,
            calendarConflict: null,
            conflict,
          } as const;
        }
      }
      return {
        automation: await tx.automation.create(createArgs),
        catalogueConflict: null,
        calendarConflict: null,
        conflict: null,
      } as const;
    });
    if (result.catalogueConflict) {
      return catalogueConflictResponse(result.catalogueConflict, catnoTag!);
    }
    if (result.calendarConflict) {
      return calendarConflictResponse(result.calendarConflict);
    }
    if (result.conflict) {
      return pendingNextConflictResponse(result.conflict);
    }
    if (!result.automation) {
      throw new Error("Pending next transaction returned no automation");
    }
    automation = result.automation;
  } else {
    automation = await prisma.automation.create(createArgs);
  }

  return NextResponse.json(
    { success: true, data: automation },
    { status: 201 },
  );
}

async function updateCampaign(
  request: NextRequest,
  actor: CampaignActor,
): Promise<NextResponse> {
  const workspaceId = actor.workspaceId;

  const automationId = request.nextUrl.searchParams.get("id");
  if (!automationId) {
    return NextResponse.json(
      { success: false, error: "Missing campaign ID" },
      { status: 400 },
    );
  }

  const body = await request.json();
  const parsed = updateAutomationSchema.safeParse(body);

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

  const existing = await prisma.automation.findFirst({
    where: { id: automationId, workspaceId },
    include: {
      instagramAccount: {
        select: {
          id: true,
          username: true,
          workspaceId: true,
          accessToken: true,
          scopes: true,
          archivedAt: true,
        },
      },
      trackedLinks: { orderBy: { createdAt: "asc" } },
    },
  });

  if (!existing) {
    return NextResponse.json(
      { success: false, error: "Campaign not found" },
      { status: 404 },
    );
  }

  if (actor.kind === "api-key") {
    // Manual drafts only: never activated (PLANNED) and not owned by a sync.
    // Paused, needs-attention and archived campaigns already ran; CALENDAR
    // rows can be auto-activated by the calendar cron, so a key editing them
    // would ship copy no human reviewed. Those stay with the dashboard.
    if (
      existing.isActive ||
      existing.lifecycle !== "PLANNED" ||
      existing.source !== "MANUAL"
    ) {
      return apiKeyForbidden(
        "An API key can only edit manual draft campaigns (PLANNED); edit this one in the dashboard",
      );
    }
    if (parsed.data.isActive === true) {
      return apiKeyForbidden(
        "Activating a campaign is a human action in the dashboard",
      );
    }
    if (parsed.data.publicReplyEnabled === true) {
      return apiKeyForbidden(
        "House style: an API key never enables a public reply under comments",
      );
    }
  }

  // Keep a legacy stored value intact when the new strict input would reject
  // it (for example punctuation on an already-bound campaign). Ordinary edits
  // omit catnoTag, so this raw value is preserved without being revalidated.
  const existingCatnoTagRaw = existing.catnoTag?.trim() || null;
  const existingCatnoTag =
    normalizeCatnoTag(existing.catnoTag) ?? existingCatnoTagRaw;
  const requestedCatnoTag =
    parsed.data.catnoTag !== undefined ? parsed.data.catnoTag ?? null : undefined;
  const existingAttachedCatalogue = Boolean(
    existingCatnoTagRaw && !existing.pendingNextReel && existing.postId,
  );

  // Calendar campaigns keep their source binding. Pause and copy edits remain
  // available, but the manual builder may never re-arm, retarget or overwrite
  // the Calendar-owned publication/link. The comment matcher is not a binding:
  // every comment campaign matches any comment, so a matcher edit is allowed.
  if (existing.source === "CALENDAR") {
    const existingPrimaryUrl =
      existing.trackedLinks?.[0]?.destinationUrl ?? null;
    const requestedPrimaryUrl =
      parsed.data.trackedDestinationUrl === undefined ||
      parsed.data.trackedDestinationUrl === null
        ? existingPrimaryUrl
        : parsed.data.trackedDestinationUrl || null;
    const bindingChanged =
      (parsed.data.triggerType !== undefined &&
        parsed.data.triggerType !== existing.triggerType) ||
      (parsed.data.postId !== undefined &&
        parsed.data.postId !== existing.postId) ||
      (parsed.data.postUrl !== undefined &&
        parsed.data.postUrl !== existing.postUrl) ||
      (parsed.data.pendingNextReel !== undefined &&
        parsed.data.pendingNextReel !== existing.pendingNextReel) ||
      (parsed.data.matchAnyPost !== undefined &&
        parsed.data.matchAnyPost !== existing.matchAnyPost) ||
      (requestedCatnoTag !== undefined &&
        !catnoTagsEqual(requestedCatnoTag, existingCatnoTagRaw)) ||
      requestedPrimaryUrl !== existingPrimaryUrl;
    if (bindingChanged) {
      return NextResponse.json(
        {
          success: false,
          code: "CALENDAR_BINDING_IMMUTABLE",
          error:
            "Calendar owns this campaign's publication and destination. Pause it or edit its copy in OpenReply; retargeting happens through the planning source.",
        },
        { status: 409 },
      );
    }
  }

  if (
    existing.source === "CALENDAR" &&
    parsed.data.isActive === true &&
    (!existing.postId || existing.lifecycle !== "READY")
  ) {
    return NextResponse.json(
      {
        success: false,
        error: "Calendar campaign is waiting for exact Meta publication proof",
      },
      { status: 409 },
    );
  }

  // The manual-conflict checks only run while a manual campaign still waits for
  // its publication. Once it has bound, activating a Calendar campaign for the
  // same reference on that same post would send a second DM per comment.
  if (
    existing.source === "CALENDAR" &&
    parsed.data.isActive === true &&
    existingCatnoTag &&
    existing.postId
  ) {
    const postConflict = await findActivePostCatalogueConflict(
      {
        instagramAccountId: existing.instagramAccountId,
        catnoTag: existingCatnoTag,
        postId: existing.postId,
        excludeAutomationId: existing.id,
      },
      prisma,
    );
    if (postConflict) {
      return calendarPostConflictResponse(postConflict);
    }
  }

  if (
    parsed.data.pendingNextReel === true &&
    existingAttachedCatalogue
  ) {
    return NextResponse.json(
      {
        success: false,
        code: "CATALOGUE_REARM_BLOCKED",
        error:
          "This catalogue campaign is already bound to a publication. Create a new campaign for another publication instead of re-arming it.",
      },
      { status: 409 },
    );
  }
  if (
    existingAttachedCatalogue &&
    requestedCatnoTag !== undefined &&
    !catnoTagsEqual(requestedCatnoTag, existingCatnoTagRaw)
  ) {
    return NextResponse.json(
      {
        success: false,
        code: "CATALOGUE_TAG_IMMUTABLE",
        error:
          "The catalogue hashtag of a bound campaign is read-only. Create a new campaign for a different reference.",
      },
      { status: 409 },
    );
  }

  if (
    (parsed.data.triggerType ?? existing.triggerType) === "COMMENT" &&
    (parsed.data.isActive ?? existing.isActive) &&
    existing.instagramAccount.archivedAt === null
  ) {
    try {
      await assertInstagramCommentCapability({
        accountId: existing.instagramAccount.id,
        workspaceId,
      });
    } catch (error) {
      if (error instanceof InstagramCapabilityBlockedError) {
        return capabilityBlockedResponse(error);
      }
      throw error;
    }
  }
  if (
    campaignRequiresMessageCapability(
      parsed.data.triggerType ?? existing.triggerType,
      parsed.data.openingDmEnabled ?? existing.openingDmEnabled,
    ) &&
    (parsed.data.isActive ?? existing.isActive) &&
    existing.instagramAccount.archivedAt === null
  ) {
    try {
      await assertInstagramMessageCapability({
        accountId: existing.instagramAccount.id,
        workspaceId,
      });
    } catch (error) {
      if (error instanceof InstagramCapabilityBlockedError) {
        return capabilityBlockedResponse(error);
      }
      throw error;
    }
  }

  const effectiveTriggerType = parsed.data.triggerType ?? existing.triggerType;
  const effectivePendingNextReel =
    parsed.data.pendingNextReel ?? existing.pendingNextReel;
  const effectiveMatchAnyPost =
    parsed.data.matchAnyPost ?? existing.matchAnyPost;
  let effectiveCatnoTag: string | null;
  if (effectiveTriggerType !== "COMMENT") {
    effectiveCatnoTag = null;
  } else if (effectivePendingNextReel) {
    effectiveCatnoTag =
      requestedCatnoTag !== undefined ? requestedCatnoTag : existingCatnoTag;
  } else if (existing.pendingNextReel) {
    // Switching away from "next post or reel" clears the waiting reference.
    effectiveCatnoTag = null;
  } else {
    effectiveCatnoTag =
      requestedCatnoTag !== undefined ? requestedCatnoTag : existingCatnoTag;
  }

  const effectiveConfiguration: AutomationConfiguration = {
    triggerType: effectiveTriggerType,
    postId:
      parsed.data.postId !== undefined ? parsed.data.postId : existing.postId,
    pendingNextReel: effectivePendingNextReel,
    matchAnyPost: effectiveMatchAnyPost,
    catnoTag: effectiveCatnoTag,
    keywords: parsed.data.keywords ?? existing.keywords,
    matchAnyWord: parsed.data.matchAnyWord ?? existing.matchAnyWord,
    openingDmEnabled: parsed.data.openingDmEnabled ?? existing.openingDmEnabled,
    openingDmMessage:
      parsed.data.openingDmMessage !== undefined
        ? parsed.data.openingDmMessage
        : existing.openingDmMessage,
    openingDmButtonLabel:
      parsed.data.openingDmButtonLabel !== undefined
        ? parsed.data.openingDmButtonLabel
        : existing.openingDmButtonLabel,
  };
  if (effectiveConfiguration.triggerType === "INBOUND_DM") {
    Object.assign(effectiveConfiguration, {
      postId: null,
      pendingNextReel: false,
      matchAnyPost: false,
      matchAnyWord: false,
      openingDmEnabled: false,
      openingDmMessage: null,
      openingDmButtonLabel: null,
    });
  }
  const configurationIssues = validateAutomationConfiguration(
    effectiveConfiguration,
  );
  if (configurationIssues.length > 0) {
    return configurationError(configurationIssues);
  }

  const effectiveIsActive = parsed.data.isActive ?? existing.isActive;
  const effectivePrimaryUrl =
    parsed.data.trackedDestinationUrl !== undefined &&
    parsed.data.trackedDestinationUrl !== null
      ? parsed.data.trackedDestinationUrl || null
      : existing.trackedLinks?.[0]?.destinationUrl ?? null;
  if (effectiveCatnoTag && !effectivePrimaryUrl) {
    return configurationError([
      {
        path: "trackedDestinationUrl",
        message:
          "Add the destination link for a future-publication campaign (required even for a draft)",
      },
    ]);
  }
  const activating = parsed.data.isActive === true && !existing.isActive;
  const newlyWaitingCatalogue = Boolean(
    effectiveCatnoTag &&
      effectivePendingNextReel &&
      (activating ||
        !existing.pendingNextReel ||
        existingCatnoTag !== effectiveCatnoTag),
  );
  if (
    newlyWaitingCatalogue &&
    effectiveIsActive &&
    !isAttachBinderEnabled()
  ) {
    return catalogueBinderDisabledResponse();
  }
  const isSpecificCommentPost =
    effectiveConfiguration.triggerType === "COMMENT" &&
    !effectiveConfiguration.matchAnyPost &&
    !effectiveConfiguration.pendingNextReel &&
    Boolean(effectiveConfiguration.postId);
  const triggerTargetChanged =
    (parsed.data.triggerType !== undefined &&
      parsed.data.triggerType !== existing.triggerType) ||
    (parsed.data.postId !== undefined &&
      parsed.data.postId !== existing.postId) ||
    (parsed.data.matchAnyPost !== undefined &&
      parsed.data.matchAnyPost !== existing.matchAnyPost) ||
    (parsed.data.pendingNextReel !== undefined &&
      parsed.data.pendingNextReel !== existing.pendingNextReel);
  if (
    isSpecificCommentPost &&
    effectiveIsActive &&
    (activating || triggerTargetChanged) &&
    effectiveConfiguration.postId
  ) {
    const inaccessible = await postAccessibilityError(
      existing.instagramAccount,
      effectiveConfiguration.postId,
      effectiveConfiguration.triggerType,
    );
    if (inaccessible) return inaccessible;
  }

  const {
    trackedDestinationUrl,
    secondaryDestinationUrl,
    secondaryButtonLabel,
    thirdDestinationUrl,
    thirdButtonLabel,
    ...automationData
  } = parsed.data;
  const lifecycleData =
    existing.source === "CALENDAR" && parsed.data.isActive !== undefined
      ? { lifecycle: parsed.data.isActive ? "ACTIVE" : "READY" }
      : parsed.data.isActive !== undefined
        ? {
            lifecycle: parsed.data.isActive
              ? "ACTIVE"
              : existing.lifecycle === "NEEDS_ATTENTION"
                ? "NEEDS_ATTENTION"
                : !existing.isActive && existing.lifecycle
                  ? existing.lifecycle
                  : "PAUSED",
          }
      : {};

  if (effectiveConfiguration.triggerType === "INBOUND_DM") {
    Object.assign(automationData, inboundDmOnlyFields());
  }

  // Keep dependent fields consistent: any-word clears keywords; a disabled
  // opening DM clears its message and button.
  if (automationData.matchAnyWord === true) automationData.keywords = [];
  if (automationData.openingDmEnabled === false) {
    automationData.openingDmMessage = null;
    automationData.openingDmButtonLabel = null;
  }
  if (automationData.requireFollow === false) {
    automationData.followPromptMessage = null;
    automationData.followPromptButtonLabel = null;
  }
  if (automationData.followUpEnabled === false) {
    automationData.followUpMessage = null;
  }
  // Any-post / next-reel campaigns carry no specific post.
  if (
    automationData.matchAnyPost === true ||
    automationData.pendingNextReel === true
  ) {
    automationData.postId = null;
    automationData.postUrl = null;
  }
  // Keep the public-reply variations list and the legacy single field in sync.
  if (automationData.publicReplyMessages !== undefined) {
    const list = automationData.publicReplyMessages
      .map((m) => m.trim())
      .filter(Boolean);
    automationData.publicReplyMessages = list;
    automationData.publicReplyMessage = list[0] ?? null;
  }
  if (automationData.publicReplyEnabled === false) {
    automationData.publicReplyMessages = [];
    automationData.publicReplyMessage = null;
  }
  // The effective reference is authoritative: normal edits preserve it,
  // switching away from a waiting target clears it, and inbound campaigns have
  // no catalogue scope.
  automationData.catnoTag = effectiveCatnoTag;

  // Tracked-link destinations carry DM UTM tags: the lower-case catalogue
  // reference when there is one, otherwise the campaign name. Calendar-owned
  // campaigns are exempt: the calendar intent sync compares the stored
  // destinationUrl against the intent to detect material changes, so a UTM'd
  // rewrite would deactivate an active campaign on the next sync (and
  // flip-flop as the sync writes the raw URL back). Their destination is
  // stored exactly as submitted.
  const dmUtmCampaign = effectiveCatnoTag ?? parsed.data.name ?? existing.name;
  const applyDmUtm = existing.source !== "CALENDAR";

  // Update, create, or clear a tracked link slot when a destination or extra
  // button label was supplied. `undefined` leaves a field alone, "" removes a
  // link", a URL sets or moves it. Slots are resolved by identity (see
  // resolveLinkSlots): removing the secondary link of a campaign that already
  // has a third one leaves the third in slot 2 instead of shifting it up.
  const slots: Array<{
    position: LinkPosition;
    destinationUrl: string | undefined | null;
    label: string | null | undefined;
    primary: boolean;
  }> = [
    {
      position: 0,
      destinationUrl: trackedDestinationUrl,
      label: "Primary campaign link",
      primary: true,
    },
    {
      position: 1,
      destinationUrl: secondaryDestinationUrl,
      label: secondaryButtonLabel,
      primary: false,
    },
    {
      position: 2,
      destinationUrl: thirdDestinationUrl,
      label: thirdButtonLabel,
      primary: false,
    },
  ];

  const requestedSlots = slots.filter(
    (slot) => typeof slot.destinationUrl === "string" ||
      (!slot.primary && slot.label !== undefined),
  );

  /**
   * Apply the requested slot writes and pin the slot of every retained link.
   *
   * Runs inside the caller's transaction, ALWAYS — not only when a link was
   * submitted. A legacy row has no `position`, so its slot is inferred from
   * creation order; that inference must be frozen on every save or it drifts:
   * clear a legacy primary while its secondary is unchanged, and on the next
   * read the secondary would claim slot 0 and the worker would put the
   * campaign's primary title on it.
   */
  const applyLinkSlots = async (client: Prisma.TransactionClient) => {
    const resolved = resolveLinkSlots(
      await client.trackedLink.findMany({ where: { automationId } }),
    );

    for (const slot of requestedSlots) {
      const current = resolved.get(slot.position);

      if (slot.destinationUrl === "") {
        if (current) {
          // A concurrent edit may have removed it already; that is the state
          // the caller wanted, so a missing row is not a failure.
          await client.trackedLink
            .delete({ where: { id: current.id } })
            .catch((error: unknown) => {
              if (!isMissingRecord(error)) throw error;
            });
          resolved.delete(slot.position);
        }
        continue;
      }

      let destinationUrl = current?.destinationUrl;
      if (typeof slot.destinationUrl === "string") {
        destinationUrl = applyDmUtm
          ? withDmUtm(slot.destinationUrl, dmUtmCampaign)
          : slot.destinationUrl;
      }
      if (!destinationUrl) continue;

      if (current) {
        // A link whose destination and title did not change is left exactly
        // as it is: rewriting it is noise, and `position` is what keeps an
        // already-sent /r/<slug> pointing at this row.
        const nextLabel = slot.primary || slot.label === undefined
          ? current.label
          : linkSlotLabel(slot.label);
        const unchanged =
          current.destinationUrl === destinationUrl &&
          current.label === nextLabel;
        if (unchanged) continue;

        await client.trackedLink.update({
          where: { id: current.id },
          data: slot.primary
            ? { destinationUrl, position: slot.position }
            : {
                destinationUrl,
                label: nextLabel,
                position: slot.position,
              },
        });
        continue;
      }

      // A unique index on (automationId, position) refuses a second link on
      // one slot, which is exactly the race two concurrent edits run: each
      // reads an empty slot and each tries to fill it.
      const created = await client.trackedLink.create({
        data: {
          workspaceId,
          automationId,
          slug: generateTrackedLinkSlug(),
          label: slot.primary
            ? "Primary campaign link"
            : linkSlotLabel(slot.label),
          destinationUrl,
          position: slot.position,
        },
      });
      resolved.set(slot.position, created);
    }

    // Pin every retained link to the slot it was just resolved into. Only rows
    // that still carry no explicit position are written; a link already on its
    // slot is left untouched, so an ordinary save stays a no-op.
    for (const [position, link] of resolved) {
      if (link.position !== position) {
        await client.trackedLink.update({
          where: { id: link.id },
          data: { position },
        });
      }
    }
  };

  // The campaign row and its links move as ONE transaction: a PATCH that loses
  // the slot race must leave nothing behind, or a refused edit's copy would go
  // live next to the other editor's buttons.
  let updated;
  // The draft check above is a read; repeat it in the write itself so a
  // campaign a human activates meanwhile is never rewritten by a key (the
  // update then matches no row and the whole transaction rolls back).
  const apiKeyDraftGuard =
    actor.kind === "api-key"
      ? { isActive: false, lifecycle: "PLANNED", source: "MANUAL" }
      : {};

  try {
    if (
      effectiveConfiguration.triggerType === "INBOUND_DM" &&
      effectiveIsActive
    ) {
      const result = await prisma.$transaction(async (tx) => {
        await lockInboundKeywordAccount(tx, existing.instagramAccountId);
        const conflicts = await findInboundKeywordConflicts(
          {
            instagramAccountId: existing.instagramAccountId,
            keywords: effectiveConfiguration.keywords,
            excludeAutomationId: existing.id,
          },
          tx,
        );
        if (conflicts.length > 0) return { updated: null, conflicts };
        await applyLinkSlots(tx);
        return {
          updated: await tx.automation.update({
            where: { id: automationId, ...apiKeyDraftGuard },
            data: { ...automationData, ...lifecycleData },
          }),
          conflicts: [] as InboundKeywordConflicts,
        };
      });
      if (!result.updated) {
        return inboundKeywordConflictResponse(result.conflicts);
      }
      updated = result.updated;
    } else if (effectiveConfiguration.pendingNextReel) {
      const result = await prisma.$transaction(async (tx) => {
        await lockPendingAutomationAccount(tx, existing.instagramAccountId);

        if (effectiveCatnoTag) {
          const catalogueConflict = await findPendingCatalogueConflict(
            {
              instagramAccountId: existing.instagramAccountId,
              catnoTag: effectiveCatnoTag,
              excludeAutomationId: existing.id,
            },
            tx,
          );
          if (catalogueConflict) {
            return {
              updated: null,
              catalogueConflict,
              calendarConflict: null,
              conflict: null,
            } as const;
          }
          const calendarConflict = await findUnboundCalendarConflict(
            {
              instagramAccountId: existing.instagramAccountId,
              catnoTag: effectiveCatnoTag,
              excludeAutomationId: existing.id,
            },
            tx,
          );
          if (calendarConflict) {
            return {
              updated: null,
              catalogueConflict: null,
              calendarConflict,
              conflict: null,
            } as const;
          }
        } else {
          const conflict = await findPendingNextConflict(
            {
              instagramAccountId: existing.instagramAccountId,
              excludeAutomationId: existing.id,
            },
            tx,
          );
          if (conflict) {
            return {
              updated: null,
              catalogueConflict: null,
              calendarConflict: null,
              conflict,
            } as const;
          }
        }
        await applyLinkSlots(tx);
        return {
          updated: await tx.automation.update({
            where: { id: automationId, ...apiKeyDraftGuard },
            data: { ...automationData, ...lifecycleData },
          }),
          catalogueConflict: null,
          calendarConflict: null,
          conflict: null,
        } as const;
      });
      if (result.catalogueConflict) {
        return catalogueConflictResponse(
          result.catalogueConflict,
          effectiveCatnoTag!,
        );
      }
      if (result.calendarConflict) {
        return calendarConflictResponse(result.calendarConflict);
      }
      if (result.conflict) {
        return pendingNextConflictResponse(result.conflict);
      }
      if (!result.updated) {
        throw new Error("Pending next transaction returned no automation");
      }
      updated = result.updated;
    } else {
      updated = await prisma.$transaction(async (tx) => {
        await applyLinkSlots(tx);
        return tx.automation.update({
          where: { id: automationId, ...apiKeyDraftGuard },
          data: { ...automationData, ...lifecycleData },
        });
      });
    }
  } catch (error) {
    if (actor.kind === "api-key" && isMissingRecord(error)) {
      return NextResponse.json(
        {
          success: false,
          code: "API_KEY_DRAFT_CHANGED",
          error:
            "This campaign stopped being a draft while it was being edited; nothing was changed.",
        },
        { status: 409 },
      );
    }
    if (!isUniqueViolation(error) && !isMissingRecord(error)) throw error;
    return NextResponse.json(
      {
        success: false,
        code: "LINK_SLOT_CONFLICT",
        error:
          "This campaign's buttons were changed by another edit at the same time. Reload the campaign and try again.",
      },
      { status: 409 },
    );
  }

  return NextResponse.json({ success: true, data: updated });
}

/** A unique-constraint refusal, as Prisma reports it. */
function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

/**
 * A row that vanished between the read and the write (P2025).
 *
 * Two edits can both read the same link and both decide to remove it; the
 * loser deletes nothing. That is the outcome the caller asked for, not an
 * error, and it must not surface as a 500.
 */
function isMissingRecord(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2025"
  );
}

async function deleteCampaign(
  request: NextRequest,
  actor: CampaignActor,
): Promise<NextResponse> {
  const workspaceId = actor.workspaceId;

  if (actor.kind === "api-key") {
    return apiKeyForbidden(
      "Deleting a campaign is a human action in the dashboard",
    );
  }

  const automationId = request.nextUrl.searchParams.get("id");
  if (!automationId) {
    return NextResponse.json(
      { success: false, error: "Missing campaign ID" },
      { status: 400 },
    );
  }

  const existing = await prisma.automation.findFirst({
    where: { id: automationId, workspaceId },
  });

  if (!existing) {
    return NextResponse.json(
      { success: false, error: "Campaign not found" },
      { status: 404 },
    );
  }

  await prisma.automation.delete({ where: { id: automationId } });

  return NextResponse.json({ success: true, data: { deleted: true } });
}
