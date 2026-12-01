// A fixed key for one selection of properties, so the same selection cannot be bought twice.
// Order and repeats do not matter: the same set of property IDs always gives the same key.
export async function exportRequestKey(propertyIds: Array<string | number>): Promise<string> {
  const ids = [...new Set(propertyIds.map((id) => String(id).trim()))].sort();
  const bytes = new TextEncoder().encode(ids.join(','));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
