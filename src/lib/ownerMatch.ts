// Owner-name standardization and ownership-change detection.
//
// Land Portal and Nexcrest store the same owner in different shapes: "LAST FIRST MIDDLE", "First Last", co-owners
// listed with commas or "&", trusts, LLCs, doubled names. This module reduces both sides to comparable tokens and
// returns one verdict per parcel. It has no imports so the claude.ai connector (supabase/functions/owned-parcels-mcp)
// carries an identical copy: keep the two files in step.

export type OwnerVerdict =
  | 'same_owner'            // a stored owner matches the Land Portal owner on surname and given name (or the entity)
  | 'owner_changed'         // no stored owner shares a name with the Land Portal owner: treat the old owner as gone
  | 'review'                // shares a surname or a word but not clearly the same person: check county GIS first
  | 'no_stored_owner'       // Nexcrest has no owner name for the parcel
  | 'no_land_portal_owner'; // no Land Portal owner was supplied to compare with

// Words that carry no identity. Entity words (LLC, INC, TRUST...) are kept; they decide entity matches.
const DROP = new Set([
  'AND', 'THE', 'OF', 'ETAL', 'ET', 'AL', 'JR', 'SR', 'II', 'III', 'IV', 'REM', 'REVOCABLE', 'REVOC', 'LIVING', 'INT', 'EST',
]);

const ENTITY_WORDS = new Set([
  'LLC', 'INC', 'CORP', 'CORPORATION', 'CO', 'COMPANY', 'LP', 'LTD', 'TRUST', 'HOLDINGS', 'PROPERTIES', 'FARMS',
  'ENTERPRISES', 'MANAGEMENT', 'SERVICES', 'GROUP', 'PARTNERS', 'FARM', 'PARTNERSHIP', 'BANK', 'FAMILY', 'CHURCH', 'UNIVERSITY',
]);

/** Standard tokens of one name: upper case, punctuation and "&" removed, filler words dropped. */
export function nameTokens(name: string | null | undefined): string[] {
  if (!name) return [];
  return name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t && !DROP.has(t));
}

/** Standard display form, e.g. "Hamilton Stewart Barbara" -> "HAMILTON STEWART BARBARA". */
export function normalizeOwnerName(name: string | null | undefined): string {
  return nameTokens(name).join(' ');
}

/** Stored Nexcrest owners are comma separated co-owners ("Smith John, Smith Mary"). */
export function storedParties(stored: string | null | undefined): string[] {
  return (stored ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => nameTokens(p).length > 0);
}

// Optimal-string-alignment distance: a letter swap ("Maime" -> "Mamie") counts as one edit.
function editDistance(a: string, b: string): number {
  const d: number[][] = [];
  for (let i = 0; i <= a.length; i++) d.push([i]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

/** Two name words are the same word, allowing one typo for short words and two for longer ones. */
export function wordsMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length === 1 || b.length === 1) return a[0] === b[0]; // initial vs full name or initial
  const longest = Math.max(a.length, b.length);
  // Short words must match exactly ("John" is not "Joan"); longer words may carry a typo or a letter swap.
  const limit = longest <= 4 ? 0 : longest <= 6 ? 1 : 2;
  return editDistance(a, b) <= limit;
}

function isEntity(tokens: string[]): boolean {
  return tokens.some((t) => ENTITY_WORDS.has(t));
}

/** Compare one Land Portal owner with one stored owner (one co-owner). */
export function comparePartyPair(lpOwner: string, storedParty: string): 'same' | 'review' | 'different' {
  const lp = nameTokens(lpOwner);
  const st = nameTokens(storedParty);
  if (lp.length === 0 || st.length === 0) return 'different';
  if (lp.join(' ') === st.join(' ')) return 'same';

  if (isEntity(lp) || isEntity(st)) {
    // Generic words like LLC or TRUST prove nothing on their own; only distinctive words count as shared.
    // Single letters and numbers are not evidence either: "S" or "B" is not a shared word with "Beth".
    const distinctive = (t: string) => t.length > 1 && !ENTITY_WORDS.has(t) && !/^\d+$/.test(t);
    const sharedDistinctive = lp.filter((t) => distinctive(t) && st.some((s) => s.length > 1 && wordsMatch(t, s))).length;
    const shared = lp.filter((t) => t.length > 1 && st.some((s) => s.length > 1 && wordsMatch(t, s))).length;
    const union = new Set([...lp, ...st]).size;
    if (sharedDistinctive > 0 && shared / union >= 0.6) return 'same';
    return sharedDistinctive > 0 ? 'review' : 'different';
  }

  // The same words in another order (letters or names scrambled) are the same owner.
  if ([...lp].sort().join(' ') === [...st].sort().join(' ')) return 'same';

  // Person. Land Portal says "LAST FIRST ...", so the surname is normally one of the first two words. Nexcrest stores
  // both "Last First" and "First Last", so the surname may sit anywhere on the stored side.
  let surnameIdx = lp.slice(0, 2).findIndex((sc) => st.some((s) => s.length > 1 && wordsMatch(sc, s)));
  const surnameInFront = surnameIdx >= 0;
  if (!surnameInFront) {
    // Surname not at the front: a weaker match, which can only ever be reviewed, never confirmed as the same person.
    surnameIdx = lp.findIndex((t) => t.length > 2 && st.some((s) => s.length > 2 && wordsMatch(t, s)));
  }
  if (surnameIdx < 0) return 'different';

  const surname = lp[surnameIdx];
  const givenWords = lp.filter((_, i) => i !== surnameIdx);
  const storedWithoutSurname = st.filter((s) => !wordsMatch(surname, s));
  // A full given name matching counts. Bare initials count only when at least two agree.
  const fullWordHit = givenWords.some((g) =>
    storedWithoutSurname.some((s) => (g.length > 1 || s.length > 1) && wordsMatch(g, s)),
  );
  const initialHits = new Set(givenWords.filter((g) => g.length === 1 && storedWithoutSurname.some((s) => s === g))).size;
  const givenHit = fullWordHit || initialHits >= 2;
  return surnameInFront && givenHit ? 'same' : 'review';
}

