import { buildBuyPreview } from '@/lib/buyPreview';
import { formatCount } from '@/lib/format';

interface BuyPreviewCardProps {
  matches: number;
  alreadyOwned: number;
  newCount: number;
  truncated: boolean;
  tokensLeft: number | null;
}

// Shown before any parcel is selected or bought: total, already owned, new, and the export token cost.
export function BuyPreviewCard({ matches, alreadyOwned, newCount, truncated, tokensLeft }: BuyPreviewCardProps) {
  const p = buildBuyPreview({ matches, alreadyOwned, newCount, truncated, tokensLeft });
  const count = (n: number) => (p.partial ? `at least ${formatCount(n)}` : formatCount(n));

  return (
    <section aria-labelledby="buy-preview-heading" className="card space-y-3 p-5">
      <div>
        <h2 id="buy-preview-heading" className="text-sm font-semibold">
          Before you buy
        </h2>
        <p className="text-xs text-muted-foreground">Nothing is charged until you confirm a purchase below.</p>
      </div>
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Item label="Total matches" value={formatCount(p.matches)} />
        <Item label="Already owned (not charged)" value={formatCount(p.alreadyOwned)} />
        <Item label="New (to buy)" value={count(p.newCount)} />
        <Item label="Cost if you buy all new" value={`${count(p.costTokens)} export token${p.costTokens === 1 ? '' : 's'}`} />
      </dl>
      <p className="text-xs text-muted-foreground">
        {p.tokensAfter === null
          ? 'Tokens left are shown after the first export from this session.'
          : `Tokens left after buying all new parcels: ${count(p.tokensAfter)}.`}
        {' '}One export token is spent per new parcel.
      </p>
      {p.partial && (
        <p role="status" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
          Some counties have more matches than this screen lists, so the new count and cost are a minimum. Narrow the search to see every new parcel.
        </p>
      )}
      {!p.partial && p.unexplained !== 0 && (
        <p role="alert" className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-200">
          The numbers do not add up: {formatCount(Math.abs(p.unexplained))} match{Math.abs(p.unexplained) === 1 ? '' : 'es'} are neither already owned nor new. Check the search before buying.
        </p>
      )}
    </section>
  );
}

function Item({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-border p-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-lg font-semibold tabular-nums">{value}</dd>
    </div>
  );
}
