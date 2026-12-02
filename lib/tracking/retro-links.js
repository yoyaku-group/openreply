// Reading a campaign's DM buttons for scripts/send-retro.js.
//
// CommonJS on purpose: the retro script is a plain Node operator script run on
// the server (`node scripts/send-retro.js`), with no bundler and no TypeScript.
// It lives here rather than inline in the script so a unit test can import it —
// the script itself cannot be imported, it reads /opt/openreply/.env at load.
//
// WHY THIS FILE EXISTS AT ALL: the first version of the three-link change read
// the rows as `label|destinationUrl|position` and split on '|'. A button label
// is free text the operator types, so a label like 'Shop | Vinyl' shifted every
// field — the label tail became the URL, the position became the URL tail — and
// the link silently disappeared from a live retro send with no error. The query
// now returns ONE json_agg row, and this module only has to order it.

/**
 * Which slot a raw link fills: 0 primary, 1 secondary, 2 third.
 *
 * An explicit `position` claims its slot. A row written before the column
 * existed (null) takes the lowest slot still free, in creation order — the same
 * rule lib/automations/links.ts applies, so a campaign that predates the column
 * keeps exactly the buttons it has always sent.
 *
 * @param {Array<{label?: string|null, destinationUrl?: string, position?: number|null}>} rawLinks
 * @returns {Array<{label: string|null, destinationUrl: string, position: number|null, slot: number}>}
 */
function resolveSlots(rawLinks) {
  const links = Array.isArray(rawLinks) ? rawLinks : [];
  const bySlot = [];

  for (const link of links) {
    const position = link.position;
    if (typeof position === "number" && !bySlot[position]) {
      bySlot[position] = link;
    }
  }

  for (const link of links) {
    if (typeof link.position === "number") continue;
    let free = 0;
    while (free < 3 && bySlot[free]) free += 1;
    if (free >= 3) break;
    bySlot[free] = link;
  }

  return bySlot
    .map((link, slot) => (link ? { ...link, slot } : null))
    .filter(Boolean)
    .slice(0, 3);
}

/**
 * Quote a value as a PostgreSQL string literal.
 *
 * The operator script runs `psql -c` through execFileSync, which takes no
 * parameters, so the id has to be quoted here. Doubling the single quote is how
 * PostgreSQL escapes it, and a backslash would otherwise be an escape character
 * under standard_conforming_strings=off.
 */
function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * The SQL that returns the campaign's links as one JSON array.
 *
 * One column, never delimited fields: the database does the encoding, so no
 * character in a label or a URL can reshape a row. The id goes through
 * sqlLiteral, so a quote in it cannot break out of the comparison.
 */
function linksQuery(automationId) {
  return (
    `SELECT COALESCE(json_agg(` +
    `json_build_object('id', "id", 'label', "label", 'destinationUrl', "destinationUrl", ` +
    `'position', "position", 'slug', "slug") ` +
    // Same order the app's resolver uses: creation time, then id, so two
    // legacy rows sharing a timestamp land in the slots the live worker and
    // the dashboard gave them rather than in whatever order the planner chose.
    `ORDER BY "createdAt" ASC, "id" ASC), '[]'::json) FROM "TrackedLink" ` +
    `WHERE "automationId"=${sqlLiteral(automationId)}`
  );
}

/**
 * The `web_url` buttons for one DM, in campaign order.
 *
 * A button exists only when it has a real title: the previous code sent a
 * button only when the campaign had BOTH a destination and a `linkButtonLabel`,
 * so a campaign with no label sent no button at all. Inventing "Open link" here
 * would change what an existing campaign sends, so an unlabelled link is
 * skipped rather than renamed. Meta caps a title at 20 characters and a
 * template at 3 buttons.
 *
 * @param {Array<{label: string|null, destinationUrl: string, slot: number}>} linkRows
 * @param {string|null} primaryLabel the campaign's own `linkButtonLabel`
 * @returns {Array<{type: string, title: string, url: string}>}
 */
function buildButtons(linkRows, primaryLabel, baseUrl) {
  const rows = Array.isArray(linkRows) ? linkRows : [];
  return rows
    .filter((link) => link.slot >= 0 && link.slot < 3)
    .map((link) => {
      const title = String(
        (link.slot === 0 ? primaryLabel : link.label) || ""
      ).trim();
      if (!title) return null;
      return {
        type: "web_url",
        title: title.slice(0, 20),
        // The tracked redirect, when we know the instance origin: the DM then
        // credits the click to this link and to the campaign report, instead
        // of sending the recipient straight to the destination untracked.
        url: trackedUrl(link, baseUrl),
      };
    })
    .filter(Boolean)
    .slice(0, 3);
}

/** Keep the original one-button payload for campaigns with no third slot. */
function buildRetroButtons(rawLinks, primaryLabel, baseUrl) {
  const slots = resolveSlots(rawLinks);
  if (slots.some((link) => link.slot === 2)) {
    const withTitles = slots.map((link) => ({
      ...link,
      label: link.label?.trim() || "Open link",
    }));
    const primary = withTitles.find((link) => link.slot === 0);
    return buildButtons(withTitles, primaryLabel?.trim() || primary?.label, baseUrl);
  }
  const destinationUrl = rawLinks.at(-1)?.destinationUrl;
  return destinationUrl && primaryLabel
    ? [{ type: "web_url", title: primaryLabel.slice(0, 20), url: destinationUrl }]
    : [];
}

module.exports = { resolveSlots, linksQuery, sqlLiteral, buildButtons, buildRetroButtons, trackedUrl };

/**
 * The URL a button should point at: the campaign's tracked redirect when the
 * link has a slug and we know the origin, otherwise the raw destination.
 *
 * Falling back to the destination keeps the script working on an instance with
 * no NEXTAUTH_URL, exactly as it behaved before — losing one click is worse
 * than losing the delivery.
 */
function trackedUrl(link, baseUrl) {
  if (!baseUrl || !link.slug) return link.destinationUrl;
  return `${String(baseUrl).replace(/\/$/, "")}/r/${link.slug}`;
}