export interface OwnerComparison {
  verdict: OwnerVerdict;
  matchedStoredOwner: string | null;
  note: string;
}

/** Decide whether the stored Nexcrest owner is still the Land Portal owner. */
export function compareOwners(landPortalOwner: string | null | undefined, storedOwner: string | null | undefined): OwnerComparison {
  if (!nameTokens(storedOwner).length) {
    return { verdict: 'no_stored_owner', matchedStoredOwner: null, note: 'Nexcrest has no owner name for this parcel.' };
  }
  if (!nameTokens(landPortalOwner).length) {
    return { verdict: 'no_land_portal_owner', matchedStoredOwner: null, note: 'No Land Portal owner was supplied.' };
  }

  const parties = storedParties(storedOwner);
  let review: string | null = null;
  for (const party of parties) {
    const result = comparePartyPair(landPortalOwner as string, party);
    if (result === 'same') {
      return { verdict: 'same_owner', matchedStoredOwner: party, note: 'Same owner on surname and given name.' };
    }
    if (result === 'review' && review === null) review = party;
  }
  if (review !== null) {
    return {
      verdict: 'review',
      matchedStoredOwner: review,
      note: 'Shares a surname or word with the stored owner but not clearly the same person. Check county GIS before skip tracing.',
    };
  }
  return {
    verdict: 'owner_changed',
    matchedStoredOwner: null,
    note: 'No stored owner matches the Land Portal owner. The parcel probably sold; the old owner should be skipped.',
  };
}

// Land Portal writes a person as LAST FIRST MIDDLE. For display the standard form is FIRST MIDDLE LAST, e.g.
// "Hamilton Stewart Barbara" -> "Stewart Barbara Hamilton". The full name is used rather than Land Portal's split
// first/last columns, because those are sometimes cut short ("Lanic" for "Lanice"). Entities keep their name; co-owner
// lists are converted one owner at a time.
export function displayOwnerName(stored: string | null | undefined): string | null {
  const parties = storedParties(stored);
  if (parties.length === 0) return null;
  // The first owner's first word is the surname in Land Portal order. A co-owner is rotated only when it starts with that
  // same surname ("Brown Carrie B"). A co-owner already written first-last ("Fluchia Brunson") is left as it is.
  const surname = parties[0].trim().split(/\s+/)[0].toUpperCase();
  return parties
    .map((party, i) => {
      const words = party.trim().split(/\s+/);
      if (words.length < 2 || isEntity(nameTokens(party))) return party.trim();
      if (i > 0 && words[0].toUpperCase() !== surname) return party.trim();
      return [...words.slice(1), words[0]].join(' ');
    })
    .join(', ');
}

// Standard owner name (FIRST MIDDLE LAST), using Land Portal's separate first, middle and last name columns when they
// agree with the full owner name: every word of the columns is in the full name, and every word of the full name is in
// the columns. A column that is cut short ("Lanic" for "Lanice") or a co-owner list fails that check and falls back to
// displayOwnerName, which works from the full name alone.
export function standardOwnerName(
  fullName: string | null | undefined,
  first?: string | null,
  middle?: string | null,
  last?: string | null,
): string | null {
  const full = (fullName ?? '').trim();
  const columns = [first, middle, last].map((c) => (c ?? '').trim()).filter(Boolean);
  if (!full || columns.length === 0 || full.includes(',')) return displayOwnerName(full);
  const key = (w: string) => w.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const fullWords = full.split(/\s+/).map(key).filter(Boolean);
  const columnWords = columns.join(' ').split(/\s+/).map(key).filter(Boolean);
  const sameWords =
    columnWords.length === fullWords.length &&
    fullWords.every((w) => columnWords.includes(w)) &&
    columnWords.every((w) => fullWords.includes(w));
  if (!sameWords) return displayOwnerName(full);
  const ordered = [first, middle, last].map((c) => (c ?? '').trim()).filter(Boolean);
  return ordered.join(' ');
}
