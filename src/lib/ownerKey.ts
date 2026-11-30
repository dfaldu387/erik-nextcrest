// The owner key the database builds for each property (sc_owner_key, migration 034). Keep the two in step: an import row
// and a stored property with the same owner name and mailing address must produce the same key.

export interface OwnerParts {
  name: string;
  address: string;
  state: string;
  zip: string;
}

// Trims spaces, drops punctuation, collapses spaces and uppercases, as the database does.
function clean(text: string): string {
  return text.replace(/^ +| +$/g, '').replace(/[^A-Za-z0-9 ]/g, '').replace(/\s+/g, ' ').toUpperCase();
}

/** The owner key, or null when the owner name or mailing address is blank (such rows cannot be matched by owner). */
export function ownerKey(parts: OwnerParts): string | null {
  if (!parts.name.trim() || !parts.address.trim()) return null;
  const state = parts.state.replace(/^ +| +$/g, '').toUpperCase();
  const zip = parts.zip.replace(/[^0-9]/g, '').slice(0, 5);
  return `${clean(parts.name)}|${clean(parts.address)}|${state}|${zip}`;
}
