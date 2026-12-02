import { describe, expect, it } from "vitest";

/**
 * scripts/send-retro.js sends real DMs, so it can never run in a test. Its
 * button-slot logic and its SQL live in lib/tracking/retro-links.js precisely
 * so this file can pin them — above all the case that used to corrupt a live
 * send: a free-text label containing the old delimiter.
 */

/* eslint-disable @typescript-eslint/no-require-imports */
const {
  resolveSlots,
  linksQuery,
  sqlLiteral,
  buildButtons,
  buildRetroButtons,
  trackedUrl,
} = require(
  "../lib/tracking/retro-links.js"
) as {
  resolveSlots: (links: TestLink[]) => ResolvedSlot[];
  linksQuery: (automationId: string) => string;
  sqlLiteral: (value: unknown) => string;
  buildButtons: (
    rows: Array<{
      label: string | null;
      destinationUrl: string;
      slot: number;
      slug?: string;
    }>,
    primaryLabel: string | null,
    baseUrl?: string
  ) => Array<{ type: string; title: string; url: string }>;
  buildRetroButtons: (
    rows: TestLink[],
    primaryLabel: string | null,
    baseUrl?: string
  ) => Array<{ type: string; title: string; url: string }>;
  trackedUrl: (
    link: { slug?: string; destinationUrl: string },
    baseUrl?: string
  ) => string;
};
/* eslint-enable @typescript-eslint/no-require-imports */

type TestLink = {
  label?: string | null;
  destinationUrl?: string;
  position?: number | null;
  createdAt?: string;
  slug?: string;
};

type ResolvedSlot = {
  label: string | null;
  destinationUrl: string;
  position: number | null;
  slot: number;
};

describe("retro send — compatibility", () => {
  const first = { position: null, destinationUrl: "https://shop.example/first", slug: "first" };
  const second = { position: null, destinationUrl: "https://shop.example/second", slug: "second" };
  const third = { position: 2, destinationUrl: "https://shop.example/third", label: "Browse", slug: "third" };

  it("keeps the previous one-button payload for a two-link legacy campaign", () => {
    expect(buildRetroButtons([first, second], "Shop vinyl", "https://track.example")).toEqual([
      { type: "web_url", title: "Shop vinyl", url: second.destinationUrl },
    ]);
  });

  it("uses tracked destinations for a campaign with a third button", () => {
    expect(
      buildRetroButtons([first, { ...second, label: "Offer" }, third], "Shop vinyl", "https://track.example")
        .map((button) => button.url)
    ).toEqual(["https://track.example/r/first", "https://track.example/r/second", "https://track.example/r/third"]);
  });

  it("keeps all three destinations when extra labels are absent", () => {
    expect(
      buildRetroButtons([first, second, third], null, "https://track.example")
        .map((button) => button.title)
    ).toEqual(["Open link", "Open link", "Browse"]);
  });
});

