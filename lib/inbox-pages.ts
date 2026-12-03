export interface InboxPage<T> {
  rows: T[];
  nextCursor: string | null;
  partial: boolean;
  consumed: string[];
}

// A refresh updates the recent page. Once the operator requests older pages,
// only a response to that cursor may move the end of the displayed history.
export function mergeInboxPage<T extends { id: string }>(
  prior: InboxPage<T>,
  incoming: T[],
  nextCursor: string | null,
  partial: boolean,
  after: string | null,
  chronological: boolean,
): InboxPage<T> {
  const incomingRows = [...new Map(incoming.map((row) => [row.id, row])).values()];
  // A complete first page is authoritative, including when Meta withdraws a message.
  if (!after && !nextCursor && !partial) {
    return { rows: incomingRows, nextCursor: null, partial: false, consumed: [] };
  }
  // An older request may finish after a head refresh invalidated its cursor.
  if (after && after !== prior.nextCursor) return prior;
  let rows: T[];
  if (after) {
    const seen = new Set(prior.rows.map((row) => row.id));
    const older = incomingRows.filter((row) => !seen.has(row.id));
    rows = chronological ? [...older, ...prior.rows] : [...prior.rows, ...older];
  } else {
    const refreshed = new Set(incomingRows.map((row) => row.id));
    const older = prior.rows.filter(
      (row) => !refreshed.has(row.id) && !row.id.startsWith("optimistic-"),
    );
    rows = chronological ? [...older, ...incomingRows] : [...incomingRows, ...older];
  }
  if (!after && prior.consumed.length) return { ...prior, rows, partial: prior.partial || partial };
  const consumed = after ? [...prior.consumed, after] : [];
  const repeated = !!nextCursor && consumed.includes(nextCursor);
  return { rows, nextCursor: repeated ? null : nextCursor, partial: partial || repeated, consumed };
}
