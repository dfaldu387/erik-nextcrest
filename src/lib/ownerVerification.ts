// Owner verification from SmarterContact labels, as agreed in Slack (Erik, Hardik, M Salman, Daniyal).
// The SmarterContact tags stay where they are: Nurture tells compers which properties to offer on, and it is removed
// after the offer. Supabase keeps the verified result so the label is not needed to know who the owner is.
//
//   Nurture + ownership confirmed                 -> verified
//   Scheduled follow-up + ownership confirmed     -> verified
//   NI (not interested) without ownership confirmed -> likely
//   WN (wrong number)                             -> wrong number
//   no reply                                      -> unverified

export type OwnerVerification = 'verified' | 'likely' | 'unverified' | 'wrong_number';

export const VERIFIED_OWNER_LABELS = {
  ownershipConfirmed: 'ownership confirmed',
  nurture: 'nurture',
  scheduledFollowUp: 'scheduled follow-up',
  notInterested: 'ni',
  wrongNumber: 'wn',
} as const;

const norm = (label: string) => label.trim().toLowerCase();

/**
 * Classifies one owner from the SmarterContact labels on the contact. Wrong number wins over everything else; a
 * confirmed ownership label with Nurture or Scheduled follow-up is verified; NI without confirmation is likely.
 * Labels are matched without case or surrounding spaces. No label, or only other labels, is unverified.
 */
export function classifyOwner(labels: readonly string[]): OwnerVerification {
  const set = new Set(labels.map(norm));
  if (set.has(VERIFIED_OWNER_LABELS.wrongNumber)) return 'wrong_number';
  const confirmed = set.has(VERIFIED_OWNER_LABELS.ownershipConfirmed);
  if (confirmed && (set.has(VERIFIED_OWNER_LABELS.nurture) || set.has(VERIFIED_OWNER_LABELS.scheduledFollowUp))) return 'verified';
  if (set.has(VERIFIED_OWNER_LABELS.notInterested)) return 'likely';
  return 'unverified';
}

/**
 * Once the owner is verified, the alternative numbers are not texted (they are kept with their history).
 * Returns the phone list to use for marketing.
 */
export function marketingPhones<T>(phones: readonly T[], verification: OwnerVerification | undefined): readonly T[] {
  if (verification !== 'verified') return phones;
  return phones.slice(0, 1);
}
