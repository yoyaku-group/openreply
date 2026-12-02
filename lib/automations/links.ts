/**
 * The campaign's DM button links.
 *
 * A campaign offers the same choice on every send path — private reply to a
 * comment, direct message, follow-up, retro sends — so which link fills which
 * button lives here once (rules/81: one SSOT, no duplicated mapping).
 *
 * Three slots exist: primary (0), secondary (1) and third (2). The primary
 * title is the campaign's own `linkButtonLabel`; each extra link stores its
 * title in its `TrackedLink.label`. Meta's button template accepts at most
 * three `web_url` buttons, so the slots are exactly what can be sent.
 */

/** Which DM button a tracked link fills. 0 primary, 1 secondary, 2 third. */
export const LINK_POSITIONS = [0, 1, 2] as const;
export type LinkPosition = (typeof LINK_POSITIONS)[number];

export const MAX_LINK_POSITIONS = LINK_POSITIONS.length;

export function isLinkPosition(value: unknown): value is LinkPosition {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < MAX_LINK_POSITIONS
  );
}

/**
 * The minimum a row needs to take part in ordering. `id` and `createdAt` are
 * optional because a caller may project links down to what it displays; a row
 * without `createdAt` keeps its incoming order and cannot outrank a timed one.
 */
export interface PositionedLink {
  id?: string;
  position?: number | null;
  createdAt?: Date | string | null;
}

function createdTime(link: { createdAt?: Date | string | null }): number {
  if (link.createdAt === undefined || link.createdAt === null) return 0;
  const time = new Date(link.createdAt).getTime();
  return Number.isNaN(time) ? 0 : time;
}

function compareCreated(
  a: { createdAt?: Date | string | null; id?: string },
  b: { createdAt?: Date | string | null; id?: string }
) {
  const timeA = createdTime(a);
  const timeB = createdTime(b);
  if (timeA !== timeB) return timeA - timeB;
  return (a.id ?? "").localeCompare(b.id ?? "");
}

/**
 * Map each button slot to the link that fills it.
 *
 * A row with an explicit `position` claims that slot. A row written before the
 * column existed (`position` null) falls back to its creation rank and takes
 * the lowest slot still free — for a campaign that predates the column every
 * row is null, so the fallback is exactly the old `createdAt` order and its
 * buttons do not move.
 *
 * Slots are matched by identity, not by array index: deleting the secondary
 * link of a campaign that already has a third one must leave the third in
 * slot 2, and never let a later edit write the secondary's label onto it.
 */
export function resolveLinkSlots<T extends PositionedLink>(
  links: readonly T[]
): Map<LinkPosition, T> {
  const byCreation = [...links].sort(compareCreated);
  const slots = new Map<LinkPosition, T>();

  for (const link of byCreation) {
    if (isLinkPosition(link.position) && !slots.has(link.position)) {
      slots.set(link.position, link);
    }
  }

  let cursor = 0;
  for (const link of byCreation) {
    if (isLinkPosition(link.position)) continue;
    while (cursor < MAX_LINK_POSITIONS && slots.has(cursor as LinkPosition)) {
      cursor++;
    }
    if (cursor >= MAX_LINK_POSITIONS) break;
    slots.set(cursor as LinkPosition, link);
    cursor++;
  }

  return slots;
}

/**
 * The link filling each button slot, or null when that slot is empty.
 *
 * This — never `orderedLinks[1]` — is how a form must read a campaign. A
 * compacted list cannot tell "slot 2 is the third button" from "slot 2 is the
 * second button because slot 1 was removed", and reading it by index makes a
 * campaign with links in slots 0 and 2 open its THIRD link as the secondary.
 * The next save would then move that link to slot 1 under a new slug and
 * delete the slot-2 row — killing the `/r/<old slug>` that already-sent DMs
 * carry.
 */
export function linksBySlot<T extends PositionedLink>(links: readonly T[]): {
  primary: T | null;
  secondary: T | null;
  third: T | null;
} {
  const slots = resolveLinkSlots(links);
  return {
    primary: slots.get(0) ?? null,
    secondary: slots.get(1) ?? null,
    third: slots.get(2) ?? null,
  };
}

/**
 * Order a campaign's tracked links by slot, primary first — the order Meta
 * receives them as buttons. Surplus rows (a campaign written by an older
 * client with more than three links) sort after the known slots.
 */
export function orderTrackedLinks<T extends PositionedLink>(
  links: readonly T[]
): T[] {
  const slots = resolveLinkSlots(links);
  const ordered = LINK_POSITIONS.flatMap((position) => {
    const link = slots.get(position);
    return link ? [link] : [];
  });
  // Rows are compared by reference, not id: a send-path projection may carry no
  // id at all, and two distinct links must never be collapsed into one.
  const known = new Set(ordered);
  return [...ordered, ...links.filter((link) => !known.has(link))];
}

/** Button title stored for an extra (non-primary) link. */
export function linkSlotLabel(label: string | null | undefined): string {
  return label?.trim() || "Open link";
}
