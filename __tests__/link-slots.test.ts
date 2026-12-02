import { describe, expect, it } from "vitest";
import {
  isLinkPosition,
  linkSlotLabel,
  linksBySlot,
  MAX_LINK_POSITIONS,
  orderTrackedLinks,
  resolveLinkSlots,
} from "../lib/automations/links";

function link(
  id: string,
  position: number | null,
  createdAt: string,
  extra: Record<string, unknown> = {},
) {
  return { id, position, createdAt, ...extra };
}

describe("link slots", () => {
  it("keeps the creation order of a campaign written before positions existed", () => {
    // Every row of a legacy campaign is null; the fallback rank is exactly the
    // order the buttons were sent in before this change.
    const ordered = orderTrackedLinks([
      link("second", null, "2026-01-02T00:00:00Z"),
      link("first", null, "2026-01-01T00:00:00Z"),
      link("third", null, "2026-01-03T00:00:00Z"),
    ]);

    expect(ordered.map((l) => l.id)).toEqual(["first", "second", "third"]);
  });

  it("orders explicit positions primary, secondary, third", () => {
    const ordered = orderTrackedLinks([
      link("c", 2, "2026-01-01T00:00:00Z"),
      link("a", 0, "2026-01-01T00:00:00Z"),
      link("b", 1, "2026-01-01T00:00:00Z"),
    ]);

    expect(ordered.map((l) => l.id)).toEqual(["a", "b", "c"]);
  });

  it("leaves the third link in slot 2 when the secondary is deleted", () => {
    // The regression this column exists for: without a position, the third row
    // would rank itself into slot 1 the moment the secondary row disappears,
    // and the next edit would write the secondary's label onto it.
    const remaining = [
      link("primary", 0, "2026-01-01T00:00:00Z"),
      link("third", 2, "2026-01-03T00:00:00Z"),
    ];

    const slots = resolveLinkSlots(remaining);

    expect(slots.get(0)?.id).toBe("primary");
    expect(slots.get(1)).toBeUndefined();
    expect(slots.get(2)?.id).toBe("third");
    expect(orderTrackedLinks(remaining).map((l) => l.id)).toEqual([
      "primary",
      "third",
    ]);
  });

  it("gives a null row the lowest slot still free", () => {
    // A legacy link (null) alongside explicit ones takes the first gap rather
    // than colliding with a slot that is already filled.
    const slots = resolveLinkSlots([
      link("primary", 0, "2026-01-01T00:00:00Z"),
      link("third", 2, "2026-01-03T00:00:00Z"),
      link("legacy", null, "2026-01-02T00:00:00Z"),
    ]);

    expect(slots.get(1)?.id).toBe("legacy");
    expect(slots.get(2)?.id).toBe("third");
  });

  it("never claims more than the three slots Meta accepts", () => {
    const slots = resolveLinkSlots([
      link("a", 0, "2026-01-01T00:00:00Z"),
      link("b", 1, "2026-01-02T00:00:00Z"),
      link("c", 2, "2026-01-03T00:00:00Z"),
      link("d", null, "2026-01-04T00:00:00Z"),
    ]);

    expect(slots.size).toBe(MAX_LINK_POSITIONS);
    expect([...slots.values()].map((l) => l.id)).toEqual(["a", "b", "c"]);
  });

  it("sorts a surplus row after the known slots without dropping it", () => {
    const ordered = orderTrackedLinks([
      link("d", null, "2026-01-04T00:00:00Z"),
      link("a", 0, "2026-01-01T00:00:00Z"),
      link("b", 1, "2026-01-02T00:00:00Z"),
      link("c", 2, "2026-01-03T00:00:00Z"),
    ]);

    expect(ordered.map((l) => l.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("breaks a createdAt tie by id, so every caller orders a tied pair the same", () => {
    // The dashboard and the DM worker used to disagree: the worker's query did
    // not select `id`, so it could not apply this tie-break and a tied pair of
    // legacy links could reach the commenter in the other order. Both paths now
    // call this one resolver, and the tie-break lives here.
    const tied = [
      link("bbb", null, "2026-01-01T00:00:00.000Z"),
      link("aaa", null, "2026-01-01T00:00:00.000Z"),
      link("ccc", null, "2026-01-01T00:00:00.000Z"),
    ];

    // Same answer regardless of the order the rows arrive in.
    expect(orderTrackedLinks(tied).map((l) => l.id)).toEqual([
      "aaa",
      "bbb",
      "ccc",
    ]);
    expect(orderTrackedLinks([...tied].reverse()).map((l) => l.id)).toEqual([
      "aaa",
      "bbb",
      "ccc",
    ]);
  });

  it("gives a tied pair the same slots through every helper", () => {
    const tied = [
      link("second-id", null, "2026-01-01T00:00:00.000Z"),
      link("first-id", null, "2026-01-01T00:00:00.000Z"),
    ];

    // orderTrackedLinks (the worker's path) and linksBySlot (the dashboard's)
    // must agree, or the DM ships a different order than the preview showed.
    const ordered = orderTrackedLinks(tied).map((l) => l.id);
    const slots = linksBySlot(tied);
    expect(ordered).toEqual(["first-id", "second-id"]);
    expect(slots.primary?.id).toBe(ordered[0]);
    expect(slots.secondary?.id).toBe(ordered[1]);
  });

  it("recognises only the three real positions", () => {
    expect(isLinkPosition(0)).toBe(true);
    expect(isLinkPosition(2)).toBe(true);
    expect(isLinkPosition(3)).toBe(false);
    expect(isLinkPosition(-1)).toBe(false);
    expect(isLinkPosition(1.5)).toBe(false);
    expect(isLinkPosition(null)).toBe(false);
    expect(isLinkPosition(undefined)).toBe(false);
  });

  it("falls back to “Open link” for an empty extra button title", () => {
    expect(linkSlotLabel("  ")).toBe("Open link");
    expect(linkSlotLabel(null)).toBe("Open link");
    expect(linkSlotLabel("Browse records")).toBe("Browse records");
  });
});

describe("linksBySlot", () => {
  const slotsFixture = [
    {
      id: "primary",
      position: 0,
      createdAt: "2026-01-01T00:00:00Z",
      destinationUrl: "https://yoyaku.io/checkout/?payday=1",
      label: "Primary campaign link",
    },
    {
      id: "third",
      position: 2,
      createdAt: "2026-01-03T00:00:00Z",
      destinationUrl: "https://yoyaku.io/inhouse/",
      label: "Browse records",
    },
  ];

  it("reads a campaign with slots 0 and 2 as primary + third, with no secondary", () => {
    // The regression the campaign builder and the two dashboard pages hit:
    // this list compacts to two rows, so index 1 is the THIRD link. Reading it
    // as the secondary made the next save move it to slot 1 under a new slug,
    // deleting the old row and its click history.
    const slots = linksBySlot(slotsFixture);

    expect(slots.primary?.id).toBe("primary");
    expect(slots.secondary).toBeNull();
    expect(slots.third?.id).toBe("third");
  });

  it("reads a full three-link campaign into its three slots", () => {
    const slots = linksBySlot([
      ...slotsFixture,
      {
        id: "secondary",
        position: 1,
        createdAt: "2026-01-02T00:00:00Z",
        destinationUrl: "https://yoyaku.io/pass-it-on/",
        label: "Offer a PAYDAY",
      },
    ]);

    expect(slots.primary?.id).toBe("primary");
    expect(slots.secondary?.id).toBe("secondary");
    expect(slots.third?.id).toBe("third");
  });

  it("reads a slot-2-only campaign as third, with no primary", () => {
    // Reachable through the import route, which creates slot 2 when third_url
    // is valid even if tracked_url is empty. Reading index 0 would load this
    // link as the PRIMARY while linksBySlot also loads it as the third, so the
    // next save would send the same URL in two fields, create a duplicate row
    // and ship two identical buttons.
    const slots = linksBySlot([
      {
        id: "third-only",
        position: 2,
        createdAt: "2026-01-03T00:00:00Z",
        destinationUrl: "https://yoyaku.io/inhouse/",
        label: "Browse records",
      },
    ]);

    expect(slots.primary).toBeNull();
    expect(slots.secondary).toBeNull();
    expect(slots.third?.id).toBe("third-only");
  });

  it("leaves every slot null when the campaign has no link", () => {
    const slots = linksBySlot([]);

    expect(slots.primary).toBeNull();
    expect(slots.secondary).toBeNull();
    expect(slots.third).toBeNull();
  });

  it("reads a legacy campaign's rows into slots by creation order", () => {
    const slots = linksBySlot([
      { id: "old1", position: null, createdAt: "2026-01-01T00:00:00Z" },
      { id: "old2", position: null, createdAt: "2026-01-02T00:00:00Z" },
    ]);

    expect(slots.primary?.id).toBe("old1");
    expect(slots.secondary?.id).toBe("old2");
    expect(slots.third).toBeNull();
  });
});