describe("retro send — button slots", () => {
  it("keeps a label containing a pipe intact", () => {
    // The delimited read this replaced returned
    // `Shop | Vinyl|https://…?q=a|b|0` and split it into five fields: the label
    // tail became the URL and the link vanished from the DM with no error.
    const rows = resolveSlots([
      {
        label: "Shop | Vinyl",
        destinationUrl: "https://yoyaku.io/inhouse/?q=a|b",
        position: 0,
      },
    ]);

    expect(rows).toEqual([
      {
        label: "Shop | Vinyl",
        destinationUrl: "https://yoyaku.io/inhouse/?q=a|b",
        position: 0,
        slot: 0,
      },
    ]);
  });

  it("keeps all three links when every label carries a pipe", () => {
    const rows = resolveSlots([
      { label: "Shop | Vinyl", destinationUrl: "https://a/", position: 0 },
      { label: "Offer | a friend", destinationUrl: "https://b/", position: 1 },
      { label: "Browse | records", destinationUrl: "https://c/", position: 2 },
    ]);

    expect(rows.map((r) => r.label)).toEqual([
      "Shop | Vinyl",
      "Offer | a friend",
      "Browse | records",
    ]);
    expect(rows.map((r) => r.destinationUrl)).toEqual([
      "https://a/",
      "https://b/",
      "https://c/",
    ]);
    expect(rows.map((r) => r.slot)).toEqual([0, 1, 2]);
  });

  it("orders the buttons primary, secondary, third whatever the row order", () => {
    const rows = resolveSlots([
      { label: "Browse records", destinationUrl: "https://c/", position: 2 },
      { label: null, destinationUrl: "https://a/", position: 0 },
      { label: "Offer a PAYDAY", destinationUrl: "https://b/", position: 1 },
    ]);

    expect(rows.map((r) => r.slot)).toEqual([0, 1, 2]);
    expect(rows.map((r) => r.destinationUrl)).toEqual([
      "https://a/",
      "https://b/",
      "https://c/",
    ]);
  });

  it("leaves a hole where the secondary link was removed", () => {
    // Slots 0 and 2 only. The third link keeps slot 2, so the caller's
    // `slot === 0` label rule cannot put the primary title on it.
    const rows = resolveSlots([
      { label: null, destinationUrl: "https://a/", position: 0 },
      { label: "Browse records", destinationUrl: "https://c/", position: 2 },
    ]);

    expect(rows.map((r) => r.slot)).toEqual([0, 2]);
    expect(rows[1].label).toBe("Browse records");
  });

  it("gives legacy null-position rows the lowest free slot in creation order", () => {
    const rows = resolveSlots([
      { label: "First", destinationUrl: "https://a/", position: null },
      { label: "Second", destinationUrl: "https://b/", position: null },
      { label: "Paid", destinationUrl: "https://c/", position: 2 },
    ]);

    expect(rows.map((r) => r.slot)).toEqual([0, 1, 2]);
    expect(rows.map((r) => r.label)).toEqual(["First", "Second", "Paid"]);
  });

  it("never yields more than the three buttons Meta accepts", () => {
    const rows = resolveSlots([
      { label: "A", destinationUrl: "https://a/", position: 0 },
      { label: "B", destinationUrl: "https://b/", position: 1 },
      { label: "C", destinationUrl: "https://c/", position: 2 },
      { label: "D", destinationUrl: "https://d/", position: null },
    ]);

    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.label)).toEqual(["A", "B", "C"]);
  });

  it("returns nothing for a campaign without a tracked link", () => {
    expect(resolveSlots([])).toEqual([]);
  });
});

describe("retro send — links query", () => {
  it("returns the links as one JSON column, never delimited fields", () => {
    const sql = linksQuery("automation_1");

    expect(sql).toContain("json_agg");
    expect(sql).toContain("json_build_object");
    expect(sql).toContain(`"automationId"='automation_1'`);
    // No column list joined by a delimiter anywhere: that is the defect.
    expect(sql).not.toMatch(/label.*\|.*destinationUrl/);
  });

  it("quotes the automation id so a quote in it cannot break out", () => {
    // The operator script runs `psql -c`, which takes no parameters, so the id
    // has to be escaped here. Doubling the quote is PostgreSQL's own rule; an
    // unescaped id would reach the production database as live SQL.
    expect(sqlLiteral("abc123")).toBe("'abc123'");
    expect(sqlLiteral("x' OR '1'='1")).toBe("'x'' OR ''1''=''1'");

    // One quoted literal, never a boolean the planner would evaluate.
    const sql = linksQuery("x' OR '1'='1");
    expect(sql).toContain("WHERE \"automationId\"='x'' OR ''1''=''1'");
    expect(sql).not.toContain("WHERE \"automationId\"='x' OR '1'='1'");
  });
});

