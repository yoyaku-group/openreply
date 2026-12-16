import { createHash, randomBytes } from "node:crypto";
import type { WorkspaceRole } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { canManageCampaigns } from "@/lib/workspace-access";

/**
 * Campaign API keys (docs/api-keys-campaigns.md).
 *
 * A key belongs to one person in one workspace. It lets a script or an agent
 * read campaigns, create INACTIVE campaigns and edit inactive ones. It can
 * never activate a campaign, edit an active one or delete anything:
 * activation stays a human click in the dashboard. Every request made with a
 * key, allowed or denied, writes one CampaignApiKeyAudit row.
 *
 * Kill switch: CAMPAIGN_API_KEYS_ENABLED must be exactly "1". Anything else
 * rejects every key request with 503 and refuses to mint.
 */

export const CAMPAIGN_API_KEY_PREFIX = "orc_";
export const MAX_ACTIVE_KEYS_PER_USER = 3;
export const DEFAULT_KEY_TTL_DAYS = 180;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_MAX_REQUESTS = 60;

/**
 * PENDING is written when the key is authenticated, before the handler runs,
 * so in-flight requests count toward the rate limit and a request that
 * crashes still leaves a row. The handler wrapper then settles it.
 */
export type AuditOutcome = "PENDING" | "ALLOWED" | "DENIED";

export type CampaignApiKeyContext = {
  kind: "api-key";
  keyId: string;
  userId: string;
  workspaceId: string;
  role: WorkspaceRole;
  auditId: string;
};

export type CampaignApiKeyResolution =
  | { ok: true; context: CampaignApiKeyContext }
  | {
      ok: false;
      status: 401 | 403 | 429 | 503;
      error: string;
    };

export function campaignApiKeysEnabled(): boolean {
  return process.env.CAMPAIGN_API_KEYS_ENABLED === "1";
}

