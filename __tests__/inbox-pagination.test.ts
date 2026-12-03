import { describe, expect, it } from "vitest";
import { mergeInboxPage, type InboxPage } from "@/lib/inbox-pages";

type Row = { id: string; label: string };
const rows = (...ids: string[]) => ids.map((id) => ({ id, label: id }));
const empty: InboxPage<Row> = { rows: [], partial: false, nextCursor: null, consumed: [] };

describe("inbox pages and head polling", () => {
  it("refreshes the head while retaining loaded conversations, selection IDs and the tail cursor", () => {
    const first = mergeInboxPage(empty, rows("b", "c"), "next", false, null, false);
    const second = mergeInboxPage(first, rows("c", "d"), "last", false, "next", false);
    const head = mergeInboxPage(
      second,
      [...rows("a"), { id: "b", label: "updated" }],
      "other",
      false,
      null,
      false,
    );
    expect(head.rows.map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
    expect(head.rows[1].label).toBe("updated");
    expect(head.nextCursor).toBe("last");
    const final = mergeInboxPage(head, rows("e"), null, false, "last", false);
    expect(mergeInboxPage(final, rows("a"), "rewind", false, null, false).nextCursor).toBeNull();
  });
  it("prepends older messages, removes overlapping IDs and merges the newest reply in chronological order", () => {
    const first = mergeInboxPage(empty, rows("c", "d"), "next", false, null, true);
    const next = mergeInboxPage(first, rows("a", "b", "c"), null, false, "next", true);
    expect(
      mergeInboxPage(next, rows("d", "e"), "stale", false, null, true).rows.map((r) => r.id),
    ).toEqual(["a", "b", "c", "d", "e"]);
  });
  it("can traverse an empty advancing page and detects non-adjacent cursor loops", () => {
    const head = mergeInboxPage(empty, [], "a", false, null, false);
    const next = mergeInboxPage(head, [], "b", false, "a", false);
    expect(next.nextCursor).toBe("b");
    const loop = mergeInboxPage(next, rows("found"), "a", false, "b", false);
    expect(loop).toMatchObject({ nextCursor: null, partial: true, rows: rows("found") });
  });
});