describe("retro send — buttons", () => {
  const primary = {
    label: "Primary campaign link",
    destinationUrl: "https://yoyaku.io/checkout/",
    slot: 0,
  };
  const secondary = {
    label: "Offer a PAYDAY",
    destinationUrl: "https://yoyaku.io/pass-it-on/",
    slot: 1,
  };

  it("sends no button at all when the campaign has no label", () => {
    // The old code gated the button on `destinationUrl && linkButtonLabel`, so
    // an unlabelled campaign sent a plain text DM. Inventing "Open link" here
    // would change what that campaign sends.
    expect(buildButtons([{ ...primary, label: null }], null)).toEqual([]);
    expect(buildButtons([{ ...primary, label: null }], "")).toEqual([]);
    expect(buildButtons([{ ...primary, label: "   " }], "   ")).toEqual([]);
  });

  it("uses the campaign's own label for slot 0", () => {
    expect(buildButtons([primary], "Get my PAYDAY")).toEqual([
      {
        type: "web_url",
        title: "Get my PAYDAY",
        url: "https://yoyaku.io/checkout/",
      },
    ]);
  });

  it("drops only the unlabelled link, keeping the labelled ones", () => {
    const buttons = buildButtons([{ ...primary, label: null }, secondary], null);

    expect(buttons).toEqual([
      {
        type: "web_url",
        title: "Offer a PAYDAY",
        url: "https://yoyaku.io/pass-it-on/",
      },
    ]);
  });

  it("never invents a title for an unlabelled extra link", () => {
    const buttons = buildButtons(
      [primary, { ...secondary, label: null }],
      "Get my PAYDAY"
    );

    expect(buttons).toHaveLength(1);
    expect(buttons[0].title).toBe("Get my PAYDAY");
  });

  it("cuts a long title at Meta's 20 characters", () => {
    const buttons = buildButtons([secondary], null);
    const long = buildButtons(
      [{ ...secondary, label: "Offer a PAYDAY to a friend" }],
      null
    );

    expect(buttons[0].title).toBe("Offer a PAYDAY");
    expect(long[0].title).toHaveLength(20);
  });

  it("never yields more than three buttons, and never a fourth slot", () => {
    const rows = [0, 1, 2, 3].map((slot) => ({
      label: `L${slot}`,
      destinationUrl: `https://yoyaku.io/${slot}/`,
      slot,
    }));

    const buttons = buildButtons(rows, "Primary");
    expect(buttons).toHaveLength(3);
    // Slot 3 has no button in Meta's template, whatever order it arrives in.
    expect(buttons.map((b) => b.url)).toEqual([
      "https://yoyaku.io/0/",
      "https://yoyaku.io/1/",
      "https://yoyaku.io/2/",
    ]);
  });
});

describe("retro send — tracked click", () => {
  const row = {
    label: "Browse records",
    destinationUrl: "https://yoyaku.io/inhouse/",
    slot: 2,
    slug: "ccc333",
  };

  it("points the button at the tracked redirect when the slug is known", () => {
    // The retro send used to put the raw destination in the button, so a tap
    // never reached /r/<slug> and the click was missing from the report.
    const buttons = buildButtons([row], null, "https://many.example");

    expect(buttons[0].url).toBe("https://many.example/r/ccc333");
  });

  it("tolerates a trailing slash on the base URL", () => {
    expect(buildButtons([row], null, "https://many.example/")[0].url).toBe(
      "https://many.example/r/ccc333"
    );
  });

  it("falls back to the destination when no origin is configured", () => {
    // An instance without NEXTAUTH_URL still delivers: losing a click beats
    // losing the DM.
    expect(buildButtons([row], null, undefined)[0].url).toBe(
      "https://yoyaku.io/inhouse/"
    );
    expect(trackedUrl(row, "")).toBe("https://yoyaku.io/inhouse/");
  });

  it("orders two legacy rows sharing a timestamp by id, like the worker", () => {
    // The retro query used to order by createdAt alone, so PostgreSQL was free
    // to return a tied pair either way round and the primary label could land
    // on the link the live worker treats as secondary.
    const sql = linksQuery("automation_1");

    expect(sql).toContain('ORDER BY "createdAt" ASC, "id" ASC');
  });
});
