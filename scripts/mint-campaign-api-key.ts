/**
 * Mint a campaign API key for one workspace member, server-side.
 *
 *   npx tsx scripts/mint-campaign-api-key.ts --email <member> \
 *     --name <label> --out <file> [--workspace <id>] [--ttl-days N]
 *   npx tsx scripts/mint-campaign-api-key.ts --revoke <keyId>
 *
 * The clear token is written to --out (mode 0600, refused if the file
 * exists), or to stdout with `--out -` so a caller can redirect it straight
 * into a private file. The summary always goes to stderr. Never paste the
 * token into a chat or a log: hand it over through a sealed delivery rail.
 * See docs/api-keys-campaigns.md.
 */
import { openSync, writeSync, closeSync } from "node:fs";
import { prisma } from "@/lib/db/client";
import { mintCampaignApiKey } from "@/lib/campaign-api-keys";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const revoke = arg("revoke");
  if (revoke) {
    const key = await prisma.campaignApiKey.update({
      where: { id: revoke },
      data: { revokedAt: new Date() },
      select: { id: true, prefix: true, revokedAt: true },
    });
    console.error(JSON.stringify({ revoked: key }));
    return;
  }

  const email = arg("email")?.trim().toLowerCase();
  const name = arg("name");
  const out = arg("out");
  if (!email || !name || !out) {
    throw new Error("--email, --name and --out are required");
  }
  const user = await prisma.user.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true },
  });
  if (!user) throw new Error(`No OpenReply user for ${email}; sign in first`);

  const memberships = await prisma.workspaceMember.findMany({
    where: { userId: user.id },
    select: { workspaceId: true, role: true },
  });
  const wanted = arg("workspace");
  const chosen = wanted
    ? memberships.filter((m) => m.workspaceId === wanted)
    : memberships;
  if (chosen.length !== 1) {
    throw new Error(
      `Expected exactly one workspace membership, found ${chosen.length}; pass --workspace`,
    );
  }

  const ttl = arg("ttl-days");
  const minted = await mintCampaignApiKey({
    workspaceId: chosen[0].workspaceId,
    userId: user.id,
    name,
    ttlDays: ttl ? Number(ttl) : undefined,
  });

  if (out === "-") {
    process.stdout.write(`${minted.token}\n`);
  } else {
    const fd = openSync(out, "wx", 0o600);
    try {
      writeSync(fd, `${minted.token}\n`);
    } finally {
      closeSync(fd);
    }
  }
  console.error(
    JSON.stringify({
      minted: { ...minted.key, workspaceId: chosen[0].workspaceId },
      tokenFile: out === "-" ? "stdout" : out,
    }),
  );
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