export function hashCampaignApiKey(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateCampaignApiKey(): {
  token: string;
  prefix: string;
  keyHash: string;
} {
  const token = `${CAMPAIGN_API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  return {
    token,
    prefix: token.slice(0, CAMPAIGN_API_KEY_PREFIX.length + 6),
    keyHash: hashCampaignApiKey(token),
  };
}

/**
 * A request that carries a Bearer Authorization header is an API-key
 * request. It is never served through the browser session, even when a
 * cookie is present, so a bad key can not silently fall back to someone's
 * session. Other schemes (Basic from a proxy gate) keep the session path.
 */
export function isCampaignApiKeyRequest(request: Request): boolean {
  return /^Bearer\s/i.test(request.headers.get("authorization")?.trim() ?? "");
}

function readBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization")?.trim() ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return null;
  const token = match[1];
  return token.startsWith(CAMPAIGN_API_KEY_PREFIX) ? token : null;
}

export async function recordCampaignApiKeyAudit(entry: {
  keyId: string;
  workspaceId: string;
  method: string;
  path: string;
  outcome: AuditOutcome;
  reason?: string | null;
  automationId?: string | null;
}): Promise<string> {
  const row = await prisma.campaignApiKeyAudit.create({
    data: {
      keyId: entry.keyId,
      workspaceId: entry.workspaceId,
      method: entry.method,
      path: entry.path,
      outcome: entry.outcome,
      reason: entry.reason ? entry.reason.slice(0, 300) : null,
      automationId: entry.automationId ?? null,
    },
    select: { id: true },
  });
  return row.id;
}

/**
 * Settle the PENDING row of an authenticated key request. Best effort on
 * purpose: the mutation has already happened, and a 500 here would make an
 * agent retry and create a duplicate draft. A failure is logged loudly and
 * the row stays PENDING, which an operator can see.
 */
export async function settleCampaignApiKeyAudit(
  auditId: string,
  result: {
    outcome: "ALLOWED" | "DENIED";
    reason?: string | null;
    automationId?: string | null;
  },
): Promise<void> {
  try {
    await prisma.campaignApiKeyAudit.update({
      where: { id: auditId },
      data: {
        outcome: result.outcome,
        reason: result.reason ? result.reason.slice(0, 300) : null,
        automationId: result.automationId ?? null,
      },
    });
  } catch (error) {
    console.error(
      `[campaign-api-key] AUDIT SETTLE FAILED auditId=${auditId} outcome=${result.outcome}`,
      error,
    );
  }
}

/**
 * Resolve the key of an API-key request. A key that exists but is refused
 * (revoked, expired, role dropped, rate limited) leaves a DENIED audit row.
 */
export async function resolveCampaignApiKey(
  request: Request,
  now: Date = new Date(),
): Promise<CampaignApiKeyResolution> {
  if (!campaignApiKeysEnabled()) {
    return { ok: false, status: 503, error: "Campaign API keys are disabled" };
  }

  const token = readBearerToken(request);
  if (!token) {
    return { ok: false, status: 401, error: "Invalid API key" };
  }

  const key = await prisma.campaignApiKey.findUnique({
    where: { keyHash: hashCampaignApiKey(token) },
  });
  if (!key) {
    return { ok: false, status: 401, error: "Invalid API key" };
  }

  const method = request.method;
  const path = new URL(request.url).pathname;
  const windowStart = new Date(now.getTime() - RATE_LIMIT_WINDOW_MS);
  const deny = async (
    status: 401 | 403 | 429,
    error: string,
    reason: string,
  ): Promise<CampaignApiKeyResolution> => {
    // A revoked or demoted key stuck in a retry loop must not grow the audit
    // table without bound: past the per-minute limit, refusals are answered
    // but no longer recorded (the earlier rows already show the loop).
    const recent = await prisma.campaignApiKeyAudit.count({
      where: { keyId: key.id, createdAt: { gt: windowStart } },
    });
    if (recent < RATE_LIMIT_MAX_REQUESTS) {
      await recordCampaignApiKeyAudit({
        keyId: key.id,
        workspaceId: key.workspaceId,
        method,
        path,
        outcome: "DENIED",
        reason,
      });
    }
    return { ok: false, status, error };
  };

  if (key.revokedAt) {
    return deny(401, "Invalid API key", "revoked");
  }
  if (key.expiresAt && key.expiresAt.getTime() <= now.getTime()) {
    return deny(401, "Invalid API key", "expired");
  }

  const member = await prisma.workspaceMember.findUnique({
    where: {
      workspaceId_userId: { workspaceId: key.workspaceId, userId: key.userId },
    },
    select: { role: true },
  });
  if (!member || !canManageCampaigns(member.role)) {
    return deny(
      403,
      "The key owner can no longer manage campaigns in this workspace",
      member ? `role:${member.role}` : "not-a-member",
    );
  }

  // Already over the limit: answer without writing, so a retry storm on 429
  // can not grow the audit table (the rows of the last minute show it).
  const before = await prisma.campaignApiKeyAudit.count({
    where: { keyId: key.id, createdAt: { gt: windowStart } },
  });
  if (before >= RATE_LIMIT_MAX_REQUESTS) {
    return { ok: false, status: 429, error: "Too many requests for this API key" };
  }

  // Then write this request's row and count again: concurrent requests all
  // see each other, so the limit can over-deny by a few but never
  // under-count, and writes stay bounded by the limit plus concurrency.
  const auditId = await recordCampaignApiKeyAudit({
    keyId: key.id,
    workspaceId: key.workspaceId,
    method,
    path,
    outcome: "PENDING",
  });
  const recent = await prisma.campaignApiKeyAudit.count({
    where: { keyId: key.id, createdAt: { gt: windowStart } },
  });
  if (recent > RATE_LIMIT_MAX_REQUESTS) {
    await settleCampaignApiKeyAudit(auditId, {
      outcome: "DENIED",
      reason: "rate-limited",
    });
    return { ok: false, status: 429, error: "Too many requests for this API key" };
  }

  await prisma.campaignApiKey.update({
    where: { id: key.id },
    data: { lastUsedAt: now },
  });

  return {
    ok: true,
    context: {
      kind: "api-key",
      keyId: key.id,
      userId: key.userId,
      workspaceId: key.workspaceId,
      role: member.role,
      auditId,
    },
  };
}

export class CampaignApiKeyMintError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 409 | 503,
  ) {
    super(message);
    this.name = "CampaignApiKeyMintError";
  }
}

/**
 * Mint a key for a workspace member who can manage campaigns. Returns the
 * clear token exactly once; only its hash is stored.
 */
export async function mintCampaignApiKey(input: {
  workspaceId: string;
  userId: string;
  name: string;
  ttlDays?: number;
  now?: Date;
}): Promise<{
  token: string;
  key: {
    id: string;
    name: string;
    prefix: string;
    createdAt: Date;
    expiresAt: Date | null;
  };
}> {
  if (!campaignApiKeysEnabled()) {
    throw new CampaignApiKeyMintError("Campaign API keys are disabled", 503);
  }
  const name = input.name.trim();
  if (!name || name.length > 80) {
    throw new CampaignApiKeyMintError("Key name must be 1-80 characters", 400);
  }
  const ttlDays = input.ttlDays ?? DEFAULT_KEY_TTL_DAYS;
  if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > 366) {
    throw new CampaignApiKeyMintError("ttlDays must be between 1 and 366", 400);
  }

  const member = await prisma.workspaceMember.findUnique({
    where: {
      workspaceId_userId: {
        workspaceId: input.workspaceId,
        userId: input.userId,
      },
    },
    select: { role: true },
  });
  if (!member || !canManageCampaigns(member.role)) {
    throw new CampaignApiKeyMintError(
      "Only editors, admins, and owners can hold a campaign API key",
      403,
    );
  }

  const now = input.now ?? new Date();
  const generated = generateCampaignApiKey();
  // Count and create under one per-person advisory lock, so two concurrent
  // mints (double click, script run twice) can not both pass the cap.
  const key = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`campaign-api-key:${input.workspaceId}:${input.userId}`}))`;
    const active = await tx.campaignApiKey.count({
      where: {
        workspaceId: input.workspaceId,
        userId: input.userId,
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
    });
    if (active >= MAX_ACTIVE_KEYS_PER_USER) {
      throw new CampaignApiKeyMintError(
        `At most ${MAX_ACTIVE_KEYS_PER_USER} active keys per person; revoke one first`,
        409,
      );
    }
    return tx.campaignApiKey.create({
      data: {
        workspaceId: input.workspaceId,
        userId: input.userId,
        name,
        prefix: generated.prefix,
        keyHash: generated.keyHash,
        expiresAt: new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000),
      },
      select: {
        id: true,
        name: true,
        prefix: true,
        createdAt: true,
        expiresAt: true,
      },
    });
  });

  return { token: generated.token, key };
}
