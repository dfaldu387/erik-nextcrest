// The numbers shown before anything is bought from Land Portal: total matches, already owned, new, and the export
// token cost. One export token is spent per new parcel (see Search & Buy). Nothing here calls the API.

export interface BuyPreviewInput {
  /** Matches Land Portal reports for the search, including parcels it left out because they are already owned. */
  matches: number;
  /** Owned parcels: left out by Land Portal (APN "is_not") plus owned ones found by our own checks. */
  alreadyOwned: number;
  /** Parcels that are new and would be exported. */
  newCount: number;
  /** True when a county had more matches than the screen could list, so newCount is a lower bound. */
  truncated: boolean;
  /** Export tokens left, when the account has reported it; null when not known yet. */
  tokensLeft: number | null;
}

export interface BuyPreview {
  matches: number;
  alreadyOwned: number;
  newCount: number;
  /** Tokens needed to buy every new parcel. */
  costTokens: number;
  /** "at least" wording is needed because the new count may be partial. */
  partial: boolean;
  /** Tokens left after buying every new parcel, or null when the balance is not known. */
  tokensAfter: number | null;
  /** matches minus (alreadyOwned + newCount). Zero when the numbers reconcile; otherwise the gap to show. */
  unexplained: number;
}

export function buildBuyPreview(input: BuyPreviewInput): BuyPreview {
  const matches = Math.max(0, input.matches);
  const alreadyOwned = Math.max(0, input.alreadyOwned);
  const newCount = Math.max(0, input.newCount);
  return {
    matches,
    alreadyOwned,
    newCount,
    costTokens: newCount,
    partial: input.truncated,
    tokensAfter: input.tokensLeft === null ? null : Math.max(0, input.tokensLeft - newCount),
    unexplained: matches - (alreadyOwned + newCount),
  };
}
