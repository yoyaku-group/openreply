import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { canManageCampaigns, getCurrentWorkspaceContext } from "@/lib/workspace-access";
import { outcomes } from "@/lib/payday/queue";
import { instagramUserId, QueueError, readSnapshot } from "@/lib/payday/snapshot";
import { getReview, listQueue, recordReview } from "@/lib/payday/service";

export const runtime = "nodejs";
const accountId = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const depth = z.coerce.number().int().min(1).max(5);
const decisionInput = z
  .object({
    instagramAccountId: accountId,
    recipientId: instagramUserId,
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    pages: depth,
    outcome: z.enum(outcomes),
    evidenceId: z.string().min(1).max(1024).optional(),
  })
  .strict();
const reply = (data: unknown, status = 200) =>
  NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });

async function access(id: string, write = false) {
  const context = await getCurrentWorkspaceContext();
  if (!context) throw new QueueError(401, "Sign in to OpenReply.");
  const canEdit = canManageCampaigns(context.role);
  if (write && !canEdit) throw new QueueError(403, "An editor must record the decision.");
  const account = await prisma.instagramAccount.findFirst({
    where: {
      id,
      workspaceId: context.workspaceId,
      archivedAt: null,
      username: "yoyakurecordstore",
    },
    select: { id: true, workspaceId: true, instagramId: true, accessToken: true },
  });
  if (!account) throw new QueueError(404, "PAYDAY account is not available in this workspace.");
  return {
    account,
    snapshot: await readSnapshot(account.instagramId),
    canEdit,
    actorId: context.userId,
  };
}
function failure(error: unknown) {
  if (error instanceof QueueError)
    return reply({ success: false, error: error.message }, error.status);
  if (error instanceof z.ZodError || error instanceof SyntaxError)
    return reply({ success: false, error: "Invalid request." }, 400);
  return reply({ success: false, error: "PAYDAY review could not be loaded." }, 500);
}

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const { account, snapshot, canEdit } = await access(
      accountId.parse(params.get("instagramAccountId")),
    );
    if (params.has("recipientId")) {
      const uid = instagramUserId.parse(params.get("recipientId"));
      const result = await getReview(account, snapshot, uid, depth.parse(params.get("pages") ?? 1));
      return reply({ success: true, data: result.detail, canEdit });
    }
    const contacts = await listQueue(account, snapshot);
    return reply({
      success: true,
      data: { contacts, capturedAt: snapshot.capturedAt, acceptedTotal: snapshot.accepted.size },
      canEdit,
    });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  try {
    if (!request.headers.get("content-type")?.startsWith("application/json"))
      throw new QueueError(415, "JSON is required.");
    const origin = request.headers.get("origin");
    if (
      origin &&
      new URL(origin).origin !== new URL(process.env.NEXTAUTH_URL || request.url).origin
    )
      throw new QueueError(403, "Cross-origin review is unavailable.");
    const input = decisionInput.parse(await request.json());
    const { account, snapshot, actorId } = await access(input.instagramAccountId, true);
    return reply({ success: true, data: await recordReview(account, snapshot, actorId, input) });
  } catch (error) {
    return failure(error);
  }
}
