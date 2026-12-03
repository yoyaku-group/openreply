import { readFile } from "node:fs/promises";
import { z } from "zod";

export const instagramUserId = z.string().regex(/^\d{1,32}$/);
const ids = z.array(instagramUserId).max(100_000);
const snapshot = z.object({
  version: z.literal(1),
  instagramAccountId: instagramUserId,
  capturedAt: z.iso.datetime({ offset: true }),
  cohort: ids,
  accepted: ids,
  priority: ids,
  internalTest: ids.optional(),
  uncertain: ids.optional(),
  unreachable: ids.optional(),
});

export class QueueError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function parseSnapshot(raw: string, accountId: string, expectedCount = 731) {
  const values = snapshot.parse(JSON.parse(raw));
  if (values.instagramAccountId !== accountId) throw new Error("Wrong Instagram account");
  const membership = new Set(values.cohort);
  if (membership.size !== expectedCount || membership.size !== values.cohort.length)
    throw new Error("Incomplete or duplicated Dec 4 cohort");
  if (values.priority.some((id) => !membership.has(id)))
    throw new Error("Priority outside Dec 4 cohort");
  const internalTest = new Set(values.internalTest);
  return {
    capturedAt: values.capturedAt,
    cohort: membership,
    accepted: new Set(values.accepted.filter(id => !internalTest.has(id))),
    priority: new Set(values.priority),
    internalTest,
    uncertain: new Set(values.uncertain),
    unreachable: new Set(values.unreachable),
  };
}
export type Snapshot = ReturnType<typeof parseSnapshot>;

export async function readSnapshot(accountId: string): Promise<Snapshot> {
  const location = process.env.PAYDAY_REVIEW_SNAPSHOT_PATH;
  try {
    if (!location) throw new Error();
    return parseSnapshot(await readFile(location, "utf8"), accountId);
  } catch {
    throw new QueueError(503, "The PAYDAY review snapshot is unavailable.");
  }
}
