import Link from "next/link";
import PaydayInbox from "@/components/payday-inbox";

export default async function PaydayInboxPage({
  searchParams,
}: {
  searchParams: Promise<{ instagramAccountId?: string }>;
}) {
  const { instagramAccountId } = await searchParams;
  return (
    <div className="space-y-4">
      <Link href="/inbox" className="text-sm text-accent">
        ← Instagram inbox
      </Link>
      <h1 className="text-lg font-semibold">PAYDAY reservation management</h1>
      {instagramAccountId ? (
        <PaydayInbox key={instagramAccountId} accountId={instagramAccountId} />
      ) : (
        <p className="text-sm text-muted">
          Open the PAYDAY queue from the record store’s Instagram inbox.
        </p>
      )}
    </div>
  );
}
